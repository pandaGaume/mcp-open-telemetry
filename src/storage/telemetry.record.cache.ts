import { createHash } from "node:crypto";
import { McpClient } from "@cyanmycelium/mcp-core";
import { StreamableHttpTransport } from "@cyanmycelium/mcp-core/node";
import type { ITelemetryRecord } from "../contract/index.js";

/** The expected identity comes from the authoritative persisted projection, never from a cache hit. */
export interface ITelemetryRecordCacheIdentity {
    backendId: string;
    tenantId: string;
    id: string;
    hash: string;
}
export interface ITelemetryRecordCacheWrite extends ITelemetryRecordCacheIdentity {
    record: ITelemetryRecord;
    /** Remaining primary retention. The adapter also applies its own and the server's TTL ceiling. */
    ttlMs?: number;
}
export interface ITelemetryRecordCacheStatus {
    initialized: boolean;
    closed: boolean;
    hits: number;
    misses: number;
    errors: number;
    timeouts: number;
    saturated: number;
    invalidValues: number;
    written: number;
    writeRejected: number;
    /** Real underlying operations, including an injected client that ignores cancellation. */
    activeCalls: number;
    pendingNotifications: 0;
}
export interface ITelemetryRecordCache {
    initialize(signal?: AbortSignal): Promise<void>;
    getMany(expected: readonly ITelemetryRecordCacheIdentity[], signal?: AbortSignal): Promise<readonly (ITelemetryRecord | undefined)[]>;
    setMany(entries: readonly ITelemetryRecordCacheWrite[], signal?: AbortSignal): Promise<void>;
    /** The persistence adapter owns and closes its injected cache. No durable write depends on this cache. */
    close(): Promise<void>;
    status(): ITelemetryRecordCacheStatus;
}
export interface IMcpTelemetryRecordCacheOptions {
    /** Full cache slot MCP endpoint, without credentials or query parameters. */
    url: string;
    token?: string;
    timeoutMs?: number;
    ttlMs?: number;
    maxConcurrent?: number;
    maxBatch?: number;
    maxValueBytes?: number;
}
/** Structural injection for tests; production uses the existing standard Core MCP client. */
export interface ITelemetryRecordCacheClient {
    connect(): Promise<unknown>;
    callTool(
        name: string,
        args: Record<string, unknown>,
        options?: { signal?: AbortSignal }
    ): Promise<{ isError?: boolean; structuredContent?: unknown; content?: readonly unknown[] }>;
    disconnect(): void | Promise<void>;
}
export type TelemetryRecordCacheClientFactory = (options: Readonly<IMcpTelemetryRecordCacheOptions>) => ITelemetryRecordCacheClient;

const MAX_ITEMS = 1_000;
const MAX_INPUT_ITEMS = 100_000;
const MAX_BATCH_BYTES = 4 * 1024 * 1024;
const MAX_RESULT_BYTES = 2 * MAX_BATCH_BYTES + 65_536;
interface Limits {
    maxIds: number;
    maxValueBytes: number;
    maxTtlMs: number | null;
}
interface CacheValue extends ITelemetryRecordCacheIdentity {
    version: 1;
    expiresAt: number;
    record: ITelemetryRecord;
}
class CacheFailure extends Error {
    constructor(readonly code: "unavailable" | "timeout" | "saturated" | "invalid") {
        super("Telemetry cache " + code);
    }
}
function object(value: unknown): value is Record<string, unknown> {
    return typeof value === "object" && value !== null && !Array.isArray(value);
}
function positive(value: unknown, fallback: number, maximum: number): number {
    const chosen = value ?? fallback;
    if (!Number.isSafeInteger(chosen) || (chosen as number) < 1 || (chosen as number) > maximum) throw new RangeError("Invalid telemetry cache limit");
    return chosen as number;
}
function canonical(value: unknown, depth = 0): string {
    if (depth > 64) throw new TypeError("Telemetry cache JSON nesting limit exceeded");
    if (value === null || typeof value === "string" || typeof value === "boolean") return JSON.stringify(value);
    if (typeof value === "number" && Number.isFinite(value)) return JSON.stringify(value);
    if (Array.isArray(value)) return "[" + value.map((item) => canonical(item, depth + 1)).join(",") + "]";
    if (!object(value) || Object.getPrototypeOf(value) !== Object.prototype) throw new TypeError("Telemetry cache records must contain JSON values");
    return (
        "{" +
        Object.keys(value)
            .filter((key) => value[key] !== undefined)
            .sort()
            .map((key) => JSON.stringify(key) + ":" + canonical(value[key], depth + 1))
            .join(",") +
        "}"
    );
}
/** Same canonical JSON hash as the persistence payload: sorted object keys and preserved array order. */
export function telemetryRecordCacheHash(record: ITelemetryRecord): string {
    return createHash("sha256").update(canonical(record)).digest("hex");
}
function validIdentity(value: ITelemetryRecordCacheIdentity): boolean {
    return (
        [value.backendId, value.tenantId, value.id].every((item) => typeof item === "string" && item.length > 0 && item.length <= 4_096) &&
        typeof value.hash === "string" &&
        /^[0-9a-f]{64}$/.test(value.hash)
    );
}
function keyOf(value: ITelemetryRecordCacheIdentity): string {
    const digest = (parts: string[]) => createHash("sha256").update(JSON.stringify(parts)).digest("hex");
    return "uns://opentelemetry/records/t" + digest([value.backendId, value.tenantId]) + "/r" + digest([value.id, value.hash]);
}
function bytes(value: unknown): number {
    return Buffer.byteLength(JSON.stringify(value), "utf8");
}
function payloadOf(reply: Awaited<ReturnType<ITelemetryRecordCacheClient["callTool"]>>): Record<string, unknown> {
    if (reply.isError) throw new CacheFailure("unavailable");
    let payload = reply.structuredContent;
    if (payload === undefined) {
        const block = reply.content?.find((item) => object(item) && item.type === "text");
        if (!object(block) || typeof block.text !== "string" || Buffer.byteLength(block.text, "utf8") > MAX_RESULT_BYTES) throw new CacheFailure("invalid");
        payload = JSON.parse(block.text) as unknown;
    }
    if (!object(payload) || bytes(payload) > MAX_RESULT_BYTES) throw new CacheFailure("invalid");
    return payload;
}
function defaultClient(options: Readonly<IMcpTelemetryRecordCacheOptions>): ITelemetryRecordCacheClient {
    const headers = options.token === undefined ? {} : { authorization: "Bearer " + options.token };
    return new McpClient(
        { name: "mcp-open-telemetry-record-cache", version: "0.1.0" },
        new StreamableHttpTransport(options.url, { headers, enableGetStream: false }),
        options.timeoutMs
    );
}

/**
 * Optional cache.v1 client. It caches immutable records in batches, never authorization decisions or query cursors.
 * Operators configure TTL/max entries in the cache backend too. No scan or invalidation subscription is used.
 * Failures return cache misses; concurrency reservations survive logical timeouts until underlying I/O settles.
 */
export class McpTelemetryRecordCache implements ITelemetryRecordCache {
    private readonly options: Required<Omit<IMcpTelemetryRecordCacheOptions, "token">> & Pick<IMcpTelemetryRecordCacheOptions, "token">;
    private client: ITelemetryRecordCacheClient | undefined;
    private limits: Limits | undefined;
    private connected = false;
    private connecting = false;
    private initialization: Promise<void> | undefined;
    private closing: Promise<void> | undefined;
    private closed = false;
    private activeCalls = 0;
    private readonly controllers = new Set<AbortController>();
    private readonly counts = { hits: 0, misses: 0, errors: 0, timeouts: 0, saturated: 0, invalidValues: 0, written: 0, writeRejected: 0 };

    constructor(
        options: IMcpTelemetryRecordCacheOptions,
        private readonly clientFactory: TelemetryRecordCacheClientFactory = defaultClient
    ) {
        const url = new URL(options.url);
        const host = url.hostname.replace(/^\[|\]$/g, "");
        const loopback = host === "127.0.0.1" || host === "::1" || host === "localhost";
        if (
            !["http:", "https:"].includes(url.protocol) ||
            url.username ||
            url.password ||
            url.search ||
            url.hash ||
            !url.pathname.endsWith("/mcp") ||
            (url.protocol !== "https:" && !loopback) ||
            (options.token !== undefined && (!options.token.length || options.token.length > 16_384 || /[\r\n]/.test(options.token)))
        )
            throw new TypeError("Invalid telemetry cache endpoint or credential");
        this.options = {
            url: url.toString(),
            ...(options.token === undefined ? {} : { token: options.token }),
            timeoutMs: positive(options.timeoutMs, 2_000, 60_000),
            ttlMs: positive(options.ttlMs, 30_000, 86_400_000),
            maxConcurrent: positive(options.maxConcurrent, 2, 32),
            maxBatch: positive(options.maxBatch, 32, MAX_ITEMS),
            maxValueBytes: positive(options.maxValueBytes, 131_072, 1_048_576),
        };
    }

    status(): ITelemetryRecordCacheStatus {
        return { initialized: this.limits !== undefined && !this.closed, closed: this.closed, ...this.counts, activeCalls: this.activeCalls, pendingNotifications: 0 };
    }

    initialize(signal?: AbortSignal): Promise<void> {
        if (this.closed || this.limits) return Promise.resolve();
        this.initialization ??= this.initializeNow(signal).finally(() => {
            this.initialization = undefined;
        });
        return this.initialization;
    }

    private async initializeNow(signal: AbortSignal | undefined): Promise<void> {
        const deadline = Date.now() + this.options.timeoutMs;
        try {
            signal?.throwIfAborted();
            this.client ??= this.clientFactory(this.options);
            const client = this.client;
            if (!this.connected) {
                if (this.connecting) return;
                this.connecting = true;
                await this.run(
                    async () => {
                        try {
                            await client.connect();
                            if (this.closed) {
                                await client.disconnect();
                                return;
                            }
                            this.connected = true;
                        } finally {
                            this.connecting = false;
                        }
                    },
                    deadline,
                    signal
                );
            }
            if (!this.connected || this.closed) return;
            const capabilities = payloadOf(await this.run((abort) => client.callTool("cache.capabilities", {}, { signal: abort }), deadline, signal));
            const limits = capabilities.limits;
            if (
                capabilities.interface !== "cache.v1" ||
                !object(limits) ||
                !Number.isSafeInteger(limits.maxIdsPerCall) ||
                (limits.maxIdsPerCall as number) < 1 ||
                !Number.isSafeInteger(limits.maxValueBytes) ||
                (limits.maxValueBytes as number) < 1 ||
                (limits.maxTtlMs !== null && (!Number.isSafeInteger(limits.maxTtlMs) || (limits.maxTtlMs as number) < 1))
            )
                throw new CacheFailure("invalid");
            this.limits = {
                maxIds: Math.min(limits.maxIdsPerCall as number, this.options.maxBatch),
                maxValueBytes: Math.min(limits.maxValueBytes as number, this.options.maxValueBytes),
                maxTtlMs: limits.maxTtlMs as number | null,
            };
        } catch (error) {
            this.failed(error);
        }
    }

    async getMany(expected: readonly ITelemetryRecordCacheIdentity[], signal?: AbortSignal): Promise<readonly (ITelemetryRecord | undefined)[]> {
        if (expected.length > MAX_INPUT_ITEMS) throw new RangeError("Telemetry cache input exceeds the bounded operation limit");
        const result: (ITelemetryRecord | undefined)[] = new Array(expected.length).fill(undefined);
        const deadline = Date.now() + this.options.timeoutMs;
        await this.initialize(signal);
        if (!this.closed && this.limits && this.client) {
            const groups = new Map<string, { identity: ITelemetryRecordCacheIdentity; indices: number[] }>();
            expected.slice(0, MAX_ITEMS).forEach((identity, index) => {
                if (!validIdentity(identity)) {
                    this.failed(new CacheFailure("invalid"));
                    return;
                }
                const key = keyOf(identity);
                const group = groups.get(key);
                if (group) group.indices.push(index);
                else groups.set(key, { identity, indices: [index] });
            });
            const entries = [...groups.entries()];
            const batchSize = this.batchSize();
            for (let offset = 0; offset < entries.length; offset += batchSize) {
                if (Date.now() >= deadline || signal?.aborted || this.closed) break;
                const batch = entries.slice(offset, offset + batchSize);
                try {
                    const reply = payloadOf(await this.run((abort) => this.client!.callTool("cache.get", { ids: batch.map(([key]) => key) }, { signal: abort }), deadline, signal));
                    if (!Array.isArray(reply.items) || reply.items.length !== batch.length) throw new CacheFailure("invalid");
                    for (let index = 0; index < batch.length; index++) {
                        const [key, group] = batch[index]!;
                        const item: unknown = reply.items[index];
                        if (!object(item) || item.id !== key) {
                            this.failed(new CacheFailure("invalid"));
                            continue;
                        }
                        if (item.error !== undefined) {
                            this.failed(new CacheFailure("unavailable"));
                            continue;
                        }
                        if (item.hit === false) continue;
                        const value = item.value;
                        const identity = group.identity;
                        if (
                            item.hit !== true ||
                            !object(value) ||
                            bytes(value) > this.limits.maxValueBytes ||
                            value.version !== 1 ||
                            value.backendId !== identity.backendId ||
                            value.tenantId !== identity.tenantId ||
                            value.id !== identity.id ||
                            value.hash !== identity.hash ||
                            !Number.isSafeInteger(value.expiresAt) ||
                            (value.expiresAt as number) <= Date.now() ||
                            !object(value.record) ||
                            value.record.tenantId !== identity.tenantId ||
                            value.record.id !== identity.id
                        ) {
                            this.failed(new CacheFailure("invalid"));
                            continue;
                        }
                        const record = value.record as unknown as ITelemetryRecord;
                        if (telemetryRecordCacheHash(record) !== identity.hash) {
                            this.failed(new CacheFailure("invalid"));
                            continue;
                        }
                        for (const target of group.indices) result[target] = structuredClone(record);
                    }
                } catch (error) {
                    this.failed(error);
                }
            }
        }
        const hits = result.filter((item) => item !== undefined).length;
        this.counts.hits += hits;
        this.counts.misses += expected.length - hits;
        return result;
    }

    async setMany(entries: readonly ITelemetryRecordCacheWrite[], signal?: AbortSignal): Promise<void> {
        const deadline = Date.now() + this.options.timeoutMs;
        await this.initialize(signal);
        if (this.closed || !this.limits || !this.client) {
            this.counts.writeRejected += entries.length;
            return;
        }
        const writes: { id: string; value: CacheValue; ttlMs: number }[] = [];
        const seen = new Set<string>();
        this.counts.writeRejected += Math.max(0, entries.length - MAX_ITEMS);
        for (const entry of entries.slice(0, MAX_ITEMS)) {
            try {
                if (!validIdentity(entry) || entry.record.id !== entry.id || entry.record.tenantId !== entry.tenantId || telemetryRecordCacheHash(entry.record) !== entry.hash)
                    throw new CacheFailure("invalid");
                const ttlMs = Math.min(positive(entry.ttlMs, this.options.ttlMs, Number.MAX_SAFE_INTEGER), this.options.ttlMs, this.limits.maxTtlMs ?? this.options.ttlMs);
                const id = keyOf(entry);
                if (seen.has(id)) {
                    this.counts.writeRejected++;
                    continue;
                }
                seen.add(id);
                const value: CacheValue = {
                    version: 1,
                    backendId: entry.backendId,
                    tenantId: entry.tenantId,
                    id: entry.id,
                    hash: entry.hash,
                    expiresAt: Date.now() + ttlMs,
                    record: structuredClone(entry.record),
                };
                if (bytes(value) > this.limits.maxValueBytes) throw new CacheFailure("invalid");
                writes.push({ id, value, ttlMs });
            } catch (error) {
                this.counts.writeRejected++;
                this.failed(error);
            }
        }
        const batchSize = this.batchSize();
        for (let offset = 0; offset < writes.length; offset += batchSize) {
            const batch = writes.slice(offset, offset + batchSize);
            if (Date.now() >= deadline || signal?.aborted || this.closed) {
                this.counts.writeRejected += writes.length - offset;
                break;
            }
            try {
                const reply = payloadOf(await this.run((abort) => this.client!.callTool("cache.set", { entries: batch }, { signal: abort }), deadline, signal));
                if (
                    !Number.isSafeInteger(reply.stored) ||
                    (reply.stored as number) < 0 ||
                    !Array.isArray(reply.rejected) ||
                    (reply.stored as number) + reply.rejected.length !== batch.length
                )
                    throw new CacheFailure("invalid");
                const rejected = new Set<number>();
                for (const item of reply.rejected) {
                    if (
                        !object(item) ||
                        !Number.isSafeInteger(item.index) ||
                        (item.index as number) < 0 ||
                        (item.index as number) >= batch.length ||
                        rejected.has(item.index as number)
                    )
                        throw new CacheFailure("invalid");
                    rejected.add(item.index as number);
                }
                this.counts.written += reply.stored as number;
                this.counts.writeRejected += rejected.size;
                this.counts.errors += rejected.size;
            } catch (error) {
                this.counts.writeRejected += batch.length;
                this.failed(error);
            }
        }
    }

    close(): Promise<void> {
        this.closing ??= this.closeNow();
        return this.closing;
    }

    private async closeNow(): Promise<void> {
        this.closed = true;
        this.limits = undefined;
        for (const controller of this.controllers) controller.abort();
        if (this.client) {
            let timer: ReturnType<typeof setTimeout> | undefined;
            try {
                const operation = Promise.resolve().then(() => this.client!.disconnect());
                await Promise.race([
                    operation,
                    new Promise<never>((_, reject) => {
                        timer = setTimeout(() => reject(new CacheFailure("timeout")), this.options.timeoutMs);
                    }),
                ]);
            } catch (error) {
                this.failed(error);
            } finally {
                if (timer) clearTimeout(timer);
            }
        }
        await Promise.resolve();
    }

    private batchSize(): number {
        return Math.max(1, Math.min(this.limits!.maxIds, Math.floor(MAX_BATCH_BYTES / (this.limits!.maxValueBytes + 1_024))));
    }

    private failed(error: unknown): void {
        this.counts.errors++;
        if (error instanceof CacheFailure) {
            if (error.code === "timeout") this.counts.timeouts++;
            if (error.code === "saturated") this.counts.saturated++;
            if (error.code === "invalid") this.counts.invalidValues++;
        }
    }

    private async run<T>(invoke: (signal: AbortSignal) => Promise<T>, deadline: number, external?: AbortSignal): Promise<T> {
        if (this.closed || external?.aborted) throw new CacheFailure("unavailable");
        if (Date.now() >= deadline) throw new CacheFailure("timeout");
        if (this.activeCalls >= this.options.maxConcurrent) throw new CacheFailure("saturated");
        const controller = new AbortController();
        const externalAbort = () => controller.abort();
        external?.addEventListener("abort", externalAbort, { once: true });
        this.controllers.add(controller);
        this.activeCalls++;
        const operation = Promise.resolve().then(() => {
            controller.signal.throwIfAborted();
            return invoke(controller.signal);
        });
        void operation
            .finally(() => {
                this.activeCalls--;
                this.controllers.delete(controller);
            })
            .catch(() => {});
        let timer: ReturnType<typeof setTimeout> | undefined;
        let aborted: (() => void) | undefined;
        let timedOut = false;
        try {
            return await Promise.race([
                operation,
                new Promise<never>((_, reject) => {
                    aborted = () => reject(new CacheFailure(timedOut || Date.now() >= deadline ? "timeout" : "unavailable"));
                    controller.signal.addEventListener("abort", aborted, { once: true });
                    timer = setTimeout(
                        () => {
                            timedOut = true;
                            controller.abort();
                        },
                        Math.max(1, deadline - Date.now())
                    );
                    if (controller.signal.aborted) aborted();
                }),
            ]);
        } finally {
            if (timer) clearTimeout(timer);
            if (aborted) controller.signal.removeEventListener("abort", aborted);
            external?.removeEventListener("abort", externalAbort);
        }
    }
}
