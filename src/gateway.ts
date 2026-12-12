import { McpServerBuilder, type IMcpServer } from "@cyanmycelium/mcp-core";
import { DirectTransport } from "@cyanmycelium/mcp-broker-provider";
import type { ITelemetryStore } from "./contract/index.js";
import {
    TelemetryEventJournal,
    createTelemetryEventsExtension,
    resolveTelemetryEventsOptions,
    type ITelemetryEventsOptions,
    type ResolvedTelemetryEventsOptions,
    type TelemetryEventsExtension,
} from "./events/index.js";
import { MemoryTelemetryStore, type IMemoryTelemetryStoreOptions } from "./storage/index.js";
import { PersistenceTelemetryStore, type IPersistenceTelemetryStoreOptions } from "./storage/persistence.telemetry.store.js";
import { McpTelemetryRecordCache, type IMcpTelemetryRecordCacheOptions } from "./storage/telemetry.record.cache.js";
import { IngestionPipeline, type IIngestionPipelineOptions } from "./ingestion/index.js";
import { OtlpHttpReceiver, isLoopback, type IHttpReceiverOptions } from "./receiver/index.js";
import { createTelemetryBehavior, createBrokerTelemetryGuard, createDevelopmentTelemetryGuard, TELEMETRY_DECLARATION, type TelemetryBehavior } from "./mcp/index.js";

export interface IBrokerPublicationOptions {
    /** Broker origin, such as ws://127.0.0.1:3000. No provider path or credentials. */
    url: string;
    slotName?: string;
    secret?: string;
    reconnectDelayMs?: number;
    maxReconnectDelayMs?: number;
}
/** Persistent storage reuses the Persistence and Cache MCP slots. */
export interface IPersistenceStorageOptions extends Omit<IPersistenceTelemetryStoreOptions, "cache" | "tenants" | "namespacePrefix" | "now"> {
    backend: "persistence";
    namespacePrefix?: string;
    /** Defaults to the distinct configured ingestion tenants. */
    tenants?: readonly string[];
    cache?: IMcpTelemetryRecordCacheOptions;
}
export type ITelemetryStorageOptions = (IMemoryTelemetryStoreOptions & { backend?: "memory" }) | IPersistenceStorageOptions;
export interface ITelemetryGatewayOptions {
    development?: boolean;
    receiver?: Omit<IHttpReceiverOptions, "development">;
    storage?: ITelemetryStorageOptions;
    store?: ITelemetryStore;
    privacy?: IIngestionPipelineOptions;
    broker?: IBrokerPublicationOptions;
    /** MCP Events Beta is enabled on broker publication unless explicitly disabled. */
    events?: ITelemetryEventsOptions;
}
export interface IBrokerPublicationStatus {
    state: "disabled" | "connecting" | "socket-open" | "declared" | "serving" | "disconnected";
    attempts: number;
    slotName?: string;
}
/** Receiver, generic pipeline and optional broker publication have independent lifetimes. */
export class TelemetryGateway {
    readonly store: ITelemetryStore;
    readonly pipeline: IngestionPipeline;
    readonly receiver: OtlpHttpReceiver;
    private readonly brokerUrl: string | undefined;
    private readonly slotName: string | undefined;
    private readonly retryBase: number;
    private readonly retryMaximum: number;
    private transport: DirectTransport | undefined;
    private server: IMcpServer | undefined;
    private behavior: TelemetryBehavior | undefined;
    private readonly eventOptions: ResolvedTelemetryEventsOptions;
    private readonly eventJournal: TelemetryEventJournal | undefined;
    private eventExtension: TelemetryEventsExtension | undefined;
    private readonly unsubscribeEvents: (() => void) | undefined;
    private retryTimer: ReturnType<typeof setTimeout> | undefined;
    private stopped = true;
    private started = false;
    private startOperation: Promise<void> | undefined;
    private stopOperation: Promise<void> | undefined;
    private storeCloseOperation: Promise<void> | undefined;
    private attempts = 0;
    private failures = 0;
    private declared = false;
    private state: IBrokerPublicationStatus["state"] = "disabled";

    constructor(private readonly options: ITelemetryGatewayOptions = {}) {
        this.eventOptions = resolveTelemetryEventsOptions(options.events);
        if (options.storage?.backend !== undefined && !["memory", "persistence"].includes(options.storage.backend)) throw new TypeError("Unknown storage backend");
        if (options.development && !isLoopback(options.receiver?.host ?? "127.0.0.1")) throw new TypeError("Development requires loopback");
        this.retryBase = options.broker?.reconnectDelayMs ?? 1000;
        this.retryMaximum = options.broker?.maxReconnectDelayMs ?? 30000;
        if (
            !Number.isSafeInteger(this.retryBase) ||
            this.retryBase < 50 ||
            !Number.isSafeInteger(this.retryMaximum) ||
            this.retryMaximum < this.retryBase ||
            this.retryMaximum > 300000
        )
            throw new RangeError("Invalid reconnect delays");
        if (options.broker) {
            const url = new URL(options.broker.url);
            if (!["ws:", "wss:"].includes(url.protocol) || url.username || url.password || url.search || url.hash || url.pathname !== "/")
                throw new TypeError("broker.url must be a WebSocket origin without a provider path");
            const host = url.hostname.replace(/^\[|\]$/g, "");
            if (options.development && !isLoopback(host)) throw new TypeError("Development MCP access requires a numeric loopback broker address");
            if (!options.development && (!options.broker.secret || (!isLoopback(host) && url.protocol !== "wss:")))
                throw new TypeError("Authenticated broker publication requires a provider secret and TLS for a remote broker");
            this.slotName = options.broker.slotName ?? "opentelemetry";
            if (!/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/.test(this.slotName) || this.slotName === "_broker" || this.slotName === "_all")
                throw new TypeError("Invalid telemetry slot name");
            this.brokerUrl = new URL("/provider/" + encodeURIComponent(this.slotName), url).toString();
        }
        if (options.store) this.store = options.store;
        else if (options.storage?.backend === "persistence") {
            const { backend: _backend, cache, tenants, namespacePrefix, ...storage } = options.storage;
            const managedTenants = tenants ?? [...new Set(options.receiver?.sources?.map((source) => source.tenantId) ?? [])];
            if (options.receiver?.sources?.some((source) => !managedTenants.includes(source.tenantId)))
                throw new TypeError("storage.tenants must include every configured source tenant");
            this.store = new PersistenceTelemetryStore({
                ...storage,
                namespacePrefix: namespacePrefix ?? "otel",
                tenants: managedTenants,
                ...(cache ? { cache: new McpTelemetryRecordCache(cache) } : {}),
            });
        } else this.store = new MemoryTelemetryStore(options.storage);
        this.pipeline = new IngestionPipeline(this.store, options.privacy);
        this.receiver = new OtlpHttpReceiver(this.pipeline, { ...options.receiver, development: options.development ?? false });
        if (this.brokerUrl && this.eventOptions.enabled) {
            this.eventJournal = new TelemetryEventJournal(this.eventOptions);
            this.unsubscribeEvents = this.store.onChange((change) => this.eventJournal?.publish(change));
        }
    }
    brokerStatus(): IBrokerPublicationStatus {
        let state = this.state;
        if (this.transport?.isOpen && this.server && "isSessionReady" in this.server && this.server.isSessionReady === true) state = "serving";
        return { state, attempts: this.attempts, ...(this.slotName ? { slotName: this.slotName } : {}) };
    }
    /** Global operational diagnostics; MCP exposes these only under operational authorization. */
    eventsStatus(): { enabled: boolean; journal: ReturnType<TelemetryEventJournal["status"]> | null; streams: ReturnType<TelemetryEventsExtension["status"]> | null } {
        return { enabled: Boolean(this.eventJournal), journal: this.eventJournal?.status() ?? null, streams: this.eventExtension?.status() ?? null };
    }
    start(): Promise<void> {
        if (this.started) return Promise.reject(new Error("A gateway instance can only be started once"));
        this.started = true;
        this.stopped = false;
        this.startOperation = Promise.resolve()
            .then(async () => {
                if (this.stopped) return;
                await this.store.initialize?.();
                if (!this.stopped) await this.receiver.start();
            })
            .then(
                () => {
                    if (!this.stopped && this.brokerUrl) void this.connectBroker().catch(() => this.retry());
                },
                async (error: unknown) => {
                    this.stopped = true;
                    await this.closeStore().catch(() => {});
                    throw error;
                }
            );
        return this.startOperation;
    }
    stop(): Promise<void> {
        if (!this.started) return Promise.resolve();
        this.stopOperation ??= this.stopNow();
        return this.stopOperation;
    }
    private async stopNow(): Promise<void> {
        this.stopped = true;
        if (this.retryTimer) clearTimeout(this.retryTimer);
        this.retryTimer = undefined;
        await this.startOperation?.catch(() => {});
        await this.receiver.stop();
        this.unsubscribeEvents?.();
        this.eventExtension?.detach();
        this.eventJournal?.dispose();
        if (this.declared && this.transport?.isOpen) {
            try {
                await this.transport.broker.withdraw();
            } catch {
                /* Broker may already be unavailable. */
            }
        }
        this.transport?.close();
        await this.server?.stop();
        this.behavior?.dispose();
        await this.closeStore();
        this.state = this.brokerUrl ? "disconnected" : "disabled";
    }
    private closeStore(): Promise<void> {
        this.storeCloseOperation ??= Promise.resolve().then(() => this.store.close());
        return this.storeCloseOperation;
    }
    private retry(): void {
        if (this.stopped || this.retryTimer) return;
        this.state = "disconnected";
        this.declared = false;
        const delay = Math.min(this.retryMaximum, this.retryBase * 2 ** Math.min(this.failures++, 10));
        this.retryTimer = setTimeout(() => {
            this.retryTimer = undefined;
            void this.connectBroker().catch(() => this.retry());
        }, delay);
    }
    private async connectBroker(): Promise<void> {
        if (this.stopped || !this.brokerUrl) return;
        const previousTransport = this.transport;
        this.transport = undefined;
        previousTransport?.close();
        await this.server?.stop();
        this.behavior?.dispose();
        if (this.stopped) return;
        this.attempts++;
        this.state = "connecting";
        const transport = new DirectTransport(this.brokerUrl, {
            aggregate: false,
            brokerRequestTimeoutMs: 2000,
            ...(this.options.broker?.secret ? { secret: this.options.broker.secret } : {}),
        });
        const guard = this.options.development ? createDevelopmentTelemetryGuard({ loopbackOnly: true }) : createBrokerTelemetryGuard(transport.broker);
        const behavior = createTelemetryBehavior({
            store: this.store,
            guard,
            enableTenantResources: this.options.development ?? false,
            eventsEnabled: Boolean(this.eventJournal),
            getIngestionStatistics: () => ({ receiver: this.receiver.statistics(), broker: this.brokerStatus(), events: this.eventsStatus() }),
        });
        const builder = new McpServerBuilder().withName("mcp-open-telemetry").withTransport(transport).register(behavior);
        if (this.eventJournal) {
            this.eventExtension = createTelemetryEventsExtension({ journal: this.eventJournal, guard, limits: this.eventOptions });
            builder.withExtension(this.eventExtension);
        }
        const server = builder.build();
        this.transport = transport;
        this.server = server;
        this.behavior = behavior;
        server.onDisconnected?.subscribe(() => {
            if (this.transport === transport) this.retry();
        });
        server.onTransportError?.subscribe(() => {
            transport.close();
            if (this.transport === transport) this.retry();
        });
        let timeout: ReturnType<typeof setTimeout> | undefined;
        try {
            await Promise.race([
                server.start(),
                new Promise<never>((_, reject) => {
                    timeout = setTimeout(() => reject(new Error("Provider connection timeout")), 5000);
                }),
            ]);
            if (this.stopped || this.transport !== transport || !transport.isOpen) {
                transport.close();
                return;
            }
            this.state = "socket-open";
            if (!this.options.development) {
                await transport.broker.declare(TELEMETRY_DECLARATION);
                this.declared = true;
                this.state = "declared";
            }
            this.failures = 0;
        } catch {
            transport.close();
            this.retry();
        } finally {
            if (timeout) clearTimeout(timeout);
        }
    }
}
