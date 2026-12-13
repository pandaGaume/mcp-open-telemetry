import { createHmac, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { McpClient } from "@cyanmycelium/mcp-core";
import { StreamableHttpTransport } from "@cyanmycelium/mcp-core/node";
import {
    TelemetryStoreError,
    validateTelemetryIdentity,
    type ITelemetryStore,
    type ITelemetryEnvelope,
    type ITelemetryWriteResult,
    type ITelemetryQuery,
    type ITelemetryPage,
    type ITelemetryRecord,
    type IDiscoveryQuery,
    type IServiceObservation,
    type ISourceObservation,
    type ITraceResult,
    type ITelemetryStoreStatus,
    type ITelemetryStoreLimits,
    type ITelemetryStoreChange,
} from "../contract/index.js";
import type { TelemetrySignal } from "../protocol/index.js";
import { instantNano, recordsOf } from "./otlp.records.js";
import {
    canonicalTelemetryJson,
    nanoSortKey,
    nanoToRfc3339,
    telemetryHash,
    telemetryQueryFilters,
    telemetryQueryHash,
    telemetryRecordIndexes,
    validatePersistenceQuery,
    type IPersistenceFilter,
    type PersistenceScalar,
} from "./persistence.telemetry.query.js";
import { telemetryRecordCacheHash, type ITelemetryRecordCache, type ITelemetryRecordCacheIdentity, type ITelemetryRecordCacheWrite } from "./telemetry.record.cache.js";

export interface IPersistenceBackendConnection {
    url: string;
    token?: string;
    timeoutMs?: number;
    /** Configured persistence target. Omit for the slot's native target. */
    databaseId?: string;
}
export interface IPersistenceTelemetryStoreOptions extends Partial<ITelemetryStoreLimits> {
    persistence: IPersistenceBackendConnection;
    namespacePrefix: string;
    tenants: readonly string[];
    retentionMs?: number;
    cache?: ITelemetryRecordCache;
    now?: () => number;
}
export interface IPersistenceTelemetryStoreStatus extends ITelemetryStoreStatus {
    metadata: { state: "fresh" | "stale"; lastRefreshAt?: string; durability: "file-sync" | "file-and-directory-sync" | "server-configured" };
    counterScope: "collection-lifetime" | "filtered-retained";
    localRejections: { scope: "gateway-process"; records: number };
    cache?: { scope: "global"; statistics: ReturnType<ITelemetryRecordCache["status"]> };
}
interface IBackendLimits {
    maxEntriesPerAppend: number;
    maxEntryBytes: number;
    maxAppendBytes: number;
    maxIndexesPerEntry: number;
    maxIndexValueBytes: number;
    maxPageSize: number;
    maxResponseBytes: number;
    maxIdsPerQuery: number;
    maxFilters: number;
    maxCollectionEntries: number;
    maxCollectionBytes: number;
}
interface IBackendStatus {
    supported: true;
    contract: "persistence.collections.v1";
    durability: "file-sync" | "file-and-directory-sync" | "server-configured";
    records: number;
    bytes: number;
    storedRecords?: number;
    storedBytes?: number;
    accepted: number;
    rejected: number;
    expired: number;
    sequence: number;
    retentionMs: number | null;
    limits: IBackendLimits;
    cardinalityLimits?: Record<string, number>;
    counterScope?: "collection-lifetime" | "filtered-retained";
}
interface IBackendCapabilities {
    contract: "persistence.v1";
    target?: { databaseId: string; driver: string };
    collections?: { supported: boolean };
    operations?: Record<string, { operation: string; databaseId: string; isSupport: boolean; support: string }>;
}
interface IEntry {
    id: string;
    sortKey: string;
    sequence: number;
    storedAtMs: number;
    payloadHash: string;
    indexes: Record<string, PersistenceScalar>;
    payload?: ITelemetryRecord;
}
interface IEntryInput {
    id: string;
    sortKey: string;
    payload: ITelemetryRecord;
    indexes: Record<string, PersistenceScalar>;
}
interface IBackendPage {
    items: IEntry[];
    snapshotSequence: number;
    nextCursor?: string;
}
interface IGroup {
    value: PersistenceScalar;
    count: number;
    first?: PersistenceScalar;
    last?: PersistenceScalar;
    samples: Record<string, PersistenceScalar>;
}
interface IGroupPage {
    items: IGroup[];
    snapshotSequence: number;
    nextCursor?: string;
}

/** Durable primary through ordinary MCP batch tools; cache and Events never establish admission. */
export class PersistenceTelemetryStore implements ITelemetryStore {
    private readonly client: McpClient;
    private readonly tenants: ReadonlySet<string>;
    private readonly key: { namespace: string; collection: string };
    private readonly now: () => number;
    private readonly cursorKey = randomBytes(32);
    private readonly listeners = new Set<(change: ITelemetryStoreChange) => void>();
    private readonly statuses = new Map<string, IBackendStatus>();
    private readonly rejected = new Map<string, number>();
    private primary: IBackendStatus | undefined;
    private limits: ITelemetryStoreLimits = { maxRecords: 1, maxBytes: 1, maxServices: 1, maxSources: 1, maxQueryResults: 1 };
    private metadataState: "fresh" | "stale" = "stale";
    private lastRefreshAt: string | undefined;
    private initializing: Promise<void> | undefined;
    private ready = false;
    private closed = false;
    private writes: Promise<unknown> = Promise.resolve();
    private cacheOperation: Promise<unknown> | undefined;
    private backendId: string;
    private databaseId: string | undefined;
    private sqlTarget = false;
    private readonly durability: "local-disk" | "server";

    constructor(private readonly options: IPersistenceTelemetryStoreOptions) {
        const url = new URL(options.persistence.url);
        if (!["http:", "https:"].includes(url.protocol) || url.username || url.password || url.search || url.hash)
            throw new TypeError("Persistence requires an HTTP(S) MCP URL without credentials or query parameters");
        if (url.protocol === "http:" && !["127.0.0.1", "[::1]"].includes(url.hostname)) throw new TypeError("Remote persistence requires HTTPS");
        const timeout = options.persistence.timeoutMs ?? 5000;
        if (!Number.isSafeInteger(timeout) || timeout < 1 || timeout > 300000) throw new RangeError("Invalid persistence timeout");
        if (options.persistence.databaseId !== undefined && !this.validDatabaseId(options.persistence.databaseId)) throw new TypeError("Invalid persistence databaseId");
        if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(options.namespacePrefix)) throw new TypeError("Invalid persistence namespacePrefix");
        if (!Array.isArray(options.tenants) || !options.tenants.length || options.tenants.length > 1000)
            throw new TypeError("Persistence requires from 1 to 1000 configured tenants");
        this.tenants = new Set(options.tenants.map((tenant) => validateTelemetryIdentity(tenant, "tenantId")));
        if (this.tenants.size !== options.tenants.length) throw new TypeError("Duplicate persistence tenant");
        for (const value of [options.retentionMs, options.maxRecords, options.maxBytes, options.maxServices, options.maxSources, options.maxQueryResults])
            if (value !== undefined && (!Number.isSafeInteger(value) || value < 1)) throw new RangeError("Persistence limits must be positive safe integers");
        this.key = { namespace: options.namespacePrefix, collection: "telemetry" };
        this.now = options.now ?? Date.now;
        this.databaseId = options.persistence.databaseId;
        this.backendId = telemetryHash([url.toString(), this.key, this.databaseId ?? "default"]);
        this.durability = ["127.0.0.1", "[::1]"].includes(url.hostname) ? "local-disk" : "server";
        this.client = new McpClient(
            { name: "mcp-open-telemetry-persistence", version: "0.1.0" },
            new StreamableHttpTransport(url.toString(), {
                enableGetStream: false,
                ...(options.persistence.token ? { headers: { authorization: "Bearer " + options.persistence.token } } : {}),
            }),
            timeout
        );
    }

    initialize(): Promise<void> {
        if (this.closed) return Promise.reject(new TelemetryStoreError("store_closed", "Telemetry store is closed"));
        this.initializing ??= this.open();
        return this.initializing;
    }
    private async open(): Promise<void> {
        try {
            await this.client.connect();
            const capabilities = await this.rpc<IBackendCapabilities>("capabilities", {});
            this.configureTarget(capabilities);
            this.primary = await this.rpc<IBackendStatus>("status", this.key);
            this.validateStatus(this.primary);
            const server = this.primary;
            if (this.options.retentionMs !== undefined && this.options.retentionMs !== server.retentionMs)
                throw new Error("Gateway retention must match the persistence backend policy");
            const effective = {
                maxRecords: server.limits.maxCollectionEntries,
                maxBytes: server.limits.maxCollectionBytes,
                maxServices: server.cardinalityLimits?.serviceId,
                maxSources: server.cardinalityLimits?.sourceKey,
            };
            for (const [name, value] of Object.entries(effective)) {
                if (!Number.isSafeInteger(value) || (value as number) < 1) throw new Error("Persistence must advertise atomic collection and service/source cardinality quotas");
                const requested = this.options[name as keyof typeof effective];
                if (requested !== undefined && requested < (value as number)) throw new Error("Gateway quota is stricter than the operator persistence quota: " + name);
            }
            this.limits = {
                maxRecords: effective.maxRecords,
                maxBytes: effective.maxBytes,
                maxServices: effective.maxServices!,
                maxSources: effective.maxSources!,
                maxQueryResults: Math.min(this.options.maxQueryResults ?? 100, server.limits.maxPageSize, server.limits.maxIdsPerQuery),
            };
            for (const tenant of this.tenants) await this.refresh(tenant);
            this.ready = true;
            await this.cacheCall(() => this.options.cache!.initialize());
        } catch (error) {
            this.client.disconnect();
            throw error;
        }
    }
    private validDatabaseId(value: unknown): value is string {
        return typeof value === "string" && /^[A-Za-z0-9_][A-Za-z0-9._-]{0,127}$/.test(value);
    }
    private configureTarget(capabilities: IBackendCapabilities): void {
        if (capabilities?.contract !== "persistence.v1" || capabilities.collections?.supported !== true)
            throw new Error("Persistence does not advertise enabled indexed collections");
        const target = capabilities.target;
        if (target !== undefined && (!this.validDatabaseId(target?.databaseId) || !this.validDatabaseId(target.driver)))
            throw new Error("Persistence returned an invalid target descriptor");
        const requested = this.options.persistence.databaseId;
        if (requested !== undefined && (!target || (requested !== "default" && requested !== target.databaseId)))
            throw new Error("Persistence capabilities describe another target");
        const databaseId = target?.databaseId;
        if (target !== undefined && capabilities.operations === undefined) throw new Error("Persistence target omits required collection operation descriptors");
        if (capabilities.operations !== undefined) {
            for (const operation of ["append", "query", "groups", "status"]) {
                const support = capabilities.operations["collections." + operation];
                if (
                    !support ||
                    support.operation !== "collections." + operation ||
                    support.databaseId !== databaseId ||
                    support.isSupport !== true ||
                    !["full", "partial"].includes(support.support)
                )
                    throw new Error("Persistence does not support a required target collection operation");
            }
        }
        // Legacy SQLite collections (0.4) have no target descriptor and reject a
        // databaseId argument. A described native target is always canonicalized.
        this.databaseId = databaseId;
        this.sqlTarget = target?.driver === "postgresql" || target?.driver === "mysql";
        this.backendId = telemetryHash([new URL(this.options.persistence.url).toString(), this.key, databaseId ?? "default"]);
    }
    private validateStatus(value: IBackendStatus): void {
        if (
            value?.supported !== true ||
            value.contract !== "persistence.collections.v1" ||
            !["file-sync", "file-and-directory-sync", "server-configured"].includes(value.durability)
        )
            throw new Error("Persistence does not provide durable indexed collections");
        if (this.sqlTarget && value.durability !== "server-configured") throw new Error("Persistence SQL target must advertise server-configured durability");
        for (const key of ["records", "bytes", "accepted", "rejected", "expired", "sequence"] as const)
            if (!Number.isSafeInteger(value[key]) || value[key] < 0) throw new Error("Invalid persistence status counters");
        if (value.retentionMs !== null && (!Number.isSafeInteger(value.retentionMs) || value.retentionMs < 1)) throw new Error("Invalid persistence retention policy");
        for (const key of [
            "maxEntriesPerAppend",
            "maxEntryBytes",
            "maxAppendBytes",
            "maxIndexesPerEntry",
            "maxIndexValueBytes",
            "maxPageSize",
            "maxResponseBytes",
            "maxIdsPerQuery",
            "maxFilters",
            "maxCollectionEntries",
            "maxCollectionBytes",
        ] as const)
            if (!Number.isSafeInteger(value.limits?.[key]) || value.limits[key] < 1) throw new Error("Invalid or missing persistence capability limit: " + key);
    }
    private enter(tenant?: string): void {
        if (this.closed) throw new TelemetryStoreError("store_closed", "Telemetry store is closed");
        if (!this.ready) throw new Error("Persistence telemetry store must be initialized before use");
        if (tenant !== undefined && !this.tenants.has(validateTelemetryIdentity(tenant, "tenantId")))
            throw new TelemetryStoreError("invalid_query", "Tenant is not configured for this telemetry store");
    }
    private async rpc<T>(method: string, args: object): Promise<T> {
        try {
            const name = method === "capabilities" ? "persistence.capabilities" : "persistence.collections." + method;
            const result = await this.client.callTool(name, { ...args, ...(this.databaseId === undefined ? {} : { databaseId: this.databaseId }) });
            if (result.isError) throw new Error("Persistence " + method + " was refused");
            const structured = result.structuredContent;
            if (structured && typeof structured === "object") return structured as T;
            const text = result.content.find((item) => item.type === "text");
            if (text?.type !== "text") throw new Error("Persistence returned no structured result");
            return JSON.parse(text.text) as T;
        } catch (error) {
            this.metadataState = "stale";
            throw error;
        }
    }
    private async refresh(tenant: string): Promise<void> {
        try {
            const global = await this.rpc<IBackendStatus>("status", this.key);
            const scoped = await this.rpc<IBackendStatus>("status", { ...this.key, filters: [{ index: "tenantId", op: "eq", value: tenant }] });
            this.validateStatus(global);
            this.validateStatus(scoped);
            this.primary = global;
            this.statuses.set(tenant, scoped);
            this.lastRefreshAt = new Date(this.now()).toISOString();
            this.metadataState = "fresh";
        } catch (error) {
            this.metadataState = "stale";
            throw error;
        }
    }

    append(batch: ITelemetryEnvelope): Promise<ITelemetryWriteResult> {
        const operation = this.writes.then(() => this.appendBatch(batch));
        this.writes = operation.catch(() => undefined);
        return operation;
    }
    private async appendBatch(batch: ITelemetryEnvelope): Promise<ITelemetryWriteResult> {
        this.enter(batch.tenantId);
        validateTelemetryIdentity(batch.sourceId, "sourceId");
        validateTelemetryIdentity(batch.ingestionId, "ingestionId");
        instantNano(batch.receivedAt);
        if (!["traces", "logs", "metrics"].includes(batch.signal) || batch.transport !== "otlp-http")
            throw new TelemetryStoreError("invalid_envelope", "Unknown signal or ingestion transport");
        await this.refresh(batch.tenantId);
        const bounds = this.primary!.limits;
        const writeId = randomUUID();
        const entries: IEntryInput[] = [];
        let rejected = 0,
            permanent = 0,
            preparedBytes = 0;
        let remainingRecords = Math.max(0, bounds.maxCollectionEntries - (this.primary!.storedRecords ?? this.primary!.records));
        let remainingBytes = Math.max(0, bounds.maxCollectionBytes - (this.primary!.storedBytes ?? this.primary!.bytes));
        const requestOverhead = Buffer.byteLength(
            canonicalTelemetryJson({ ...this.key, ...(this.databaseId === undefined ? {} : { databaseId: this.databaseId }), entries: [], idempotencyKey: writeId + ":999999" })
        );
        for (const value of recordsOf(batch)) {
            if (entries.length >= 10000 || preparedBytes >= 16 * 1024 * 1024) {
                rejected++;
                continue;
            }
            const record = structuredClone(value);
            record.id += ":" + writeId;
            const entry = { id: record.id, sortKey: nanoSortKey(record.timeUnixNano), payload: record, indexes: telemetryRecordIndexes(record) };
            const serializedBytes = Buffer.byteLength(canonicalTelemetryJson(entry));
            const chargedBytes =
                serializedBytes +
                Object.entries(entry.indexes).reduce((sum, [name, scalar]) => sum + Buffer.byteLength(name) + Buffer.byteLength(canonicalTelemetryJson(scalar)) + 128, 128);
            if (
                Buffer.byteLength(record.id) > 256 ||
                chargedBytes > bounds.maxEntryBytes ||
                serializedBytes + requestOverhead + 1 > bounds.maxAppendBytes ||
                Object.keys(entry.indexes).length > bounds.maxIndexesPerEntry ||
                Object.values(entry.indexes).some((item) => Buffer.byteLength(canonicalTelemetryJson(item)) > bounds.maxIndexValueBytes)
            ) {
                rejected++;
                permanent++;
                continue;
            }
            if (remainingRecords < 1 || chargedBytes > remainingBytes || preparedBytes + serializedBytes > 16 * 1024 * 1024) {
                rejected++;
                continue;
            }
            remainingRecords--;
            remainingBytes -= chargedBytes;
            preparedBytes += serializedBytes;
            entries.push(entry);
        }
        let accepted = 0,
            offset = 0,
            chunkNumber = 0;
        try {
            while (offset < entries.length) {
                const chunk: IEntryInput[] = [];
                let bytes = requestOverhead;
                while (offset < entries.length && chunk.length < bounds.maxEntriesPerAppend) {
                    const candidate = entries[offset]!;
                    const size = Buffer.byteLength(canonicalTelemetryJson(candidate)) + 1;
                    if (chunk.length && bytes + size > bounds.maxAppendBytes) break;
                    chunk.push(candidate);
                    bytes += size;
                    offset++;
                }
                const result = await this.rpc<{ accepted: number; duplicates: number; rejected?: number }>("append", {
                    ...this.key,
                    entries: chunk,
                    idempotencyKey: writeId + ":" + chunkNumber++,
                });
                const committed = result.accepted + result.duplicates;
                if (
                    ![result.accepted, result.duplicates, result.rejected ?? 0].every((count) => Number.isSafeInteger(count) && count >= 0) ||
                    !Number.isSafeInteger(committed) ||
                    committed + (result.rejected ?? 0) !== chunk.length
                )
                    throw new Error("Persistence returned inconsistent committed counts");
                accepted += committed;
                rejected += result.rejected ?? 0;
            }
        } catch (error) {
            this.metadataState = "stale";
            throw error;
        }
        this.rejected.set(batch.tenantId, (this.rejected.get(batch.tenantId) ?? 0) + rejected);
        await this.refresh(batch.tenantId).catch(() => undefined);
        if (accepted > 0) {
            const change: ITelemetryStoreChange = {
                tenantId: batch.tenantId,
                signal: batch.signal,
                serviceIds: [...new Set(entries.map((entry) => entry.payload.serviceId))],
                traceIds: [...new Set(entries.map((entry) => entry.payload.payload.traceId).filter((value): value is string => typeof value === "string"))],
            };
            for (const listener of this.listeners) {
                try {
                    listener(change);
                } catch {
                    /* Observers cannot invalidate a committed batch. */
                }
            }
        }
        return { accepted, rejected, ...(accepted === 0 && rejected > 0 && permanent === 0 ? { retryable: true } : {}) };
    }

    private limit(value?: number): number {
        const count = value ?? this.limits.maxQueryResults;
        if (!Number.isSafeInteger(count) || count < 1 || count > this.limits.maxQueryResults)
            throw new TelemetryStoreError("invalid_query", "Query limit exceeds configured bounds");
        return count;
    }
    private wrapCursor(kind: string, query: object, cursor?: string): string | undefined {
        if (!cursor) return undefined;
        const tag = createHmac("sha256", this.cursorKey).update(telemetryQueryHash(kind, query)).update("\u0000").update(cursor).digest("base64url");
        const value = cursor + "." + tag;
        if (value.length > 2048) throw new Error("Persistence cursor exceeds the telemetry cursor budget");
        return value;
    }
    private unwrapCursor(kind: string, query: { cursor?: string }): string | undefined {
        if (query.cursor === undefined) return undefined;
        try {
            if (query.cursor.length > 2048) throw new Error();
            const separator = query.cursor.lastIndexOf(".");
            if (separator <= 0) throw new Error();
            const cursor = query.cursor.slice(0, separator);
            const tag = query.cursor.slice(separator + 1);
            if (!/^[A-Za-z0-9_-]{43}$/.test(tag)) throw new Error();
            const signature = Buffer.from(tag, "base64url"),
                expected = createHmac("sha256", this.cursorKey).update(telemetryQueryHash(kind, query)).update("\u0000").update(cursor).digest();
            if (signature.toString("base64url") !== tag || signature.length !== expected.length || !timingSafeEqual(signature, expected)) throw new Error();
            return cursor;
        } catch {
            throw new TelemetryStoreError("invalid_cursor", "Cursor does not belong to this gateway boot, tenant, signal and query");
        }
    }
    async query(signal: TelemetrySignal, query: ITelemetryQuery): Promise<ITelemetryPage<ITelemetryRecord>> {
        this.enter(query.tenantId);
        validatePersistenceQuery(query);
        if (!["logs", "metrics", "traces"].includes(signal)) throw new TelemetryStoreError("invalid_query", "Unknown telemetry signal");
        const filters = [...telemetryQueryFilters(query), { index: "signal", op: "eq" as const, value: signal }];
        if (filters.length > this.primary!.limits.maxFilters) throw new TelemetryStoreError("invalid_query", "Query exceeds persistence filter capability");
        const cursor = this.unwrapCursor(signal, query);
        const page = await this.rpc<IBackendPage>("query", {
            ...this.key,
            from: nanoSortKey(query.from),
            to: nanoSortKey(query.to),
            filters,
            order: query.order ?? "asc",
            limit: this.limit(query.limit),
            projection: "ids",
            ...(cursor ? { cursor } : {}),
        });
        const items = await this.hydrate(page.items, query.tenantId);
        await this.refresh(query.tenantId).catch(() => undefined);
        const nextCursor = this.wrapCursor(signal, query, page.nextCursor);
        return { items, ...(nextCursor ? { nextCursor } : {}) };
    }
    private async hydrate(metadata: readonly IEntry[], tenantId: string): Promise<ITelemetryRecord[]> {
        if (metadata.length > this.limits.maxQueryResults) throw new Error("Persistence exceeded the requested metadata page size");
        const identities = metadata.map((entry): ITelemetryRecordCacheIdentity => ({ backendId: this.backendId, tenantId, id: entry.id, hash: entry.payloadHash }));
        const cached = await this.cacheCall(() => this.options.cache!.getMany(identities));
        const records = new Map<string, ITelemetryRecord>();
        for (let index = 0; index < metadata.length; index++) {
            const record = cached?.[index];
            const entry = metadata[index]!;
            if (record && this.validRecord(record, entry, tenantId)) records.set(entry.id, record);
        }
        const missing = metadata.filter((entry) => !records.has(entry.id));
        if (missing.length) {
            let cursor: string | undefined,
                pages = 0;
            const cursors = new Set<string>(),
                fetched = new Set<string>();
            do {
                if (++pages > missing.length) throw new Error("Persistence ID lookup exceeded its bounded page count");
                const page = await this.rpc<IBackendPage>("query", {
                    ...this.key,
                    ids: missing.map((entry) => entry.id),
                    filters: [{ index: "tenantId", op: "eq", value: tenantId }],
                    projection: "full",
                    limit: this.limits.maxQueryResults,
                    ...(cursor ? { cursor } : {}),
                });
                for (const item of page.items) {
                    const expected = missing.find((entry) => entry.id === item.id);
                    if (!expected || fetched.has(item.id) || !item.payload || !this.validRecord(item.payload, expected, tenantId))
                        throw new Error("Persistence returned an invalid immutable record");
                    fetched.add(item.id);
                    records.set(item.id, item.payload);
                }
                cursor = page.nextCursor;
                if (cursor !== undefined) {
                    if (typeof cursor !== "string" || !cursor.length || cursor.length > 2048 || cursors.has(cursor) || !page.items.length)
                        throw new Error("Persistence ID lookup did not make bounded progress");
                    cursors.add(cursor);
                }
            } while (cursor !== undefined);
            for (const expected of missing) {
                if (!records.has(expected.id) && (this.primary!.retentionMs === null || expected.storedAtMs + this.primary!.retentionMs > this.now()))
                    throw new Error("Primary record unavailable after its live metadata projection");
            }
            const writes = missing.filter((entry) => records.has(entry.id)).map((entry) => this.cacheWrite(entry, records.get(entry.id)!, tenantId));
            await this.cacheCall(() => this.options.cache!.setMany(writes));
        }
        return metadata
            .filter((entry) => this.primary!.retentionMs === null || entry.storedAtMs + this.primary!.retentionMs > this.now())
            .map((entry) => records.get(entry.id))
            .filter((record): record is ITelemetryRecord => record !== undefined)
            .map((record) => structuredClone(record));
    }
    private validRecord(record: ITelemetryRecord, entry: IEntry, tenantId: string): boolean {
        try {
            return record.id === entry.id && record.tenantId === tenantId && telemetryRecordCacheHash(record) === entry.payloadHash;
        } catch {
            return false;
        }
    }
    private cacheWrite(entry: IEntry, record: ITelemetryRecord, tenantId: string): ITelemetryRecordCacheWrite {
        const retention = this.primary!.retentionMs;
        return {
            backendId: this.backendId,
            tenantId,
            id: entry.id,
            hash: entry.payloadHash,
            record,
            ...(retention === null ? {} : { ttlMs: Math.max(1, entry.storedAtMs + retention - this.now()) }),
        };
    }
    private async cacheCall<T>(operation: () => Promise<T>): Promise<T | undefined> {
        if (!this.options.cache || this.cacheOperation) return undefined;
        const pending = Promise.resolve().then(operation);
        this.cacheOperation = pending;
        void pending.then(
            () => {
                if (this.cacheOperation === pending) this.cacheOperation = undefined;
            },
            () => {
                if (this.cacheOperation === pending) this.cacheOperation = undefined;
            }
        );
        let timer: ReturnType<typeof setTimeout> | undefined;
        try {
            return await Promise.race([
                pending,
                new Promise<undefined>((resolve) => {
                    timer = setTimeout(() => resolve(undefined), Math.min(1000, this.options.persistence.timeoutMs ?? 5000));
                }),
            ]);
        } catch {
            return undefined;
        } finally {
            if (timer) clearTimeout(timer);
        }
    }

    private async groups(query: IDiscoveryQuery, groupBy: string): Promise<IGroupPage> {
        this.enter(query.tenantId);
        for (const key of Object.keys(query))
            if (!["tenantId", "limit", "cursor", "sourceId", "serviceId"].includes(key)) throw new TelemetryStoreError("invalid_query", "Unsupported discovery query field");
        const filters: IPersistenceFilter[] = [{ index: "tenantId", op: "eq", value: query.tenantId }];
        for (const index of ["sourceId", "serviceId"] as const) if (query[index] !== undefined) filters.push({ index, op: "eq", value: query[index] });
        const cursor = this.unwrapCursor(groupBy, query);
        const page = await this.rpc<IGroupPage>("groups", {
            ...this.key,
            groupBy,
            timeIndex: "receivedNano",
            sampleIndexes: ["sourceId", "serviceNamespace", "serviceName", "serviceInstanceId"],
            filters,
            limit: this.limit(query.limit),
            ...(cursor ? { cursor } : {}),
        });
        await this.refresh(query.tenantId).catch(() => undefined);
        return page;
    }
    async listServices(query: IDiscoveryQuery): Promise<ITelemetryPage<IServiceObservation>> {
        const page = await this.groups(query, "serviceId"),
            nextCursor = this.wrapCursor("serviceId", query, page.nextCursor);
        return {
            items: page.items.map((item) => ({
                tenantId: query.tenantId,
                serviceId: String(item.value),
                sourceId: String(item.samples.sourceId ?? ""),
                serviceNamespace: String(item.samples.serviceNamespace ?? ""),
                serviceName: String(item.samples.serviceName ?? ""),
                serviceInstanceId: String(item.samples.serviceInstanceId ?? ""),
                ...this.discoveryTimes(item),
            })),
            ...(nextCursor ? { nextCursor } : {}),
        };
    }
    async listSources(query: IDiscoveryQuery): Promise<ITelemetryPage<ISourceObservation>> {
        const page = await this.groups(query, "sourceId"),
            nextCursor = this.wrapCursor("sourceId", query, page.nextCursor);
        return {
            items: page.items.map((item) => ({ tenantId: query.tenantId, sourceId: String(item.value), ...this.discoveryTimes(item) })),
            ...(nextCursor ? { nextCursor } : {}),
        };
    }
    private discoveryTimes(item: IGroup): { firstSeen: string; lastSeen: string; observationAgeMs: number } {
        if (typeof item.first !== "string" || typeof item.last !== "string") throw new Error("Persistence group omitted received-time bounds");
        return { firstSeen: nanoToRfc3339(item.first), lastSeen: nanoToRfc3339(item.last), observationAgeMs: Math.max(0, this.now() - Number(BigInt(item.last) / 1_000_000n)) };
    }
    async getTrace(tenantId: string, traceId: string, limit?: number): Promise<ITraceResult> {
        this.enter(tenantId);
        this.traceId(traceId);
        const maximum = this.limit(limit);
        const page = await this.rpc<IBackendPage>("query", {
            ...this.key,
            filters: [...telemetryQueryFilters({ tenantId, traceId, from: "0", to: "18446744073709551615" }), { index: "signal", op: "eq", value: "traces" }],
            limit: maximum,
            projection: "ids",
        });
        const spans = await this.hydrate(page.items, tenantId);
        await this.refresh(tenantId).catch(() => undefined);
        const present = new Set(spans.map((item) => item.payload.spanId)),
            missing = new Set<string>();
        for (const item of spans) {
            const parent = item.payload.parentSpanId;
            if (typeof parent === "string" && parent && !/^0+$/.test(parent) && !present.has(parent)) missing.add(parent);
        }
        return { traceId, spans, missingParentSpanIds: [...missing].sort(), completeness: missing.size ? "partial" : "unknown", truncated: Boolean(page.nextCursor) };
    }
    async getSpan(tenantId: string, traceId: string, spanId: string): Promise<ITelemetryRecord | undefined> {
        this.enter(tenantId);
        this.traceId(traceId);
        if (!/^[0-9a-f]{16}$/.test(spanId) || /^0+$/.test(spanId)) throw new TelemetryStoreError("invalid_query", "Invalid spanId");
        const page = await this.rpc<IBackendPage>("query", {
            ...this.key,
            filters: [...telemetryQueryFilters({ tenantId, traceId, spanId, from: "0", to: "18446744073709551615" }), { index: "signal", op: "eq", value: "traces" }],
            limit: 1,
            projection: "ids",
        });
        const records = await this.hydrate(page.items, tenantId);
        await this.refresh(tenantId).catch(() => undefined);
        return records[0];
    }
    private traceId(value: string): void {
        if (!/^[0-9a-f]{32}$/.test(value) || /^0+$/.test(value)) throw new TelemetryStoreError("invalid_query", "Invalid traceId");
    }
    status(tenantId?: string): IPersistenceTelemetryStoreStatus {
        this.enter(tenantId);
        const source = tenantId === undefined ? this.primary! : this.statuses.get(tenantId)!;
        const localRejected = tenantId === undefined ? [...this.rejected.values()].reduce((sum, value) => sum + value, 0) : (this.rejected.get(tenantId) ?? 0);
        return {
            store: "persistence",
            durability: source.durability === "server-configured" ? "server" : this.durability,
            records: source.records,
            bytes: source.bytes,
            accepted: source.accepted,
            rejected: source.rejected,
            expired: source.expired,
            retention: { maxAgeMs: source.retentionMs },
            limits: { ...this.limits },
            acknowledgement:
                (source.durability === "server-configured"
                    ? "Accepted by persistence after transaction commit; database durability is server-configured"
                    : "Accepted by persistence after durable commit; disk policy is " + source.durability) +
                ". Filtered counters describe retained records; transport uncertainty is not exactly-once delivery.",
            queryCapabilities: { nanosecondTime: true, tenantIsolation: true, pagination: true, aggregations: false },
            metadata: { state: this.metadataState, durability: source.durability, ...(this.lastRefreshAt ? { lastRefreshAt: this.lastRefreshAt } : {}) },
            counterScope: source.counterScope ?? (tenantId === undefined ? "collection-lifetime" : "filtered-retained"),
            localRejections: { scope: "gateway-process", records: localRejected },
            ...(this.options.cache ? { cache: { scope: "global", statistics: this.options.cache.status() } } : {}),
        };
    }
    onChange(listener: (change: ITelemetryStoreChange) => void): () => void {
        if (this.closed) throw new TelemetryStoreError("store_closed", "Telemetry store is closed");
        this.listeners.add(listener);
        return () => this.listeners.delete(listener);
    }
    async close(): Promise<void> {
        if (this.closed) return;
        this.closed = true;
        await this.initializing?.catch(() => undefined);
        await this.writes.catch(() => undefined);
        this.listeners.clear();
        this.cursorKey.fill(0);
        this.client.disconnect();
        if (this.options.cache) {
            let timer: ReturnType<typeof setTimeout> | undefined;
            try {
                await Promise.race([
                    this.options.cache.close().catch(() => undefined),
                    new Promise<void>((resolve) => {
                        timer = setTimeout(resolve, 1000);
                    }),
                ]);
            } finally {
                if (timer) clearTimeout(timer);
            }
        }
    }
}
