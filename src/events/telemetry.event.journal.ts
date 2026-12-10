import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import { McpEventLog, McpEventsError, MCP_EVENTS_ERROR_CODES } from "@cyanmycelium/mcp-core";
import type { McpEventDefinition } from "@cyanmycelium/mcp-core";
import { validateTelemetryIdentity } from "../contract/index.js";
import type { ITelemetryStoreChange } from "../contract/index.js";
import type { TelemetrySignal } from "../protocol/index.js";

export const TELEMETRY_OBSERVATIONS_AVAILABLE_EVENT = "telemetry.observations.available";

/** Fixed advisory metadata only. An event does not establish an agent's state. */
export const TELEMETRY_OBSERVATIONS_AVAILABLE_DEFINITION: McpEventDefinition = {
    name: TELEMETRY_OBSERVATIONS_AVAILABLE_EVENT,
    description: "Accepted observations are available for an authorized tenant to query. This does not establish agent state or durable storage.",
    delivery: ["poll", "push"],
    inputSchema: { type: "object", properties: { tenantId: { type: "string", minLength: 1, maxLength: 256 } }, required: ["tenantId"], additionalProperties: false },
    payloadSchema: {
        type: "object",
        properties: {
            tenantId: { type: "string" },
            signal: { enum: ["logs", "metrics", "traces"] },
            observationsAvailable: { const: true },
            agentState: { const: "unknown" },
            basis: { const: "accepted-store-change" },
            durability: { const: "memory" },
        },
        required: ["tenantId", "signal", "observationsAvailable", "agentState", "basis", "durability"],
        additionalProperties: false,
    },
    matches: (args, data) => args.tenantId === data.tenantId,
};

export interface ITelemetryEventJournalOptions {
    capacityPerTenant: number;
    maxTenants: number;
    maxBytes: number;
    retentionMs: number;
    maxPayloadBytes: number;
    coalesceMs: number;
}

/** The optional fixed key is an embedding/test seam; default keys last only one journal instance. */
export interface ITelemetryEventJournalRuntimeOptions {
    now?: () => number;
    cursorKey?: Uint8Array;
}

export type TelemetryEventCursorResult = { kind: "valid"; sequence: string | null } | { kind: "reset"; sequence: "0"; reason: "epoch-changed" | "retention" } | { kind: "invalid" };

export interface ITelemetryTenantEventLog {
    readonly log: McpEventLog;
    readonly epoch: string;
    encodeCursor(sequence: string | null): string | null;
    decodeCursor(cursor: unknown): TelemetryEventCursorResult;
}

export interface ITelemetryEventJournalStatus {
    tenants: number;
    bytes: number;
    retainedEvents: number;
    pendingEvents: number;
    dropped: { oversizedPayload: number; byteBudget: number };
    limits: ITelemetryEventJournalOptions;
    disposed: boolean;
}

interface IEntryAccounting {
    seq: number;
    bytes: number;
    at: number;
}
interface ITenantState {
    tenantId: string;
    epoch: string;
    log: McpEventLog;
    view: ITelemetryTenantEventLog;
    createdAt: number;
    trusted: boolean;
    entries: IEntryAccounting[];
    pending: Set<TelemetrySignal>;
    bytes: number;
}
interface ICursorPayload {
    v: 1;
    process: string;
    tenant: string;
    name: string;
    epoch: string;
    sequence: string;
}
const canonicalPosition = (value: unknown): value is string => typeof value === "string" && /^(?:0|[1-9]\d{0,15})$/.test(value) && Number.isSafeInteger(Number(value));

/**
 * Tenant-local Core event logs with bounded accounting, admission and opaque cursors.
 * Core owns event storage and replay. Whole-tenant eviction provides physical expiry
 * because the installed Core log exposes no operation for removing an old prefix.
 */
export class TelemetryEventJournal {
    private readonly _options: ITelemetryEventJournalOptions;
    private readonly _now: () => number;
    private readonly _key: Buffer;
    private readonly _processEpoch = randomBytes(16).toString("base64url");
    private readonly _tenants = new Map<string, ITenantState>();
    private readonly _listeners = new Set<(tenantId: string) => void>();
    private readonly _sweepTimer: NodeJS.Timeout;
    private _flushTimer: NodeJS.Timeout | undefined;
    private _bytes = 0;
    private _disposed = false;
    private readonly _dropped = { oversizedPayload: 0, byteBudget: 0 };

    constructor(options: ITelemetryEventJournalOptions, runtime: ITelemetryEventJournalRuntimeOptions = {}) {
        const selected: ITelemetryEventJournalOptions = {
            capacityPerTenant: options.capacityPerTenant,
            maxTenants: options.maxTenants,
            maxBytes: options.maxBytes,
            retentionMs: options.retentionMs,
            maxPayloadBytes: options.maxPayloadBytes,
            coalesceMs: options.coalesceMs,
        };
        for (const [name, value] of Object.entries(selected)) {
            if (!Number.isSafeInteger(value) || value < (name === "coalesceMs" ? 0 : 1)) throw new TypeError(`Invalid event journal option: ${name}`);
        }
        if (selected.coalesceMs > 2147483647) throw new TypeError("Event coalescing interval exceeds the Node timer range");
        if (runtime.cursorKey !== undefined && runtime.cursorKey.byteLength !== 32) throw new TypeError("Event cursor keys must contain exactly 32 bytes");
        this._options = selected;
        this._now = runtime.now ?? Date.now;
        this._key = runtime.cursorKey === undefined ? randomBytes(32) : Buffer.from(runtime.cursorKey);
        this._sweepTimer = setInterval(() => this._expire(), Math.min(options.retentionMs, 1000));
        this._sweepTimer.unref();
    }

    /** Reads may admit bounded empty namespaces, but never evict another tenant. */
    getTenant(tenantId: string, _options: { create: false } = { create: false }): ITelemetryTenantEventLog {
        this._assertOpen();
        validateTelemetryIdentity(tenantId, "tenantId");
        this._expire();
        const existing = this._tenants.get(tenantId);
        if (existing) return existing.view;
        if (this._tenants.size >= this._options.maxTenants) throw new McpEventsError(MCP_EVENTS_ERROR_CODES.resourceExhausted, "Event tenant namespace capacity is exhausted");
        return this._create(tenantId, false).view;
    }

    /** Pure epoch lookup for observers: never expires, admits or replaces a tenant. */
    currentEpoch(tenantId: string): string | undefined {
        return this._tenants.get(tenantId)?.epoch;
    }

    /** Called only for accepted store changes; source details are deliberately discarded. */
    publish(change: ITelemetryStoreChange): void {
        this._assertOpen();
        validateTelemetryIdentity(change.tenantId, "tenantId");
        if (!["logs", "metrics", "traces"].includes(change.signal)) throw new TypeError("Invalid telemetry signal");
        const payloadBytes = Buffer.byteLength(JSON.stringify(this._payload(change.tenantId, change.signal)));
        if (payloadBytes > this._options.maxPayloadBytes) {
            this._dropped.oversizedPayload++;
            return;
        }
        this._expire();
        let state = this._tenants.get(change.tenantId);
        if (!state) {
            while (this._tenants.size >= this._options.maxTenants) {
                const candidate = [...this._tenants.values()].find((tenant) => !tenant.trusted) ?? (this._tenants.values().next().value as ITenantState | undefined);
                if (!candidate) break;
                this._remove(candidate);
            }
            state = this._create(change.tenantId, true);
        }
        state.trusted = true;
        this._tenants.delete(state.tenantId);
        this._tenants.set(state.tenantId, state);
        state.pending.add(change.signal);
        if (this._options.coalesceMs === 0) this._flushState(state);
        else if (!this._flushTimer) {
            this._flushTimer = setTimeout(() => {
                this._flushTimer = undefined;
                this.flush();
            }, this._options.coalesceMs);
            this._flushTimer.unref();
        }
    }

    /** Flushes at most three coalesced signal notifications per admitted tenant. */
    flush(): void {
        if (this._disposed) return;
        if (this._flushTimer) {
            clearTimeout(this._flushTimer);
            this._flushTimer = undefined;
        }
        this._expire();
        for (const state of [...this._tenants.values()]) this._flushState(state);
    }

    onChange(listener: (tenantId: string) => void): () => void {
        this._assertOpen();
        this._listeners.add(listener);
        return () => {
            this._listeners.delete(listener);
        };
    }

    status(): ITelemetryEventJournalStatus {
        if (!this._disposed) this._expire();
        return {
            tenants: this._tenants.size,
            bytes: this._bytes,
            retainedEvents: [...this._tenants.values()].reduce((sum, state) => sum + state.entries.length, 0),
            pendingEvents: [...this._tenants.values()].reduce((sum, state) => sum + state.pending.size, 0),
            dropped: { ...this._dropped },
            limits: { ...this._options },
            disposed: this._disposed,
        };
    }

    dispose(): void {
        if (this._disposed) return;
        this._disposed = true;
        clearInterval(this._sweepTimer);
        if (this._flushTimer) clearTimeout(this._flushTimer);
        this._flushTimer = undefined;
        for (const state of [...this._tenants.values()]) this._remove(state);
        this._listeners.clear();
        this._key.fill(0);
    }

    private _create(tenantId: string, trusted: boolean): ITenantState {
        const existing = this._tenants.get(tenantId);
        if (existing) {
            existing.trusted ||= trusted;
            return existing;
        }
        const epoch = randomBytes(16).toString("base64url");
        const log = new McpEventLog({ capacity: this._options.capacityPerTenant, now: this._now }).define(TELEMETRY_OBSERVATIONS_AVAILABLE_DEFINITION);
        const state: ITenantState = {
            tenantId,
            epoch,
            log,
            createdAt: this._now(),
            trusted,
            entries: [],
            pending: new Set(),
            bytes: 0,
            view: { log, epoch, encodeCursor: (sequence) => this._encode(state, sequence), decodeCursor: (cursor) => this._decode(state, cursor) },
        };
        this._tenants.set(tenantId, state);
        return state;
    }

    private _payload(tenantId: string, signal: TelemetrySignal): Record<string, unknown> {
        return { tenantId, signal, observationsAvailable: true, agentState: "unknown", basis: "accepted-store-change", durability: "memory" };
    }

    private _flushState(initial: ITenantState): void {
        if (this._tenants.get(initial.tenantId) !== initial) return;
        const pending = [...initial.pending];
        initial.pending.clear();
        let state = initial;
        for (const signal of pending) {
            if (this._tenants.get(state.tenantId) !== state) break;
            if (state.log.head >= Number.MAX_SAFE_INTEGER) {
                this._remove(state);
                state = this._create(state.tenantId, true);
            }
            const at = this._now();
            const sequence = state.log.head + 1;
            const eventId = `${state.epoch}-${sequence.toString(36)}`;
            const timestamp = new Date(at).toISOString();
            const data = this._payload(state.tenantId, signal);
            const bytes = Buffer.byteLength(JSON.stringify({ eventId, name: TELEMETRY_OBSERVATIONS_AVAILABLE_EVENT, timestamp, data }));
            if (bytes > this._options.maxBytes) {
                this._dropped.byteBudget++;
                continue;
            }
            const removedForCapacity = state.entries.length >= this._options.capacityPerTenant ? (state.entries[0]?.bytes ?? 0) : 0;
            while (this._bytes - removedForCapacity + bytes > this._options.maxBytes) {
                const candidate = [...this._tenants.values()].find((tenant) => tenant !== state && tenant.bytes > 0);
                if (!candidate) break;
                this._remove(candidate);
            }
            if (this._bytes - removedForCapacity + bytes > this._options.maxBytes) {
                this._remove(state);
                state = this._create(state.tenantId, true);
                this._append(state, signal);
                continue;
            }
            if (removedForCapacity > 0) {
                state.entries.shift();
                state.bytes -= removedForCapacity;
                this._bytes -= removedForCapacity;
            }
            state.entries.push({ seq: sequence, bytes, at });
            state.bytes += bytes;
            this._bytes += bytes;
            try {
                state.log.publish(TELEMETRY_OBSERVATIONS_AVAILABLE_EVENT, data, { eventId, timestamp });
            } catch {
                /* Core commits before notifying listeners; a failing listener cannot undo the advisory event. */
            }
            this._notify(state.tenantId);
        }
    }

    private _append(state: ITenantState, signal: TelemetrySignal): void {
        state.pending.add(signal);
        this._flushState(state);
    }

    private _expire(): void {
        if (this._disposed) return;
        const cutoff = this._now() - this._options.retentionMs;
        for (const state of [...this._tenants.values()]) if ((state.entries[0]?.at ?? state.createdAt) <= cutoff) this._remove(state);
    }

    private _remove(state: ITenantState): void {
        if (this._tenants.get(state.tenantId) !== state) return;
        this._tenants.delete(state.tenantId);
        this._bytes -= state.bytes;
        state.pending.clear();
        this._notify(state.tenantId);
    }

    private _notify(tenantId: string): void {
        for (const listener of [...this._listeners]) {
            try {
                listener(tenantId);
            } catch {
                /* Event observers cannot invalidate an accepted store append. */
            }
        }
    }

    private _encode(state: ITenantState, sequence: string | null): string | null {
        this._assertOpen();
        if (sequence === null) return null;
        if (!canonicalPosition(sequence) || Number(sequence) > state.log.head) throw new TypeError("Invalid event cursor position");
        const payload: ICursorPayload = { v: 1, process: this._processEpoch, tenant: state.tenantId, name: TELEMETRY_OBSERVATIONS_AVAILABLE_EVENT, epoch: state.epoch, sequence };
        const iv = randomBytes(12);
        const cipher = createCipheriv("aes-256-gcm", this._key, iv);
        cipher.setAAD(this._aad(state.tenantId));
        const ciphertext = Buffer.concat([cipher.update(JSON.stringify(payload), "utf8"), cipher.final()]);
        return `evt1.${Buffer.concat([iv, ciphertext, cipher.getAuthTag()]).toString("base64url")}`;
    }

    private _decode(state: ITenantState, cursor: unknown): TelemetryEventCursorResult {
        if (this._disposed) return { kind: "invalid" };
        if (cursor === null) return { kind: "valid", sequence: null };
        if (typeof cursor !== "string" || cursor.length > 2048 || !/^evt1\.[A-Za-z0-9_-]+$/.test(cursor)) return { kind: "invalid" };
        try {
            const encoded = cursor.slice(5);
            const bytes = Buffer.from(encoded, "base64url");
            if (bytes.length < 29 || bytes.toString("base64url") !== encoded) return { kind: "invalid" };
            const decipher = createDecipheriv("aes-256-gcm", this._key, bytes.subarray(0, 12));
            decipher.setAAD(this._aad(state.tenantId));
            decipher.setAuthTag(bytes.subarray(-16));
            const value: unknown = JSON.parse(Buffer.concat([decipher.update(bytes.subarray(12, -16)), decipher.final()]).toString("utf8"));
            if (!value || typeof value !== "object" || Array.isArray(value)) return { kind: "invalid" };
            const payload = value as Partial<ICursorPayload>;
            if (
                payload.v !== 1 ||
                payload.tenant !== state.tenantId ||
                payload.name !== TELEMETRY_OBSERVATIONS_AVAILABLE_EVENT ||
                !canonicalPosition(payload.sequence) ||
                typeof payload.epoch !== "string" ||
                typeof payload.process !== "string"
            )
                return { kind: "invalid" };
            if (payload.process !== this._processEpoch || payload.epoch !== state.epoch || this._tenants.get(state.tenantId) !== state)
                return { kind: "reset", sequence: "0", reason: "epoch-changed" };
            if (Number(payload.sequence) > state.log.head) return { kind: "invalid" };
            return { kind: "valid", sequence: payload.sequence };
        } catch {
            return { kind: "invalid" };
        }
    }

    private _aad(tenantId: string): Buffer {
        return Buffer.from(`telemetry-events:1\u0000${tenantId}\u0000${TELEMETRY_OBSERVATIONS_AVAILABLE_EVENT}`, "utf8");
    }

    private _assertOpen(): void {
        if (this._disposed) throw new Error("Event journal is disposed");
    }
}
