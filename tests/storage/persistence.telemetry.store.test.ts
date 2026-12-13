import { createHmac } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ITelemetryRecord, ITelemetryStoreChange } from "../../src/contract/index.js";
import { PersistenceTelemetryStore } from "../../src/storage/persistence.telemetry.store.js";
import { canonicalTelemetryJson, telemetryHash } from "../../src/storage/persistence.telemetry.query.js";
import { telemetryRecordCacheHash, type ITelemetryRecordCache, type ITelemetryRecordCacheWrite } from "../../src/storage/telemetry.record.cache.js";
import { envelope, logs, QUERY } from "./fixtures.js";

const wire = vi.hoisted(() => ({ call: vi.fn(), connect: vi.fn(), disconnect: vi.fn() }));
vi.mock("@cyanmycelium/mcp-core", () => ({
    McpClient: class {
        connect = wire.connect;
        callTool = wire.call;
        disconnect = wire.disconnect;
    },
}));
interface Row {
    id: string;
    sortKey: string;
    sequence: number;
    storedAtMs: number;
    payloadHash: string;
    indexes: Record<string, string | number | boolean>;
    payload: ITelemetryRecord;
}
const opened: PersistenceTelemetryStore[] = [];
const limits = {
    maxEntriesPerAppend: 2,
    maxEntryBytes: 64 * 1024,
    maxAppendBytes: 128 * 1024,
    maxIndexesPerEntry: 512,
    maxIndexValueBytes: 8192,
    maxPageSize: 100,
    maxResponseBytes: 1024 * 1024,
    maxIdsPerQuery: 100,
    maxFilters: 256,
    maxCollectionEntries: 1000,
    maxCollectionBytes: 4 * 1024 * 1024,
};
let now: number, rows: Row[], sequence: number, retentionMs: number | null, fail: string | undefined, badAck: boolean;
let capabilityTarget: { databaseId: string; driver: string } | undefined;
let backendDurability: "file-sync" | "file-and-directory-sync" | "server-configured";
const calls: { method: string; args: Record<string, any> }[] = [];
// Test-only MCP companion model. SQLite transaction and disk recovery are tested in the backend/E2E suites.
function selected(args: Record<string, any>): Row[] {
    let found = rows.filter((row) => retentionMs === null || row.storedAtMs + retentionMs > now);
    if (args.ids) found = found.filter((row) => args.ids.includes(row.id));
    if (args.from) found = found.filter((row) => row.sortKey >= args.from);
    if (args.to) found = found.filter((row) => row.sortKey < args.to);
    for (const filter of args.filters ?? [])
        found = found.filter((row) =>
            filter.op === "eq"
                ? row.indexes[filter.index] === filter.value
                : filter.op === "gte"
                  ? row.indexes[filter.index]! >= filter.value
                  : row.indexes[filter.index]! <= filter.value
        );
    return found;
}
beforeEach(() => {
    limits.maxCollectionEntries = 1000;
    now = Date.parse("2026-12-10T12:00:00Z");
    rows = [];
    sequence = 0;
    retentionMs = 10000;
    fail = undefined;
    badAck = false;
    capabilityTarget = undefined;
    backendDurability = "file-sync";
    calls.length = 0;
    wire.connect.mockResolvedValue(undefined);
    wire.disconnect.mockReset();
    wire.call.mockImplementation(async (name: string, args: Record<string, any>) => {
        const method = name === "persistence.capabilities" ? "capabilities" : name.replace("persistence.collections.", "");
        calls.push({ method, args });
        if (fail === method) return { isError: true, content: [] };
        let value: unknown;
        if (method === "capabilities") {
            value = {
                contract: "persistence.v1",
                collections: { supported: true },
                ...(capabilityTarget
                    ? {
                          target: capabilityTarget,
                          operations: Object.fromEntries(
                              ["append", "query", "groups", "status"].map((operation) => [
                                  "collections." + operation,
                                  { operation: "collections." + operation, databaseId: capabilityTarget!.databaseId, isSupport: true, support: "full" },
                              ])
                          ),
                      }
                    : {}),
            };
        } else if (method === "status") {
            const found = selected(args);
            value = {
                supported: true,
                contract: "persistence.collections.v1",
                durability: backendDurability,
                records: found.length,
                bytes: found.reduce((sum, row) => sum + Buffer.byteLength(canonicalTelemetryJson(row.payload)), 0),
                accepted: found.length,
                rejected: 0,
                expired: rows.length - found.length,
                sequence,
                retentionMs,
                limits,
                cardinalityLimits: { serviceId: 1000, sourceKey: 1000 },
                counterScope: args.filters ? "filtered-retained" : "collection-lifetime",
            };
        } else if (method === "append") {
            if (badAck) value = { accepted: 0, duplicates: 0, sequence };
            else {
                for (const entry of args.entries) rows.push({ ...structuredClone(entry), sequence: ++sequence, storedAtMs: now, payloadHash: telemetryHash(entry.payload) });
                value = { accepted: args.entries.length, duplicates: 0, sequence };
            }
        } else if (method === "query") {
            const cursor = args.cursor ? JSON.parse(Buffer.from(args.cursor, "base64url").toString("utf8")) : undefined;
            const snapshot = cursor?.snapshot ?? sequence;
            const direction = args.order === "desc" ? -1 : 1;
            const found = selected(args)
                .filter((row) => row.sequence <= snapshot)
                .sort((a, b) => direction * (a.sortKey.localeCompare(b.sortKey) || a.id.localeCompare(b.id)));
            const after = cursor ? found.slice(found.findIndex((row) => row.id === cursor.after) + 1) : found;
            const page = after.slice(0, args.limit ?? 100);
            value = {
                items: page.map((row) => (args.projection === "ids" ? { ...row, payload: undefined } : structuredClone(row))),
                snapshotSequence: snapshot,
                ...(after.length > page.length ? { nextCursor: Buffer.from(JSON.stringify({ snapshot, after: page.at(-1)!.id })).toString("base64url") } : {}),
            };
        } else if (method === "groups") {
            const state = args.cursor ? JSON.parse(Buffer.from(args.cursor.split(".")[0], "base64url").toString("utf8")) : undefined;
            const snapshot = state?.snapshot ?? sequence;
            const grouped = new Map<string, Row[]>();
            for (const row of selected(args).filter((entry) => entry.sequence <= snapshot)) {
                const key = String(row.indexes[args.groupBy]);
                grouped.set(key, [...(grouped.get(key) ?? []), row]);
            }
            const items = [...grouped]
                .sort(([a], [b]) => Buffer.compare(Buffer.from("string:" + JSON.stringify(a)), Buffer.from("string:" + JSON.stringify(b))))
                .filter(([value]) => !state || "string:" + JSON.stringify(value) > state.after[0])
                .map(([value, entries]) => ({
                    value,
                    count: entries.length,
                    first: entries.map((row) => String(row.indexes[args.timeIndex])).sort()[0],
                    last: entries
                        .map((row) => String(row.indexes[args.timeIndex]))
                        .sort()
                        .at(-1),
                    samples: Object.fromEntries(args.sampleIndexes.map((name: string) => [name, entries[0]!.indexes[name]])),
                }));
            const page = items.slice(0, args.limit);
            const input = { ...args };
            delete input.cursor;
            const body = page.length
                ? Buffer.from(
                      JSON.stringify({
                          query: telemetryHash({ kind: "groups", input, subject: "broker-namespace" }),
                          snapshot,
                          after: ["string:" + JSON.stringify(page.at(-1)!.value)],
                          expires: Date.now() + 900000,
                      })
                  ).toString("base64url")
                : "";
            const cursor = body + "." + createHmac("sha256", "test-only-backend-key").update(body).digest("base64url");
            value = { items: page, snapshotSequence: snapshot, ...(items.length > page.length ? { nextCursor: cursor } : {}) };
        } else throw new Error("Unexpected companion method");
        return { structuredContent: value, content: [] };
    });
});
afterEach(async () => {
    for (const store of opened.splice(0)) await store.close();
});
function store(cache?: ITelemetryRecordCache, extra = {}) {
    const value = new PersistenceTelemetryStore({
        persistence: { url: "http://127.0.0.1:49123/persistence/mcp", timeoutMs: 200 },
        namespacePrefix: "otel",
        tenants: ["tenant-a", "tenant-b"],
        now: () => now,
        ...(cache ? { cache } : {}),
        ...extra,
    });
    opened.push(value);
    return value;
}
function cache(): ITelemetryRecordCache & { values: Map<string, ITelemetryRecordCacheWrite>; poison: boolean; fail: boolean } {
    return {
        values: new Map(),
        poison: false,
        fail: false,
        initialize: vi.fn(async () => {}),
        close: vi.fn(async () => {}),
        status: () => ({
            initialized: true,
            closed: false,
            hits: 0,
            misses: 0,
            errors: 0,
            timeouts: 0,
            saturated: 0,
            invalidValues: 0,
            written: 0,
            writeRejected: 0,
            activeCalls: 0,
            pendingNotifications: 0,
        }),
        async setMany(entries) {
            if (this.fail) throw new Error("Cache unavailable");
            for (const entry of entries) this.values.set(entry.id, structuredClone(entry));
        },
        async getMany(expected) {
            return expected.map((identity) => {
                const entry = this.values.get(identity.id),
                    record = entry?.record;
                if (!record || entry.backendId !== identity.backendId || entry.tenantId !== identity.tenantId || entry.hash !== identity.hash) return undefined;
                return this.poison ? { ...record, tenantId: "tenant-b" } : structuredClone(record);
            });
        },
    };
}

describe("persistent telemetry companion adapter", () => {
    it.each(["postgresql", "mysql"] as const)("canonicalizes a %s target for all RPCs and reports server durability on loopback", async (driver) => {
        capabilityTarget = { databaseId: driver + "-main", driver };
        backendDurability = "server-configured";
        const value = store(undefined, { persistence: { url: "http://127.0.0.1:49123/persistence/mcp", databaseId: "default" } });
        await value.initialize();
        expect(calls[0]).toEqual({ method: "capabilities", args: { databaseId: "default" } });
        expect(await value.append(logs(["1796904000000000001"]))).toEqual({ accepted: 1, rejected: 0 });
        expect((await value.query("logs", QUERY)).items[0]!.timeUnixNano).toBe("1796904000000000001");
        await value.listServices({ tenantId: "tenant-a" });
        await value.listSources({ tenantId: "tenant-a" });
        await value.getTrace("tenant-a", "a".repeat(32));
        await value.getSpan("tenant-a", "a".repeat(32), "b".repeat(16));
        expect(calls.slice(1).every((call) => call.args.databaseId === capabilityTarget!.databaseId)).toBe(true);
        expect(new Set(calls.map((call) => call.method))).toEqual(new Set(["capabilities", "status", "append", "query", "groups"]));
        expect(value.status()).toMatchObject({ durability: "server", metadata: { durability: "server-configured" } });
        expect(value.status().acknowledgement).toContain("transaction commit");
        expect(value.status().acknowledgement).not.toContain("durable commit");
    });
    it("discovers an omitted native target and partitions immutable cache identities by canonical target", async () => {
        backendDurability = "server-configured";
        capabilityTarget = { databaseId: "pg-main", driver: "postgresql" };
        const projection = cache(),
            hits = vi.spyOn(projection, "getMany");
        const first = store(projection);
        await first.initialize();
        expect(calls[0]).toEqual({ method: "capabilities", args: {} });
        expect(calls.slice(1).every((call) => call.args.databaseId === "pg-main")).toBe(true);
        await first.append(logs(["1"]));
        await first.query("logs", QUERY);
        const nativeId = hits.mock.calls.at(-1)![0][0]!.backendId;
        const same = store(projection, { persistence: { url: "http://127.0.0.1:49123/persistence/mcp", databaseId: "pg-main" } });
        await same.initialize();
        await same.query("logs", QUERY);
        expect(hits.mock.calls.at(-1)![0][0]!.backendId).toBe(nativeId);
        capabilityTarget = { databaseId: "mysql-main", driver: "mysql" };
        const other = store(projection, { persistence: { url: "http://127.0.0.1:49123/persistence/mcp", databaseId: "mysql-main" } });
        await other.initialize();
        calls.length = 0;
        await other.query("logs", QUERY);
        expect(hits.mock.calls.at(-1)![0][0]!.backendId).not.toBe(nativeId);
        expect(calls.filter((call) => call.method === "query" && call.args.projection === "full")).toHaveLength(1);
    });
    it("rejects mismatched or undescribed explicit targets before any collection RPC", async () => {
        const explicit = { persistence: { url: "http://127.0.0.1:49123/persistence/mcp", databaseId: "pg-main" } };
        await expect(store(undefined, explicit).initialize()).rejects.toThrow("another target");
        capabilityTarget = { databaseId: "mysql-main", driver: "mysql" };
        await expect(store(undefined, explicit).initialize()).rejects.toThrow("another target");
        expect(calls.every((call) => call.method === "capabilities")).toBe(true);
    });
    it("rejects disabled required operation support instead of falling back to another target", async () => {
        capabilityTarget = { databaseId: "pg-main", driver: "postgresql" };
        backendDurability = "server-configured";
        const original = wire.call.getMockImplementation()!;
        wire.call.mockImplementation(async (name: string, args: Record<string, any>) => {
            const result = await original(name, args);
            if (name === "persistence.capabilities") {
                result.structuredContent.operations = Object.fromEntries(
                    ["append", "query", "groups", "status"].map((operation) => [
                        "collections." + operation,
                        { operation: "collections." + operation, databaseId: "pg-main", support: operation === "query" ? "none" : "full", isSupport: operation !== "query" },
                    ])
                );
            }
            return result;
        });
        await expect(store().initialize()).rejects.toThrow("required target collection operation");
        expect(calls).toHaveLength(1);
    });
    it("rejects SQL capabilities paired with a file durability claim", async () => {
        capabilityTarget = { databaseId: "pg-main", driver: "postgresql" };
        await expect(store().initialize()).rejects.toThrow("server-configured durability");
        expect(calls.map((call) => call.method)).toEqual(["capabilities", "status"]);
    });
    it("accepts an opaque driver descriptor with server-configured durability", async () => {
        capabilityTarget = { databaseId: "custom-main", driver: "operator-driver.v1" };
        backendDurability = "server-configured";
        const value = store();
        await value.initialize();
        expect(value.status()).toMatchObject({ durability: "server", metadata: { durability: "server-configured" } });
        expect(calls.slice(1).every((call) => call.args.databaseId === "custom-main")).toBe(true);
    });
    it.each(["unbounded/driver", "a".repeat(129)])("rejects driver descriptors outside the persistence target segment contract", async (driver) => {
        capabilityTarget = { databaseId: "custom-main", driver };
        await expect(store().initialize()).rejects.toThrow("invalid target descriptor");
        expect(calls.map((call) => call.method)).toEqual(["capabilities"]);
    });
    it("requires target operation descriptors while keeping undescribed legacy SQLite compatible", async () => {
        capabilityTarget = { databaseId: "pg-main", driver: "postgresql" };
        const original = wire.call.getMockImplementation()!;
        wire.call.mockImplementation(async (name: string, args: Record<string, any>) => {
            const result = await original(name, args);
            if (name === "persistence.capabilities") delete result.structuredContent.operations;
            return result;
        });
        await expect(store().initialize()).rejects.toThrow("omits required collection operation descriptors");
        expect(calls.map((call) => call.method)).toEqual(["capabilities"]);
        capabilityTarget = undefined;
        const legacy = store();
        await legacy.initialize();
        expect(legacy.status()).toMatchObject({ durability: "local-disk", metadata: { durability: "file-sync" } });
        expect(calls.every((call) => call.args.databaseId === undefined)).toBe(true);
    });
    it.each(["\\".repeat(256), '"'.repeat(256)])("keeps long escaped-source backend cursors within the MCP budget and bound to query and boot", async (sourceId) => {
        const first = store();
        await first.initialize();
        await first.append(logs(["1"], { sourceId }));
        await first.append(logs(["2"], { sourceId: "z" }));
        const page = await first.listSources({ tenantId: "tenant-a", limit: 1 });
        expect(page.items.map((item) => item.sourceId)).toEqual([sourceId]);
        expect(page.nextCursor).toBeDefined();
        expect(page.nextCursor!.length).toBeLessThanOrEqual(2048);
        const backendCursor = page.nextCursor!.slice(0, page.nextCursor!.lastIndexOf("."));
        expect(backendCursor.length).toBeGreaterThan(1500);
        expect(backendCursor.split(".")).toHaveLength(2);
        const second = await first.listSources({ tenantId: "tenant-a", limit: 1, cursor: page.nextCursor! });
        expect(second.items.map((item) => item.sourceId)).toEqual(["z"]);
        expect(second.nextCursor).toBeUndefined();
        expect(calls.filter((call) => call.method === "groups").at(-1)!.args.cursor).toBe(backendCursor);
        for (const changed of [
            { tenantId: "tenant-b", limit: 1 },
            { tenantId: "tenant-a", limit: 2 },
            { tenantId: "tenant-a", limit: 1, sourceId: "z" },
        ])
            await expect(first.listSources({ ...changed, cursor: page.nextCursor! })).rejects.toMatchObject({ code: "invalid_cursor" });
        await expect(first.listServices({ tenantId: "tenant-a", limit: 1, cursor: page.nextCursor! })).rejects.toMatchObject({ code: "invalid_cursor" });
        await expect(first.listSources({ tenantId: "tenant-a", limit: 1, cursor: page.nextCursor! + "!" })).rejects.toMatchObject({ code: "invalid_cursor" });
        await expect(first.listSources({ tenantId: "tenant-a", limit: 1, cursor: "A" + page.nextCursor!.slice(1) })).rejects.toMatchObject({ code: "invalid_cursor" });
        await first.close();
        const reopened = store();
        await reopened.initialize();
        await expect(reopened.listSources({ tenantId: "tenant-a", limit: 1, cursor: page.nextCursor! })).rejects.toMatchObject({ code: "invalid_cursor" });
    });
    it("initializes metadata only, preserves records and exact nanoseconds across adapter restart, and rejects old cursors", async () => {
        const first = store();
        await first.initialize();
        expect(calls.every((call) => call.method === "capabilities" || call.method === "status")).toBe(true);
        expect(calls[0]).toEqual({ method: "capabilities", args: {} });
        expect(calls.every((call) => call.args.databaseId === undefined)).toBe(true);
        expect(await first.append(logs(["1796904000000000001", "1796904000000000003", "1796904000000000005"]))).toEqual({ accepted: 3, rejected: 0 });
        expect(calls.filter((call) => call.method === "append").map((call) => call.args.entries.length)).toEqual([2, 1]);
        const page = await first.query("logs", { ...QUERY, limit: 1 });
        const ids = (await first.query("logs", QUERY)).items.map((record) => record.id);
        await first.append(logs(["1796904000000000002"], { ingestionId: "later" }));
        expect((await first.query("logs", { ...QUERY, limit: 1, cursor: page.nextCursor! })).items[0]!.timeUnixNano).toBe("1796904000000000003");
        await first.close();
        const reopened = store();
        await reopened.initialize();
        const records = (await reopened.query("logs", QUERY)).items;
        expect(records.filter((record) => ids.includes(record.id))).toHaveLength(3);
        expect(records.map((record) => record.timeUnixNano)).toEqual(["1796904000000000001", "1796904000000000002", "1796904000000000003", "1796904000000000005"]);
        await expect(reopened.query("logs", { ...QUERY, limit: 1, cursor: page.nextCursor! })).rejects.toMatchObject({ code: "invalid_cursor" });
        expect(reopened.status()).toMatchObject({ store: "persistence", durability: "local-disk", records: 4 });
    });
    it("enforces tenant filters, canonical attributes and same-exemplar correlation without scanning or mutable page cache", async () => {
        const value = store();
        await value.initialize();
        await value.append(logs(["1"], { tenantId: "tenant-b" }));
        expect((await value.query("logs", QUERY)).items).toEqual([]);
        await value.append(
            envelope("metrics", [
                {
                    name: "latency",
                    gauge: {
                        dataPoints: [
                            {
                                timeUnixNano: "2",
                                asDouble: 3,
                                exemplars: [
                                    { traceId: "a".repeat(32), spanId: "b".repeat(16) },
                                    { traceId: "c".repeat(32), spanId: "d".repeat(16) },
                                ],
                            },
                        ],
                    },
                },
            ])
        );
        expect((await value.query("metrics", { ...QUERY, traceId: "a".repeat(32), spanId: "d".repeat(16) })).items).toEqual([]);
        expect((await value.query("metrics", { ...QUERY, traceId: "a".repeat(32), spanId: "b".repeat(16) })).items).toHaveLength(1);
        await value.append(logs(["3"]));
        expect((await value.query("logs", { ...QUERY, attributes: { kind: "test" }, resourceAttributes: { "service.name": "sample" } })).items).toHaveLength(1);
        expect((await value.listServices({ tenantId: "tenant-a" })).items).toHaveLength(1);
        expect((await value.listSources({ tenantId: "tenant-a" })).items[0]!.sourceId).toBe("source-a");
        await expect(value.query("logs", { ...QUERY, tenantId: "unknown" })).rejects.toMatchObject({ code: "invalid_query" });
        expect(
            calls
                .filter((call) => ["query", "groups"].includes(call.method))
                .every((call) => call.args.filters.some((filter: any) => filter.index === "tenantId" && filter.op === "eq"))
        ).toBe(true);
    });
    it.each(["file-sync", "server-configured"] as const)("does not acknowledge a %s failed commit or invalid primary acknowledgement", async (policy) => {
        backendDurability = policy;
        if (policy === "server-configured") capabilityTarget = { databaseId: "pg-main", driver: "postgresql" };
        const value = store();
        await value.initialize();
        const changes: ITelemetryStoreChange[] = [];
        value.onChange((change) => changes.push(change));
        fail = "append";
        await expect(value.append(logs(["1"]))).rejects.toThrow("refused");
        expect(changes).toEqual([]);
        expect(rows).toEqual([]);
        fail = undefined;
        badAck = true;
        await expect(value.append(logs(["2"]))).rejects.toThrow("inconsistent committed counts");
        expect(changes).toEqual([]);
        badAck = false;
        expect(await value.append(logs(["3"]))).toEqual({ accepted: 1, rejected: 0 });
        expect(changes).toHaveLength(1);
        const keys = calls.filter((call) => call.method === "append").map((call) => call.args.idempotencyKey);
        expect(new Set(keys).size).toBe(keys.length);
    });
    it("uses verified immutable cache hits, falls back on poisoning/failure, and never resurrects expired rows", async () => {
        const projection = cache(),
            value = store(projection);
        await value.initialize();
        await value.append(logs(["1"]));
        expect(projection.values.size).toBe(0);
        await value.query("logs", QUERY);
        expect(projection.values.size).toBe(1);
        const cached = [...projection.values.values()][0]!;
        expect(cached.hash).toBe(telemetryRecordCacheHash(cached.record));
        calls.length = 0;
        expect((await value.query("logs", QUERY)).items).toHaveLength(1);
        expect(calls.filter((call) => call.method === "query" && call.args.projection === "full")).toHaveLength(0);
        projection.poison = true;
        expect((await value.query("logs", QUERY)).items[0]!.tenantId).toBe("tenant-a");
        expect(calls.some((call) => call.method === "query" && call.args.projection === "full")).toBe(true);
        projection.fail = true;
        expect(await value.append(logs(["2"]))).toEqual({ accepted: 1, rejected: 0 });
        fail = "query";
        await expect(value.query("logs", QUERY)).rejects.toThrow("refused");
        expect(value.status().metadata.state).toBe("stale");
        fail = undefined;
        now += 10000;
        expect((await value.query("logs", QUERY)).items).toEqual([]);
        expect(projection.values.size).toBeGreaterThan(0);
        expect(value.status("tenant-a").records).toBe(0);
    });
    it("negotiates atomic quotas and retention policy rather than promising unsupported local limits", async () => {
        await expect(store(undefined, { maxRecords: 1 }).initialize()).rejects.toThrow("stricter");
        await expect(store(undefined, { retentionMs: 1 }).initialize()).rejects.toThrow("retention");
        const value = store();
        await value.initialize();
        expect(value.status("tenant-a")).toMatchObject({ records: 0, counterScope: "filtered-retained", limits: { maxRecords: 1000 } });
        const original = wire.call.getMockImplementation()!;
        wire.call.mockImplementation(async (name: string, args: Record<string, any>) => {
            const result = await original(name, args);
            if (name.endsWith("append")) fail = "status";
            return result;
        });
        expect(await value.append(logs(["1"]))).toEqual({ accepted: 1, rejected: 0 });
        expect(value.status().metadata.state).toBe("stale");
    });
    it("returns known capacity partial success and retryable full rejection without overwriting committed rows", async () => {
        limits.maxCollectionEntries = 2;
        const value = store();
        await value.initialize();
        expect(await value.append(logs(["1", "2", "3"]))).toEqual({ accepted: 2, rejected: 1 });
        expect(await value.append(logs(["4"]))).toEqual({ accepted: 0, rejected: 1, retryable: true });
        expect((await value.query("logs", QUERY)).items.map((record) => record.timeUnixNano)).toEqual(["1", "2"]);
    });
    it.each(["file-sync", "server-configured"] as const)("waits for %s primary commit before notifying and includes uint64 maximum in trace lookups", async (policy) => {
        backendDurability = policy;
        if (policy === "server-configured") capabilityTarget = { databaseId: "pg-main", driver: "postgresql" };
        const value = store();
        await value.initialize();
        const changes: ITelemetryStoreChange[] = [];
        value.onChange((change) => changes.push(change));
        const original = wire.call.getMockImplementation()!;
        let release!: () => void;
        let waiting = false;
        const gate = new Promise<void>((resolve) => {
            release = resolve;
        });
        wire.call.mockImplementation(async (name: string, args: Record<string, any>) => {
            if (name.endsWith("append")) {
                waiting = true;
                await gate;
            }
            return original(name, args);
        });
        const traceId = "1".repeat(32),
            spanId = "2".repeat(16);
        const pending = value.append(envelope("traces", [{ traceId, spanId, startTimeUnixNano: "18446744073709551615", endTimeUnixNano: "18446744073709551615" }]));
        await vi.waitFor(() => expect(waiting).toBe(true));
        expect(changes).toEqual([]);
        expect(rows).toEqual([]);
        release();
        await pending;
        expect(changes).toHaveLength(1);
        expect((await value.getTrace("tenant-a", traceId)).spans[0]!.payload.spanId).toBe(spanId);
        expect((await value.getSpan("tenant-a", traceId, spanId))?.timeUnixNano).toBe("18446744073709551615");
    });
    it("follows byte-limited primary ID pages within the requested ID budget", async () => {
        const value = store();
        await value.initialize();
        await value.append(logs(["1", "2", "3"]));
        const original = wire.call.getMockImplementation()!;
        wire.call.mockImplementation(async (name: string, args: Record<string, any>) => {
            const result = await original(name, args);
            const page = result.structuredContent;
            if (name.endsWith("query") && args.projection === "full" && page.items.length > 1) {
                const first = page.items[0];
                return {
                    ...result,
                    structuredContent: {
                        ...page,
                        items: [first],
                        nextCursor: Buffer.from(JSON.stringify({ snapshot: page.snapshotSequence, after: first.id })).toString("base64url"),
                    },
                };
            }
            return result;
        });
        expect((await value.query("logs", QUERY)).items.map((record) => record.timeUnixNano)).toEqual(["1", "2", "3"]);
        expect(calls.filter((call) => call.method === "query" && call.args.projection === "full")).toHaveLength(3);
    });
    it("does not turn missing live primary data into an empty successful result", async () => {
        const value = store();
        await value.initialize();
        await value.append(logs(["1"]));
        const original = wire.call.getMockImplementation()!;
        wire.call.mockImplementation(async (name: string, args: Record<string, any>) =>
            args.projection === "full" ? { structuredContent: { items: [], snapshotSequence: sequence }, content: [] } : original(name, args)
        );
        await expect(value.query("logs", QUERY)).rejects.toThrow("Primary record unavailable");
    });
    it("rejects malformed typed filters and distinguishes remote durability from gateway-local disk", async () => {
        const value = store(undefined, { persistence: { url: "https://persistence.example.test/persistence/mcp" } });
        await value.initialize();
        expect(value.status()).toMatchObject({ durability: "server", metadata: { durability: "file-sync" } });
        for (const invalid of [{ traceId: "bad" }, { spanId: "bad" }, { sourceId: "*" }, { scopeName: 42 }, { serviceName: "" }])
            await expect(value.query("logs", { ...QUERY, ...invalid } as any)).rejects.toThrow();
    });
});
