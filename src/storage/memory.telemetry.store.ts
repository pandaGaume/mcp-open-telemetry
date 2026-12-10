import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import type { OtlpObject, TelemetrySignal } from "../protocol/index.js";
import { TelemetryStoreError, validateTelemetryIdentity } from "../contract/index.js";
import type {
    IDiscoveryQuery,
    IServiceObservation,
    ISourceObservation,
    ITelemetryEnvelope,
    ITelemetryPage,
    ITelemetryQuery,
    ITelemetryRecord,
    ITelemetryStore,
    ITelemetryStoreChange,
    ITelemetryStoreLimits,
    ITelemetryStoreStatus,
    ITelemetryWriteResult,
    ITraceResult,
} from "../contract/index.js";
import { attributesOf, instantNano, metricDataPoint, objectsOf, recordsOf, stringAttribute } from "./otlp.records.js";

export interface IMemoryTelemetryStoreOptions extends Partial<ITelemetryStoreLimits> {
    retentionMs?: number;
    /** Injectable clock for expiry/freshness tests. */
    now?: () => number;
}

interface IStored {
    record: ITelemetryRecord;
    bytes: number;
    storedAt: number;
    sequence: number;
}
interface ICursor {
    query: string;
    snapshot: number;
    afterId: string;
    afterTime?: string;
}
interface ICounters {
    accepted: number;
    rejected: number;
    expired: number;
}

function requiredIdentity(value: unknown, name: string): asserts value is string {
    try {
        validateTelemetryIdentity(value, name);
    } catch (error) {
        throw new TelemetryStoreError("invalid_query", error instanceof Error ? error.message : "Invalid telemetry identity");
    }
}

function canonical(value: unknown): string {
    if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
    if (typeof value === "object" && value !== null) {
        return `{${Object.keys(value)
            .filter((key) => (value as Record<string, unknown>)[key] !== undefined)
            .sort()
            .map((key) => `${JSON.stringify(key)}:${canonical((value as Record<string, unknown>)[key])}`)
            .join(",")}}`;
    }
    return JSON.stringify(value) ?? "null";
}

function queryHash(kind: string, query: object): string {
    const values = { ...query } as Record<string, unknown>;
    delete values.cursor;
    return createHash("sha256")
        .update(canonical({ kind, ...values }))
        .digest("base64url");
}

function matchesAttributes(actual: Record<string, unknown>, expected: Record<string, unknown> | undefined): boolean {
    return expected === undefined || Object.entries(expected).every(([key, value]) => Object.hasOwn(actual, key) && canonical(actual[key]) === canonical(value));
}

function pointOf(record: ITelemetryRecord): OtlpObject {
    return record.signal === "metrics" ? metricDataPoint(record.payload) : record.payload;
}

function compareRecords(left: ITelemetryRecord, right: ITelemetryRecord): number {
    const a = BigInt(left.timeUnixNano);
    const b = BigInt(right.timeUnixNano);
    return a < b ? -1 : a > b ? 1 : left.id < right.id ? -1 : left.id > right.id ? 1 : 0;
}

/** Bounded development store. Every accepted record is lost when the process exits. */
export class MemoryTelemetryStore implements ITelemetryStore {
    private readonly _limits: ITelemetryStoreLimits;
    private readonly _retentionMs: number;
    private readonly _now: () => number;
    private readonly _cursorKey = randomBytes(32);
    private readonly _entries: IStored[] = [];
    private readonly _listeners = new Set<(change: ITelemetryStoreChange) => void>();
    private readonly _counters: ICounters = { accepted: 0, rejected: 0, expired: 0 };
    private readonly _tenantCounters = new Map<string, ICounters>();
    private _bytes = 0;
    private _sequence = 0;
    private _closed = false;

    constructor(options: IMemoryTelemetryStoreOptions = {}) {
        this._limits = {
            maxRecords: options.maxRecords ?? 10_000,
            maxBytes: options.maxBytes ?? 16 * 1024 * 1024,
            maxServices: options.maxServices ?? 1_000,
            maxSources: options.maxSources ?? 1_000,
            maxQueryResults: options.maxQueryResults ?? 100,
        };
        this._retentionMs = options.retentionMs ?? 3_600_000;
        for (const [key, value] of Object.entries({ ...this._limits, retentionMs: this._retentionMs })) {
            if (!Number.isSafeInteger(value) || value <= 0) throw new RangeError(`${key} must be a positive safe integer`);
        }
        this._now = options.now ?? Date.now;
    }

    async append(batch: ITelemetryEnvelope): Promise<ITelemetryWriteResult> {
        this._enter();
        requiredIdentity(batch.tenantId, "tenantId");
        requiredIdentity(batch.sourceId, "sourceId");
        requiredIdentity(batch.ingestionId, "ingestionId");
        if (!["logs", "metrics", "traces"].includes(batch.signal) || batch.transport !== "otlp-http")
            throw new TelemetryStoreError("invalid_envelope", "Unknown signal or ingestion transport");
        instantNano(batch.receivedAt);
        this._expire();
        const services = new Set(this._entries.map((entry) => entry.record.serviceId));
        const sources = new Set(this._entries.map((entry) => canonical([entry.record.tenantId, entry.record.sourceId])));
        const result: ITelemetryWriteResult = { accepted: 0, rejected: 0 };
        let permanentlyRejected = 0;
        const changedServices = new Set<string>();
        const changedTraces = new Set<string>();
        const storedAt = this._now();
        for (const candidate of recordsOf(batch)) {
            const record = structuredClone(candidate);
            record.id = `${record.id}:${this._sequence + 1}`;
            const bytes = Buffer.byteLength(JSON.stringify(record));
            const source = canonical([record.tenantId, record.sourceId]);
            if (bytes > this._limits.maxBytes) {
                result.rejected++;
                permanentlyRejected++;
                continue;
            }
            if (
                this._entries.length >= this._limits.maxRecords ||
                this._bytes + bytes > this._limits.maxBytes ||
                (!services.has(record.serviceId) && services.size >= this._limits.maxServices) ||
                (!sources.has(source) && sources.size >= this._limits.maxSources)
            ) {
                result.rejected++;
                continue;
            }
            this._entries.push({ record, bytes, storedAt, sequence: ++this._sequence });
            this._bytes += bytes;
            services.add(record.serviceId);
            sources.add(source);
            changedServices.add(record.serviceId);
            if (typeof record.payload.traceId === "string") changedTraces.add(record.payload.traceId);
            result.accepted++;
        }
        this._counters.accepted += result.accepted;
        this._counters.rejected += result.rejected;
        if (result.accepted > 0 || this._tenantCounters.has(batch.tenantId)) {
            const counters = this._tenantCounters.get(batch.tenantId) ?? { accepted: 0, rejected: 0, expired: 0 };
            counters.accepted += result.accepted;
            counters.rejected += result.rejected;
            this._tenantCounters.set(batch.tenantId, counters);
        }
        if (result.accepted > 0) {
            const change: ITelemetryStoreChange = { tenantId: batch.tenantId, signal: batch.signal, serviceIds: [...changedServices], traceIds: [...changedTraces] };
            for (const listener of this._listeners) {
                try {
                    listener(change);
                } catch {
                    /* A subscriber cannot invalidate an acknowledged append. */
                }
            }
        }
        return { ...result, ...(result.accepted === 0 && result.rejected > 0 && permanentlyRejected === 0 ? { retryable: true } : {}) };
    }

    async query(signal: TelemetrySignal, query: ITelemetryQuery): Promise<ITelemetryPage<ITelemetryRecord>> {
        this._enter();
        this._expire();
        this._validateQuery(query);
        if (!["logs", "metrics", "traces"].includes(signal)) throw new TelemetryStoreError("invalid_query", "Unknown telemetry signal");
        const from = instantNano(query.from);
        const to = instantNano(query.to);
        if (to <= from) throw new TelemetryStoreError("invalid_query", "to must be after from");
        const limit = this._limit(query.limit);
        const hash = queryHash(signal, query);
        const cursor = query.cursor === undefined ? undefined : this._decodeCursor(query.cursor, hash);
        const snapshot = cursor?.snapshot ?? this._sequence;
        const direction = query.order === "desc" ? -1 : 1;
        const selected = this._entries
            .filter(({ record, sequence }) => sequence <= snapshot && record.tenantId === query.tenantId && record.signal === signal && this._matches(record, query, from, to))
            .map(({ record }) => record)
            .sort((a, b) => direction * compareRecords(a, b));
        const after =
            cursor === undefined
                ? selected
                : selected.filter((record) => direction * compareRecords(record, { timeUnixNano: cursor.afterTime!, id: cursor.afterId } as ITelemetryRecord) > 0);
        const page = after.slice(0, limit);
        const last = page.at(-1);
        return {
            items: structuredClone(page),
            ...(after.length > page.length && last !== undefined
                ? { nextCursor: this._encodeCursor({ query: hash, snapshot, afterId: last.id, afterTime: last.timeUnixNano }) }
                : {}),
        };
    }

    async listServices(query: IDiscoveryQuery): Promise<ITelemetryPage<IServiceObservation>> {
        this._enter();
        this._expire();
        requiredIdentity(query.tenantId, "tenantId");
        const hash = queryHash("services", query);
        const cursor = query.cursor === undefined ? undefined : this._decodeCursor(query.cursor, hash);
        const snapshot = cursor?.snapshot ?? this._sequence;
        const services = new Map<string, IServiceObservation>();
        for (const { record, sequence } of this._entries) {
            if (
                sequence > snapshot ||
                record.tenantId !== query.tenantId ||
                (query.sourceId !== undefined && record.sourceId !== query.sourceId) ||
                (query.serviceId !== undefined && record.serviceId !== query.serviceId)
            )
                continue;
            const existing = services.get(record.serviceId);
            if (existing) {
                if (instantNano(record.receivedAt) < instantNano(existing.firstSeen)) existing.firstSeen = record.receivedAt;
                if (instantNano(record.receivedAt) > instantNano(existing.lastSeen)) existing.lastSeen = record.receivedAt;
                existing.observationAgeMs = this._age(existing.lastSeen);
            } else {
                services.set(record.serviceId, {
                    serviceId: record.serviceId,
                    tenantId: record.tenantId,
                    sourceId: record.sourceId,
                    serviceNamespace: stringAttribute(record.resource, "service.namespace"),
                    serviceName: stringAttribute(record.resource, "service.name"),
                    serviceInstanceId: stringAttribute(record.resource, "service.instance.id"),
                    firstSeen: record.receivedAt,
                    lastSeen: record.receivedAt,
                    observationAgeMs: this._age(record.receivedAt),
                });
            }
        }
        return this._discoveryPage([...services.values()], (service) => service.serviceId, query, hash, snapshot, cursor);
    }

    async listSources(query: IDiscoveryQuery): Promise<ITelemetryPage<ISourceObservation>> {
        this._enter();
        this._expire();
        requiredIdentity(query.tenantId, "tenantId");
        const hash = queryHash("sources", query);
        const cursor = query.cursor === undefined ? undefined : this._decodeCursor(query.cursor, hash);
        const snapshot = cursor?.snapshot ?? this._sequence;
        const sources = new Map<string, ISourceObservation>();
        for (const { record, sequence } of this._entries) {
            if (
                sequence > snapshot ||
                record.tenantId !== query.tenantId ||
                (query.sourceId !== undefined && record.sourceId !== query.sourceId) ||
                (query.serviceId !== undefined && record.serviceId !== query.serviceId)
            )
                continue;
            const existing = sources.get(record.sourceId);
            if (existing) {
                if (instantNano(record.receivedAt) < instantNano(existing.firstSeen)) existing.firstSeen = record.receivedAt;
                if (instantNano(record.receivedAt) > instantNano(existing.lastSeen)) existing.lastSeen = record.receivedAt;
                existing.observationAgeMs = this._age(existing.lastSeen);
            } else
                sources.set(record.sourceId, {
                    sourceId: record.sourceId,
                    tenantId: record.tenantId,
                    firstSeen: record.receivedAt,
                    lastSeen: record.receivedAt,
                    observationAgeMs: this._age(record.receivedAt),
                });
        }
        return this._discoveryPage([...sources.values()], (source) => source.sourceId, query, hash, snapshot, cursor);
    }

    async getTrace(tenantId: string, traceId: string, limit?: number): Promise<ITraceResult> {
        this._enter();
        this._expire();
        requiredIdentity(tenantId, "tenantId");
        this._traceId(traceId);
        const maximum = this._limit(limit);
        const all = this._entries
            .filter(({ record }) => record.tenantId === tenantId && record.signal === "traces" && record.payload.traceId === traceId)
            .map(({ record }) => record)
            .sort(compareRecords);
        const spans = all.slice(0, maximum);
        const present = new Set(spans.map((record) => record.payload.spanId));
        const missing = new Set<string>();
        for (const record of spans) {
            const parent = record.payload.parentSpanId;
            if (typeof parent === "string" && parent !== "" && !/^0+$/.test(parent) && !present.has(parent)) missing.add(parent);
        }
        return {
            traceId,
            spans: structuredClone(spans),
            missingParentSpanIds: [...missing].sort(),
            completeness: missing.size > 0 ? "partial" : "unknown",
            truncated: all.length > spans.length,
        };
    }

    async getSpan(tenantId: string, traceId: string, spanId: string): Promise<ITelemetryRecord | undefined> {
        this._enter();
        this._expire();
        requiredIdentity(tenantId, "tenantId");
        this._traceId(traceId);
        if (!/^[0-9a-f]{16}$/.test(spanId) || /^0+$/.test(spanId)) throw new TelemetryStoreError("invalid_query", "spanId must be a nonzero lowercase hex span identifier");
        const result = this._entries.find(
            ({ record }) => record.tenantId === tenantId && record.signal === "traces" && record.payload.traceId === traceId && record.payload.spanId === spanId
        );
        return result === undefined ? undefined : structuredClone(result.record);
    }

    status(tenantId?: string): ITelemetryStoreStatus {
        this._expire();
        if (tenantId !== undefined) requiredIdentity(tenantId, "tenantId");
        const records = tenantId === undefined ? this._entries : this._entries.filter(({ record }) => record.tenantId === tenantId);
        const counters = tenantId === undefined ? this._counters : (this._tenantCounters.get(tenantId) ?? { accepted: 0, rejected: 0, expired: 0 });
        return {
            store: "memory",
            durability: "memory",
            records: records.length,
            bytes: records.reduce((sum, record) => sum + record.bytes, 0),
            ...counters,
            retention: { maxAgeMs: this._retentionMs },
            limits: { ...this._limits },
            acknowledgement: "Accepted into bounded process memory; lost on restart. Tenant counters cover retained active tenant state.",
            queryCapabilities: { nanosecondTime: true, tenantIsolation: true, pagination: true, aggregations: false },
        };
    }

    onChange(listener: (change: ITelemetryStoreChange) => void): () => void {
        this._enter();
        this._listeners.add(listener);
        return () => {
            this._listeners.delete(listener);
        };
    }

    async close(): Promise<void> {
        this._closed = true;
        this._entries.length = 0;
        this._tenantCounters.clear();
        this._listeners.clear();
        this._bytes = 0;
    }

    private _validateQuery(query: ITelemetryQuery): void {
        requiredIdentity(query.tenantId, "tenantId");
        const supported = new Set([
            "tenantId",
            "from",
            "to",
            "sourceId",
            "serviceId",
            "serviceNamespace",
            "serviceName",
            "serviceInstanceId",
            "scopeName",
            "scopeVersion",
            "resourceAttributes",
            "attributes",
            "eventName",
            "severityMin",
            "severityMax",
            "traceId",
            "spanId",
            "metricName",
            "order",
            "limit",
            "cursor",
        ]);
        if (Object.keys(query).some((key) => !supported.has(key))) throw new TelemetryStoreError("invalid_query", "Unsupported query field or aggregation");
        if (typeof query.from !== "string" || typeof query.to !== "string") throw new TelemetryStoreError("invalid_query", "from and to are required strings");
        if (query.order !== undefined && query.order !== "asc" && query.order !== "desc") throw new TelemetryStoreError("invalid_query", "order must be asc or desc");
        for (const value of [query.attributes, query.resourceAttributes])
            if (value !== undefined && (typeof value !== "object" || value === null || Array.isArray(value) || Object.keys(value).length > 64))
                throw new TelemetryStoreError("invalid_query", "Attribute filters must be bounded objects");
        for (const value of [query.severityMin, query.severityMax])
            if (value !== undefined && (!Number.isInteger(value) || value < 0 || value > 24))
                throw new TelemetryStoreError("invalid_query", "Severity bounds must be integers between 0 and 24");
        if (query.severityMin !== undefined && query.severityMax !== undefined && query.severityMin > query.severityMax)
            throw new TelemetryStoreError("invalid_query", "severityMax must not be below severityMin");
    }

    private _matches(record: ITelemetryRecord, query: ITelemetryQuery, from: bigint, to: bigint): boolean {
        const time = BigInt(record.timeUnixNano);
        if (time < from || time >= to) return false;
        if (query.sourceId !== undefined && record.sourceId !== query.sourceId) return false;
        if (query.serviceId !== undefined && record.serviceId !== query.serviceId) return false;
        if (query.serviceNamespace !== undefined && stringAttribute(record.resource, "service.namespace") !== query.serviceNamespace) return false;
        if (query.serviceName !== undefined && stringAttribute(record.resource, "service.name") !== query.serviceName) return false;
        if (query.serviceInstanceId !== undefined && stringAttribute(record.resource, "service.instance.id") !== query.serviceInstanceId) return false;
        if (query.scopeName !== undefined && record.scope.name !== query.scopeName) return false;
        if (query.scopeVersion !== undefined && record.scope.version !== query.scopeVersion) return false;
        if (!matchesAttributes(attributesOf(record.resource.attributes), query.resourceAttributes)) return false;
        const point = pointOf(record);
        if (!matchesAttributes(attributesOf(point.attributes), query.attributes)) return false;
        if (query.eventName !== undefined && point.eventName !== query.eventName) return false;
        if (query.traceId !== undefined || query.spanId !== undefined) {
            const correlations = record.signal === "metrics" ? objectsOf(point.exemplars) : [point];
            if (
                !correlations.some(
                    (correlation) => (query.traceId === undefined || correlation.traceId === query.traceId) && (query.spanId === undefined || correlation.spanId === query.spanId)
                )
            )
                return false;
        }
        if (query.metricName !== undefined && (record.signal !== "metrics" || record.payload.name !== query.metricName)) return false;
        const severity = typeof point.severityNumber === "number" ? point.severityNumber : 0;
        if (query.severityMin !== undefined && severity < query.severityMin) return false;
        if (query.severityMax !== undefined && severity > query.severityMax) return false;
        return true;
    }

    private _discoveryPage<T>(items: T[], id: (item: T) => string, query: IDiscoveryQuery, hash: string, snapshot: number, cursor: ICursor | undefined): ITelemetryPage<T> {
        const selected = items.filter((item) => cursor === undefined || id(item) > cursor.afterId).sort((a, b) => (id(a) < id(b) ? -1 : id(a) > id(b) ? 1 : 0));
        const page = selected.slice(0, this._limit(query.limit));
        const last = page.at(-1);
        return {
            items: structuredClone(page),
            ...(selected.length > page.length && last !== undefined ? { nextCursor: this._encodeCursor({ query: hash, snapshot, afterId: id(last) }) } : {}),
        };
    }

    private _limit(limit: number | undefined): number {
        const value = limit ?? this._limits.maxQueryResults;
        if (!Number.isInteger(value) || value < 1 || value > this._limits.maxQueryResults)
            throw new TelemetryStoreError("invalid_query", `limit must be between 1 and ${this._limits.maxQueryResults}`);
        return value;
    }

    private _traceId(traceId: string): void {
        if (!/^[0-9a-f]{32}$/.test(traceId) || /^0+$/.test(traceId)) throw new TelemetryStoreError("invalid_query", "traceId must be a nonzero lowercase hex trace identifier");
    }

    private _encodeCursor(cursor: ICursor): string {
        const body = Buffer.from(JSON.stringify(cursor)).toString("base64url");
        return `${body}.${createHmac("sha256", this._cursorKey).update(body).digest("base64url")}`;
    }

    private _decodeCursor(value: string, hash: string): ICursor {
        try {
            if (typeof value !== "string" || value.length > 2_048) throw new Error();
            const pieces = value.split(".");
            if (pieces.length !== 2) throw new Error();
            const body = pieces[0]!;
            const signature = Buffer.from(pieces[1]!, "base64url");
            const expected = createHmac("sha256", this._cursorKey).update(body).digest();
            if (signature.length !== expected.length || !timingSafeEqual(signature, expected)) throw new Error();
            const cursor = JSON.parse(Buffer.from(body, "base64url").toString("utf8")) as ICursor;
            if (
                cursor.query !== hash ||
                !Number.isSafeInteger(cursor.snapshot) ||
                cursor.snapshot < 0 ||
                typeof cursor.afterId !== "string" ||
                (cursor.afterTime !== undefined && !/^(0|[1-9][0-9]*)$/.test(cursor.afterTime))
            )
                throw new Error();
            return cursor;
        } catch {
            throw new TelemetryStoreError("invalid_cursor", "Cursor does not belong to this store, tenant, signal and query");
        }
    }

    private _age(receivedAt: string): number {
        return Math.max(0, this._now() - Number(instantNano(receivedAt) / 1_000_000n));
    }

    private _expire(): void {
        const cutoff = this._now() - this._retentionMs;
        for (let index = this._entries.length - 1; index >= 0; index--) {
            const entry = this._entries[index]!;
            if (entry.storedAt > cutoff) continue;
            this._entries.splice(index, 1);
            this._bytes -= entry.bytes;
            this._counters.expired++;
            const counters = this._tenantCounters.get(entry.record.tenantId);
            if (counters) counters.expired++;
        }
        const activeTenants = new Set(this._entries.map(({ record }) => record.tenantId));
        for (const tenant of this._tenantCounters.keys()) if (!activeTenants.has(tenant)) this._tenantCounters.delete(tenant);
    }

    private _enter(): void {
        if (this._closed) throw new TelemetryStoreError("store_closed", "Telemetry store is closed");
    }
}
