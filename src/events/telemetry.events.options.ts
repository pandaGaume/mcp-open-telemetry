/** Bounds for the volatile MCP Events Beta publication. No persistence backend is implied. */
export interface ITelemetryEventsOptions {
    readonly enabled?: boolean;
    readonly capacityPerTenant?: number;
    readonly maxTenants?: number;
    readonly maxBytes?: number;
    readonly retentionMs?: number;
    readonly coalesceMs?: number;
    readonly maxPayloadBytes?: number;
    readonly maxStreams?: number;
    readonly maxStreamsPerTenant?: number;
    readonly maxPollEvents?: number;
    readonly maxPollBytes?: number;
    readonly authorizationTimeoutMs?: number;
    readonly authorizationIntervalMs?: number;
    readonly maxConcurrentAuthorizations?: number;
    readonly heartbeatMs?: number;
    readonly streamLeaseMs?: number;
    readonly maxPendingNotifications?: number;
    readonly maxPendingBytes?: number;
    readonly maxStreamNotifications?: number;
    readonly maxStreamBytes?: number;
}

export type ResolvedTelemetryEventsOptions = Required<ITelemetryEventsOptions>;

/** A permanent feed uses bounded, renewable streams with resumable tenant cursors. */
export const TELEMETRY_EVENTS_DEFAULTS: Readonly<ResolvedTelemetryEventsOptions> = Object.freeze({
    enabled: true,
    capacityPerTenant: 64,
    maxTenants: 256,
    maxBytes: 8 * 1024 * 1024,
    retentionMs: 300000,
    coalesceMs: 100,
    maxPayloadBytes: 2048,
    maxStreams: 64,
    maxStreamsPerTenant: 8,
    maxPollEvents: 100,
    maxPollBytes: 1024 * 1024,
    authorizationTimeoutMs: 2000,
    authorizationIntervalMs: 1000,
    maxConcurrentAuthorizations: 128,
    heartbeatMs: 1000,
    streamLeaseMs: 30000,
    maxPendingNotifications: 128,
    maxPendingBytes: 512 * 1024,
    maxStreamNotifications: 512,
    maxStreamBytes: 1024 * 1024,
});

/** Validate before creating listeners; unknown or unbounded values fail closed. */
export function resolveTelemetryEventsOptions(value: ITelemetryEventsOptions = {}): ResolvedTelemetryEventsOptions {
    if (!value || typeof value !== "object" || Array.isArray(value)) throw new TypeError("events must be an object");
    for (const key of Object.keys(value)) if (!Object.hasOwn(TELEMETRY_EVENTS_DEFAULTS, key)) throw new TypeError("Unknown events setting: " + key);
    const result = { ...TELEMETRY_EVENTS_DEFAULTS, ...value };
    if (typeof result.enabled !== "boolean") throw new TypeError("events.enabled must be boolean");
    for (const key of Object.keys(TELEMETRY_EVENTS_DEFAULTS) as (keyof ResolvedTelemetryEventsOptions)[]) {
        if (key === "enabled") continue;
        const number = result[key];
        if (!Number.isSafeInteger(number) || number < (key === "coalesceMs" ? 0 : 1) || number > 2147483647)
            throw new RangeError("events." + key + " must be a bounded safe integer");
    }
    if (result.heartbeatMs > 300000) throw new RangeError("events.heartbeatMs must not exceed 300000");
    if (result.maxPollBytes < 256) throw new RangeError("events.maxPollBytes must be at least 256");
    if (result.maxPendingBytes < 1024 || result.maxStreamBytes < 1024 || result.maxStreamNotifications < 3)
        throw new RangeError("Event delivery budgets must reserve bounded control-message space");
    if (result.maxPayloadBytes > result.maxBytes) throw new RangeError("events.maxPayloadBytes exceeds maxBytes");
    if (result.maxStreamsPerTenant > result.maxStreams) throw new RangeError("events.maxStreamsPerTenant exceeds maxStreams");
    return result;
}
