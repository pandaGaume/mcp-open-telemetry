import {
    MCP_EVENTS_ERROR_CODES,
    MCP_EVENTS_EXTENSION,
    MCP_META,
    McpEventsExtension,
    type IMcpRequestContext,
    type IMcpServerExtension,
    type McpExtensionHandler,
} from "@cyanmycelium/mcp-core";
import { telemetryTenantId, type TelemetryQueryGuard } from "../mcp/telemetry.authorization.js";
import {
    TELEMETRY_OBSERVATIONS_AVAILABLE_DEFINITION,
    TELEMETRY_OBSERVATIONS_AVAILABLE_EVENT,
    type ITelemetryTenantEventLog,
    type TelemetryEventJournal,
} from "./telemetry.event.journal.js";

type Request = Parameters<McpExtensionHandler>[0];
type Response = Awaited<ReturnType<McpExtensionHandler>>;
type Params = Record<string, unknown>;

/** Producer-side bounds; a successful notify is not a TCP delivery acknowledgement. */
export interface ITelemetryEventsExtensionLimits {
    readonly maxStreams?: number;
    readonly maxStreamsPerTenant?: number;
    readonly maxConcurrentAuthorizations?: number;
    readonly maxPollEvents?: number;
    readonly maxPollBytes?: number;
    readonly authorizationTimeoutMs?: number;
    readonly authorizationIntervalMs?: number;
    readonly heartbeatMs?: number;
    readonly streamLeaseMs?: number;
    readonly maxPendingNotifications?: number;
    readonly maxPendingBytes?: number;
    readonly maxStreamNotifications?: number;
    readonly maxStreamBytes?: number;
}

/** Finite renewable leases bound produced output even when downstream pressure is unavailable. */
export const DEFAULT_TELEMETRY_EVENTS_EXTENSION_LIMITS = Object.freeze({
    maxStreams: 64,
    maxStreamsPerTenant: 8,
    maxConcurrentAuthorizations: 128,
    maxPollEvents: 100,
    maxPollBytes: 1_048_576,
    authorizationTimeoutMs: 2000,
    authorizationIntervalMs: 1000,
    heartbeatMs: 1000,
    streamLeaseMs: 30_000,
    maxPendingNotifications: 128,
    maxPendingBytes: 524_288,
    maxStreamNotifications: 512,
    maxStreamBytes: 1_048_576,
});

/** Validates the bounds before a provider attempts to connect. */
export function normalizeTelemetryEventsExtensionLimits(options: ITelemetryEventsExtensionLimits = {}): Required<ITelemetryEventsExtensionLimits> {
    const result: Record<keyof ITelemetryEventsExtensionLimits, number> = { ...DEFAULT_TELEMETRY_EVENTS_EXTENSION_LIMITS };
    for (const key of Object.keys(result) as (keyof typeof result)[]) {
        const value = options[key] ?? result[key];
        if (!Number.isSafeInteger(value) || value < 1 || value > 2_147_483_647) throw new RangeError(`Invalid events limit: ${key}`);
        result[key] = value;
    }
    if (result.maxStreamBytes < 1024 || result.maxPendingBytes < 1024 || result.maxPollBytes < 256 || result.maxStreamNotifications < 3)
        throw new RangeError("Event byte budgets and notification count cannot hold the protocol control frames");
    if (result.heartbeatMs > 300_000) throw new RangeError("Event heartbeat interval exceeds the supported maximum");
    return result;
}

/** Observable producer bounds, without tenant names, payloads or caller identities. */
export interface ITelemetryEventsExtensionStatus {
    readonly activeStreams: number;
    readonly activeAuthorizations: number;
    readonly pendingNotifications: number;
    readonly pendingBytes: number;
    readonly completedLeases: number;
    readonly authorizationFailures: number;
    readonly outputBudgetClosures: number;
    readonly queueOverflows: number;
    readonly transportClosures: number;
}

/** The journal belongs to the gateway and survives replacement of this extension. */
export interface ITelemetryEventsExtensionOptions {
    readonly journal: TelemetryEventJournal;
    readonly guard: TelemetryQueryGuard;
    readonly limits?: ITelemetryEventsExtensionLimits;
}

class EventFailure extends Error {
    constructor(
        readonly code: number,
        message: string,
        readonly data?: Params
    ) {
        super(message);
    }
}
const record = (value: unknown): value is Params => typeof value === "object" && value !== null && !Array.isArray(value);
const ok = (id: Request["id"], result: unknown): Response => ({ jsonrpc: "2.0", id, result });
const failure = (id: Request["id"], error: unknown): Response => ({
    jsonrpc: "2.0",
    id,
    error:
        error instanceof EventFailure
            ? { code: error.code, message: error.message, ...(error.data ? { data: error.data } : {}) }
            : { code: -32603, message: "Telemetry event operation failed" },
});
const byteLength = (value: unknown): number => Buffer.byteLength(JSON.stringify(value), "utf8");
const invalid = (message: string): never => {
    throw new EventFailure(-32602, message);
};
const FORBIDDEN = MCP_EVENTS_ERROR_CODES.forbidden;
const EXHAUSTED = MCP_EVENTS_ERROR_CODES.resourceExhausted;
const CONTROL_BYTES = 512;
interface Prepared {
    tenantId: string;
    args: Params;
    params: Params;
    view: ITelemetryTenantEventLog;
    from: number;
    reset: boolean;
}
interface Queued {
    method: string;
    params: Params;
    bytes: number;
    sequence?: number;
}

/** Tenant-isolated Events Beta dispatch with renewable, bounded and reauthorized streams. */
export class TelemetryEventsExtension implements IMcpServerExtension {
    readonly id = MCP_EVENTS_EXTENSION;
    readonly statelessOnly = true;
    readonly methods: Readonly<Record<string, McpExtensionHandler>>;
    readonly limits: Required<ITelemetryEventsExtensionLimits>;
    private detached = false;
    private readonly streams = new Set<() => void>();
    private readonly tenantStreams = new Map<string, number>();
    private readonly counters = {
        activeStreams: 0,
        activeAuthorizations: 0,
        pendingNotifications: 0,
        pendingBytes: 0,
        completedLeases: 0,
        authorizationFailures: 0,
        outputBudgetClosures: 0,
        queueOverflows: 0,
        transportClosures: 0,
    };

    constructor(private readonly options: ITelemetryEventsExtensionOptions) {
        this.limits = normalizeTelemetryEventsExtensionLimits(options.limits);
        this.methods = {
            "events/list": (req) => {
                try {
                    const params = this.parameters(req, ["cursor"]);
                    if (params.cursor != null) invalid("Unknown event-list cursor");
                    const definition = TELEMETRY_OBSERVATIONS_AVAILABLE_DEFINITION;
                    return ok(req.id, {
                        events: [
                            {
                                name: definition.name,
                                ...(definition.description ? { description: definition.description } : {}),
                                delivery: ["poll", "push"],
                                inputSchema: definition.inputSchema ?? { type: "object" },
                                payloadSchema: definition.payloadSchema ?? { type: "object" },
                            },
                        ],
                    });
                } catch (error) {
                    return failure(req.id, error);
                }
            },
            "events/poll": (req, ctx) => this.poll(req, ctx),
            "events/stream": (req, ctx) => this.stream(req, ctx),
            "events/subscribe": (req) =>
                failure(req.id, new EventFailure(MCP_EVENTS_ERROR_CODES.unsupported, "Webhook delivery is not supported", { feature: "deliveryMode", value: "webhook" })),
            "events/unsubscribe": (req) =>
                failure(req.id, new EventFailure(MCP_EVENTS_ERROR_CODES.unsupported, "Webhook delivery is not supported", { feature: "deliveryMode", value: "webhook" })),
        };
    }
    settings(): Readonly<Record<string, unknown>> | undefined {
        return this.detached ? undefined : {};
    }
    attach(): void {
        this.detached = false;
    }
    detach(): void {
        this.detached = true;
        for (const stop of [...this.streams]) stop();
    }
    status(): ITelemetryEventsExtensionStatus {
        return { ...this.counters };
    }

    private parameters(req: Request, allowed: readonly string[]): Params {
        if (typeof req.id === "string" ? req.id.length > 128 : !Number.isSafeInteger(req.id)) invalid("Invalid bounded request identifier");
        const params = req.params ?? {};
        if (!record(params) || Object.keys(params).some((key) => key !== "_meta" && !allowed.includes(key))) return invalid("Unsupported event parameter");
        if (this.detached) throw new EventFailure(EXHAUSTED, "Event provider is stopping");
        return params;
    }
    private async authorize(tenantId: string, ctx: IMcpRequestContext): Promise<void> {
        if (ctx.signal?.aborted) throw new EventFailure(-32800, "Event request cancelled");
        if (this.counters.activeAuthorizations >= this.limits.maxConcurrentAuthorizations) throw new EventFailure(EXHAUSTED, "Event authorization capacity reached");
        this.counters.activeAuthorizations++;
        const controller = new AbortController();
        let timer: ReturnType<typeof setTimeout> | undefined;
        let cancel: (() => void) | undefined;
        try {
            const stop = new Promise<never>((_resolve, reject) => {
                cancel = () => {
                    controller.abort();
                    reject(new EventFailure(-32800, "Event request cancelled"));
                };
                ctx.signal?.addEventListener("abort", cancel, { once: true });
                timer = setTimeout(() => {
                    controller.abort();
                    reject(new EventFailure(FORBIDDEN, "Event authorization unavailable"));
                }, this.limits.authorizationTimeoutMs);
            });
            const operation = Promise.resolve().then(() => this.options.guard(tenantId, { ...ctx, signal: controller.signal }));
            void operation.then(
                () => {
                    this.counters.activeAuthorizations--;
                },
                () => {
                    this.counters.activeAuthorizations--;
                }
            );
            await Promise.race([operation, stop]);
            if (ctx.signal?.aborted) throw new EventFailure(-32800, "Event request cancelled");
        } catch (error) {
            if (!(error instanceof EventFailure && error.code === -32800)) this.counters.authorizationFailures++;
            if (error instanceof EventFailure) throw error;
            throw new EventFailure(FORBIDDEN, "Event access denied");
        } finally {
            if (timer) clearTimeout(timer);
            if (cancel) ctx.signal?.removeEventListener("abort", cancel);
            controller.abort();
        }
    }
    private async prepare(req: Request, ctx: IMcpRequestContext, streaming: boolean): Promise<Prepared> {
        const params = this.parameters(req, streaming ? ["name", "arguments", "cursor", "maxAgeMs", "heartbeatMs"] : ["name", "arguments", "cursor", "maxAgeMs", "maxEvents"]);
        if (params.name !== TELEMETRY_OBSERVATIONS_AVAILABLE_EVENT) throw new EventFailure(MCP_EVENTS_ERROR_CODES.notFound, "Unknown telemetry event", { kind: "event" });
        const args = params.arguments;
        if (!record(args) || Object.keys(args).length !== 1 || !Object.hasOwn(args, "tenantId")) return invalid("Event arguments require exactly one tenantId");
        let tenantId: string;
        try {
            tenantId = telemetryTenantId(args.tenantId);
        } catch {
            return invalid("Invalid event tenantId");
        }
        if (params.maxAgeMs !== undefined && (!Number.isSafeInteger(params.maxAgeMs) || (params.maxAgeMs as number) < 0)) invalid("maxAgeMs must be a nonnegative safe integer");
        if (
            streaming &&
            params.heartbeatMs !== undefined &&
            (!Number.isSafeInteger(params.heartbeatMs) || (params.heartbeatMs as number) < 1 || (params.heartbeatMs as number) > 300_000)
        )
            invalid("Invalid heartbeat interval");
        if (
            !streaming &&
            params.maxEvents !== undefined &&
            (!Number.isSafeInteger(params.maxEvents) || (params.maxEvents as number) < 1 || (params.maxEvents as number) > this.limits.maxPollEvents)
        )
            invalid("Invalid event page limit");
        if (params.cursor != null && (typeof params.cursor !== "string" || params.cursor.length > 4096)) invalid("Invalid bounded event cursor");
        await this.authorize(tenantId, ctx);
        let view: ITelemetryTenantEventLog;
        try {
            view = this.options.journal.getTenant(tenantId, { create: false });
        } catch {
            throw new EventFailure(EXHAUSTED, "Tenant event journal capacity reached");
        }
        const decoded = view.decodeCursor(params.cursor ?? null);
        if (decoded.kind === "invalid") throw new EventFailure(-32602, "Invalid tenant event cursor", { resetRequired: true });
        const sequence = decoded.sequence === null ? view.log.head : Number(decoded.sequence);
        if (!Number.isSafeInteger(sequence) || sequence < 0 || sequence > view.log.head) throw new EventFailure(-32602, "Invalid event cursor position", { resetRequired: true });
        return { tenantId, args: { tenantId }, params, view, from: sequence, reset: decoded.kind === "reset" };
    }
    private core(prepared: Prepared): McpEventsExtension {
        return new McpEventsExtension(prepared.view.log, {
            heartbeatMs: this.limits.heartbeatMs,
            minHeartbeatMs: this.limits.heartbeatMs,
            maxHeartbeatMs: Math.max(this.limits.heartbeatMs, 300_000),
        });
    }
    private async poll(req: Request, ctx: IMcpRequestContext): Promise<Response> {
        try {
            const prepared = await this.prepare(req, ctx, false);
            const handler = this.core(prepared).methods["events/poll"]!;
            const answer = await handler(
                {
                    ...req,
                    params: { ...prepared.params, arguments: prepared.args, cursor: String(prepared.from), maxEvents: prepared.params.maxEvents ?? this.limits.maxPollEvents },
                },
                ctx
            );
            if (answer.error) return answer;
            if (!record(answer.result) || typeof answer.result.cursor !== "string") throw new Error("Invalid event result");
            const result = { ...answer.result, cursor: prepared.view.encodeCursor(answer.result.cursor), truncated: prepared.reset || answer.result.truncated === true };
            if (byteLength(result) > this.limits.maxPollBytes) throw new EventFailure(EXHAUSTED, "Event page exceeds byte budget; reduce maxEvents");
            return ok(req.id, result);
        } catch (error) {
            return failure(req.id, error);
        }
    }
    private async stream(req: Request, ctx: IMcpRequestContext): Promise<Response> {
        let prepared: Prepared;
        try {
            prepared = await this.prepare(req, ctx, true);
        } catch (error) {
            return failure(req.id, error);
        }
        if (!ctx.notify) return failure(req.id, new EventFailure(MCP_EVENTS_ERROR_CODES.unsupported, "This transport cannot deliver an event stream"));
        if (ctx.signal?.aborted) return ok(req.id, {});
        const tenantCount = this.tenantStreams.get(prepared.tenantId) ?? 0;
        if (this.counters.activeStreams >= this.limits.maxStreams || tenantCount >= this.limits.maxStreamsPerTenant)
            return failure(req.id, new EventFailure(EXHAUSTED, "Event stream capacity reached"));
        this.counters.activeStreams++;
        this.tenantStreams.set(prepared.tenantId, tenantCount + 1);
        const controller = new AbortController();
        const queue: Queued[] = [];
        let queuedCount = 0,
            queuedBytes = 0,
            sentCount = 0,
            sentBytes = 0,
            lastSequence = prepared.from;
        let closed = false,
            pumping = false,
            checking = false;
        let terminal: { code: number; message: string } | undefined;
        let resolveStopped!: () => void;
        const stopped = new Promise<void>((resolve) => {
            resolveStopped = resolve;
        });
        let pumpDone: Promise<void> = Promise.resolve();
        let idleDone: Promise<void> = Promise.resolve();
        const stop = () => {
            if (closed) return;
            closed = true;
            for (const item of queue.splice(0)) {
                queuedCount--;
                queuedBytes -= item.bytes;
                this.counters.pendingNotifications--;
                this.counters.pendingBytes -= item.bytes;
            }
            queueMicrotask(() => controller.abort());
            resolveStopped();
        };
        this.streams.add(stop);
        const tag = { [MCP_META.subscriptionId]: req.id };
        const terminate = (code: number, message: string) => {
            terminal = { code, message };
            stop();
        };
        const deadline = setTimeout(() => {
            this.counters.completedLeases++;
            stop();
        }, this.limits.streamLeaseMs);
        const abort = () => stop();
        ctx.signal?.addEventListener("abort", abort, { once: true });
        const authorizationContext = { ...ctx, signal: controller.signal };
        const checkIdle = async () => {
            if (closed || pumping || checking) return;
            checking = true;
            try {
                await this.authorize(prepared.tenantId, authorizationContext);
            } catch {
                if (!closed) terminate(FORBIDDEN, "Event access no longer available");
            } finally {
                checking = false;
            }
        };
        const recheck = setInterval(() => {
            if (!checking && !pumping) idleDone = checkIdle();
        }, this.limits.authorizationIntervalMs);
        const unsubscribe = this.options.journal.onChange((tenantId) => {
            if (tenantId !== prepared.tenantId || closed) return;
            try {
                if (this.options.journal.currentEpoch(tenantId) !== prepared.view.epoch) stop();
            } catch {
                stop();
            }
        });
        const pump = async () => {
            if (pumping) return;
            pumping = true;
            try {
                while (!closed && queue.length > 0) {
                    const item = queue.shift()!;
                    try {
                        await this.authorize(prepared.tenantId, authorizationContext);
                        if (closed || controller.signal.aborted) break;
                        if (item.method === "notifications/events/heartbeat") item.params.cursor = prepared.view.encodeCursor(String(lastSequence));
                        const bytes = byteLength({ jsonrpc: "2.0", method: item.method, params: item.params });
                        if (bytes > this.limits.maxStreamBytes - CONTROL_BYTES) {
                            this.counters.outputBudgetClosures++;
                            terminate(EXHAUSTED, "Event notification exceeds stream budget");
                            break;
                        }
                        if (sentCount >= this.limits.maxStreamNotifications - 1 || sentBytes + bytes > this.limits.maxStreamBytes - CONTROL_BYTES) {
                            this.counters.outputBudgetClosures++;
                            stop();
                            break;
                        }
                        let delivered = false;
                        try {
                            delivered = ctx.notify!(item.method, item.params);
                        } catch {
                            /* Treat transport exceptions like an unavailable output path. */
                        }
                        if (!delivered) {
                            this.counters.transportClosures++;
                            stop();
                            break;
                        }
                        sentCount++;
                        sentBytes += bytes;
                        if (item.sequence !== undefined) lastSequence = item.sequence;
                    } catch {
                        if (!closed) terminate(FORBIDDEN, "Event access no longer available");
                    } finally {
                        queuedCount--;
                        queuedBytes -= item.bytes;
                        this.counters.pendingNotifications--;
                        this.counters.pendingBytes -= item.bytes;
                    }
                }
            } finally {
                pumping = false;
            }
        };
        const enqueue = (method: string, params: Params = {}): boolean => {
            if (closed || controller.signal.aborted) return false;
            const rawCursor = params.cursor;
            let sequence: number | undefined;
            if (method === "notifications/events/event" && typeof rawCursor === "string") sequence = Number(rawCursor);
            if (method === "notifications/events/active") {
                const read = prepared.view.log.read(TELEMETRY_OBSERVATIONS_AVAILABLE_EVENT, prepared.args, prepared.from, {
                    maxEvents: 1,
                    ...(typeof prepared.params.maxAgeMs === "number" ? { maxAgeMs: prepared.params.maxAgeMs } : {}),
                });
                const first = read.events[0];
                sequence = first ? Math.max(prepared.from, first.seq - 1) : read.seq;
                params = { ...params, cursor: prepared.view.encodeCursor(String(sequence)), truncated: prepared.reset || params.truncated === true };
            } else if (typeof rawCursor === "string") params = { ...params, cursor: prepared.view.encodeCursor(rawCursor) };
            const bytes = byteLength({ jsonrpc: "2.0", method, params });
            if (queuedCount >= this.limits.maxPendingNotifications || queuedBytes + bytes > this.limits.maxPendingBytes) {
                this.counters.queueOverflows++;
                stop();
                return false;
            }
            queue.push({ method, params, bytes, ...(sequence === undefined ? {} : { sequence }) });
            queuedCount++;
            queuedBytes += bytes;
            this.counters.pendingNotifications++;
            this.counters.pendingBytes += bytes;
            if (!pumping) pumpDone = pump();
            return true;
        };
        const core = this.core(prepared);
        let inner: Promise<Response> | undefined;
        try {
            if (!ctx.signal?.aborted && !closed)
                inner = Promise.resolve(
                    core.methods["events/stream"]!(
                        { ...req, params: { ...prepared.params, arguments: prepared.args, cursor: String(prepared.from) } },
                        { ...ctx, signal: controller.signal, notify: enqueue }
                    )
                );
            else stop();
            void inner?.then(
                () => stop(),
                () => stop()
            );
            await stopped;
            const innerAnswer = await inner;
            await pumpDone;
            await idleDone;
            if (innerAnswer?.error) return innerAnswer;
            if (terminal && !ctx.signal?.aborted) {
                const params = { error: terminal, _meta: tag };
                const bytes = byteLength({ jsonrpc: "2.0", method: "notifications/events/terminated", params });
                if (bytes <= CONTROL_BYTES && sentCount < this.limits.maxStreamNotifications && sentBytes + bytes <= this.limits.maxStreamBytes) {
                    try {
                        ctx.notify("notifications/events/terminated", params);
                    } catch {
                        /* The output path may already be gone. */
                    }
                }
            }
            return ok(req.id, { _meta: tag });
        } catch (error) {
            return failure(req.id, error);
        } finally {
            stop();
            clearTimeout(deadline);
            clearInterval(recheck);
            unsubscribe();
            ctx.signal?.removeEventListener("abort", abort);
            this.streams.delete(stop);
            this.counters.activeStreams--;
            const count = (this.tenantStreams.get(prepared.tenantId) ?? 1) - 1;
            if (count === 0) this.tenantStreams.delete(prepared.tenantId);
            else this.tenantStreams.set(prepared.tenantId, count);
        }
    }
}

/** Builds a reconnect-scoped extension over the gateway's existing journal. */
export function createTelemetryEventsExtension(options: ITelemetryEventsExtensionOptions): TelemetryEventsExtension {
    return new TelemetryEventsExtension(options);
}
