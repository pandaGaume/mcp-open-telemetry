import { describe, expect, it, vi } from "vitest";
import {
    McpTelemetryRecordCache,
    telemetryRecordCacheHash,
    type ITelemetryRecordCacheClient,
    type ITelemetryRecordCacheIdentity,
    type ITelemetryRecordCacheWrite,
} from "../../src/storage/telemetry.record.cache.js";
import type { ITelemetryRecord } from "../../src/contract/index.js";

type Reply = Awaited<ReturnType<ITelemetryRecordCacheClient["callTool"]>>;
const capabilities = {
    interface: "cache.v1",
    store: "memory",
    shared: false,
    durability: "memory",
    defaultTtlMs: 100,
    evicts: true,
    limits: { maxIdsPerCall: 2, maxValueBytes: 16_384, maxTtlMs: 5_000, maxScanItems: 2 },
};
function record(id = "record-a", tenantId = "tenant / été"): ITelemetryRecord {
    return {
        id,
        tenantId,
        sourceId: "source-a",
        signal: "logs",
        receivedAt: "2026-12-12T12:00:00Z",
        timeUnixNano: "1797076800000000001",
        timeOrigin: "source",
        serviceId: "service-a",
        resource: { attributes: [] },
        resourceSchemaUrl: "",
        scope: { name: "test" },
        scopeSchemaUrl: "",
        payload: { timeUnixNano: "1797076800000000001", eventName: "synthetic.cache.test" },
    };
}
function entry(value = record()): ITelemetryRecordCacheWrite {
    return { backendId: "backend / sqlite", tenantId: value.tenantId, id: value.id, hash: telemetryRecordCacheHash(value), record: value };
}
class FakeClient implements ITelemetryRecordCacheClient {
    readonly values = new Map<string, unknown>();
    readonly calls: { name: string; args: Record<string, unknown> }[] = [];
    readonly connect = vi.fn(async () => {});
    readonly disconnect = vi.fn(() => {});
    overrideCall: ((name: string, args: Record<string, unknown>, signal?: AbortSignal) => Promise<Reply> | undefined) | undefined;
    async callTool(name: string, args: Record<string, unknown>, options?: { signal?: AbortSignal }): Promise<Reply> {
        this.calls.push({ name, args: structuredClone(args) });
        const custom = this.overrideCall?.(name, args, options?.signal);
        if (custom) return custom;
        if (name === "cache.capabilities") return { structuredContent: capabilities };
        if (name === "cache.get")
            return {
                structuredContent: {
                    items: (args.ids as string[]).map((id) => (this.values.has(id) ? { id, hit: true, value: structuredClone(this.values.get(id)) } : { id, hit: false })),
                },
            };
        if (name === "cache.set") {
            const entries = args.entries as { id: string; value: unknown; ttlMs: number }[];
            for (const item of entries) this.values.set(item.id, structuredClone(item.value));
            return { structuredContent: { stored: entries.length, rejected: [] } };
        }
        throw new Error("Unexpected cache protocol method");
    }
}
const options = { url: "http://127.0.0.1:12345/cache/mcp", token: "synthetic-only", timeoutMs: 100, ttlMs: 10_000, maxBatch: 10 };
function deferred<T>() {
    let resolve!: (value: T) => void;
    const promise = new Promise<T>((done) => {
        resolve = done;
    });
    return { promise, resolve };
}

describe("optional immutable telemetry record cache", () => {
    it("creates no client in its constructor, discovers limits and uses the existing batched cache wire contract", async () => {
        const client = new FakeClient();
        const factory = vi.fn(() => client);
        const cache = new McpTelemetryRecordCache(options, factory);
        expect(factory).not.toHaveBeenCalled();
        const entries = [entry(record("un / a")), entry(record("deux")), entry(record("trois"))];
        await cache.setMany(entries);
        expect(factory).toHaveBeenCalledOnce();
        expect(client.connect).toHaveBeenCalledOnce();
        expect(client.calls.filter((call) => call.name === "cache.set").map((call) => (call.args.entries as unknown[]).length)).toEqual([2, 1]);
        for (const call of client.calls.filter((item) => item.name === "cache.set")) {
            for (const value of call.args.entries as { id: string; ttlMs: number }[]) {
                expect(value.id).toMatch(/^uns:\/\/opentelemetry\/records\/t[0-9a-f]{64}\/r[0-9a-f]{64}$/);
                expect(value.id).not.toContain("été");
                expect(value.ttlMs).toBe(5_000);
            }
        }
        const loaded = await cache.getMany(entries);
        expect(loaded).toEqual(entries.map((item) => item.record));
        loaded[0]!.payload.eventName = "caller mutation";
        expect((await cache.getMany([entries[0]!]))[0]!.payload.eventName).toBe("synthetic.cache.test");
        expect(cache.status()).toMatchObject({ hits: 4, misses: 0, errors: 0, written: 3, activeCalls: 0, pendingNotifications: 0 });
        await cache.close();
        await cache.close();
        expect(client.disconnect).toHaveBeenCalledOnce();
    });

    it("clamps a long primary retention to the cache TTL without rejecting the record", async () => {
        const client = new FakeClient();
        client.overrideCall = (name) =>
            name === "cache.capabilities" ? Promise.resolve({ structuredContent: { ...capabilities, limits: { ...capabilities.limits, maxTtlMs: 60000 } } }) : undefined;
        const cache = new McpTelemetryRecordCache({ ...options, ttlMs: 30000 }, () => client);
        await cache.setMany([{ ...entry(), ttlMs: 90 * 86400000 }]);
        const calls = client.calls.filter((call) => call.name === "cache.set");
        expect(calls).toHaveLength(1);
        expect((calls[0]!.args.entries as { ttlMs: number }[])[0]!.ttlMs).toBe(30000);
        expect(cache.status()).toMatchObject({ written: 1, writeRejected: 0, invalidValues: 0, errors: 0 });
        expect((await cache.getMany([entry()]))[0]).toEqual(record());
        await cache.close();
    });

    it("canonicalizes object keys but preserves arrays and exact nanosecond strings", () => {
        const value = record();
        const reordered = Object.fromEntries(Object.entries(value).reverse()) as unknown as ITelemetryRecord;
        expect(telemetryRecordCacheHash(reordered)).toBe(telemetryRecordCacheHash(value));
        expect(telemetryRecordCacheHash({ ...value, timeUnixNano: "1797076800000000002" })).not.toBe(telemetryRecordCacheHash(value));
        const first = { ...value, payload: { attributes: [{ key: "a" }, { key: "b" }] } };
        const second = { ...value, payload: { attributes: [{ key: "b" }, { key: "a" }] } };
        expect(telemetryRecordCacheHash(first)).not.toBe(telemetryRecordCacheHash(second));
    });

    it.each(["tenant", "id", "hash", "backend", "expired"])("refuses a poisoned or expired %s cache value", async (kind) => {
        const client = new FakeClient();
        const cache = new McpTelemetryRecordCache(options, () => client);
        const expected = entry();
        await cache.setMany([expected]);
        const key = [...client.values.keys()][0]!;
        const value = client.values.get(key) as Record<string, unknown>;
        if (kind === "tenant") value.record = { ...expected.record, tenantId: "another-tenant" };
        if (kind === "id") value.record = { ...expected.record, id: "another-record" };
        if (kind === "hash") value.record = { ...expected.record, payload: { eventName: "tampered" } };
        if (kind === "backend") value.backendId = "another-backend";
        if (kind === "expired") value.expiresAt = Date.now() - 1;
        expect(await cache.getMany([expected])).toEqual([undefined]);
        expect(cache.status()).toMatchObject({ hits: 0, misses: 1, invalidValues: 1 });
        await cache.close();
    });

    it("returns independent results for duplicate expected identities without sending duplicate cache ids", async () => {
        const client = new FakeClient();
        const cache = new McpTelemetryRecordCache(options, () => client);
        const expected = entry();
        await cache.setMany([expected]);
        const result = await cache.getMany([expected, expected]);
        expect(client.calls.filter((call) => call.name === "cache.get").at(-1)?.args.ids).toHaveLength(1);
        expect(result).toHaveLength(2);
        expect(result[0]).not.toBe(result[1]);
        await cache.close();
    });

    it("turns malformed capabilities and MCP errors into observable misses without throwing", async () => {
        const client = new FakeClient();
        client.overrideCall = async (name) => (name === "cache.capabilities" ? { structuredContent: { ...capabilities, limits: { maxIdsPerCall: 0 } } } : { isError: true });
        const cache = new McpTelemetryRecordCache(options, () => client);
        expect(await cache.getMany([entry()])).toEqual([undefined]);
        expect(cache.status()).toMatchObject({ initialized: false, misses: 1, errors: 1 });
        expect(client.calls.some((item) => item.name === "cache.get")).toBe(false);
        await cache.close();
    });

    it("normalizes the cache's text result shape and rejects foreign ids in ordered get responses", async () => {
        const client = new FakeClient();
        client.overrideCall = async (name) => {
            if (name === "cache.capabilities") return { content: [{ type: "text", text: JSON.stringify(capabilities) }] };
            return { structuredContent: { items: [{ id: "uns://foreign/record", hit: false }] } };
        };
        const cache = new McpTelemetryRecordCache(options, () => client);
        expect(await cache.getMany([entry()])).toEqual([undefined]);
        expect(cache.status()).toMatchObject({ misses: 1, invalidValues: 1 });
        await cache.close();
    });

    it("accounts per-entry write rejections and never makes a write acknowledgement durable", async () => {
        const client = new FakeClient();
        client.overrideCall = (name) =>
            name === "cache.set"
                ? Promise.resolve({ structuredContent: { stored: 1, rejected: [{ index: 1, error: { code: "policy_denied", message: "Synthetic refusal" } }] } })
                : undefined;
        const cache = new McpTelemetryRecordCache(options, () => client);
        await cache.setMany([entry(record("one")), entry(record("two"))]);
        expect(cache.status()).toMatchObject({ written: 1, writeRejected: 1, errors: 1 });
        await cache.close();
    });

    it("retains a real concurrency reservation after a noncooperative call times out", async () => {
        const client = new FakeClient();
        const pending = deferred<Reply>();
        client.overrideCall = (name) => (name === "cache.get" ? pending.promise : undefined);
        const cache = new McpTelemetryRecordCache({ ...options, timeoutMs: 20, maxConcurrent: 1 }, () => client);
        await cache.initialize();
        expect(await cache.getMany([entry()])).toEqual([undefined]);
        expect(cache.status()).toMatchObject({ activeCalls: 1, timeouts: 1 });
        expect(await cache.getMany([entry()])).toEqual([undefined]);
        expect(client.calls.filter((item) => item.name === "cache.get")).toHaveLength(1);
        expect(cache.status().saturated).toBe(1);
        pending.resolve({ structuredContent: { items: [] } });
        await Promise.resolve();
        await Promise.resolve();
        await vi.waitFor(() => expect(cache.status().activeCalls).toBe(0), { timeout: 100, interval: 1 });
        await cache.close();
    });

    it("recognizes its timeout when the wall clock moves backwards without freeing noncooperative I/O", async () => {
        vi.useFakeTimers();
        const start = Date.UTC(2026, 11, 13, 12);
        vi.setSystemTime(start);
        const client = new FakeClient();
        const pending = deferred<Reply>();
        const started = deferred<void>();
        let ioSignal: AbortSignal | undefined;
        client.overrideCall = (name, _args, signal) => {
            if (name !== "cache.get") return undefined;
            ioSignal = signal;
            started.resolve();
            return pending.promise;
        };
        const cache = new McpTelemetryRecordCache({ ...options, timeoutMs: 20, maxConcurrent: 1 }, () => client);
        try {
            await cache.initialize();
            const loading = cache.getMany([entry()]);
            await started.promise;
            vi.setSystemTime(start - 1_000);
            await vi.advanceTimersByTimeAsync(20);
            expect(Date.now()).toBe(start - 980);
            expect(await loading).toEqual([undefined]);
            expect(ioSignal?.aborted).toBe(true);
            expect(cache.status()).toMatchObject({ activeCalls: 1, timeouts: 1 });
            expect(await cache.getMany([entry()])).toEqual([undefined]);
            expect(client.calls.filter((item) => item.name === "cache.get")).toHaveLength(1);
            expect(cache.status().saturated).toBe(1);
            pending.resolve({ structuredContent: { items: [] } });
            await vi.advanceTimersByTimeAsync(0);
            expect(cache.status().activeCalls).toBe(0);
        } finally {
            pending.resolve({ structuredContent: { items: [] } });
            await cache.close();
            vi.useRealTimers();
        }
    });

    it("keeps an externally aborted noncooperative operation reserved until its I/O settles", async () => {
        vi.useFakeTimers();
        vi.setSystemTime(Date.UTC(2026, 11, 13, 12));
        const client = new FakeClient();
        const pending = deferred<Reply>();
        const started = deferred<void>();
        let ioSignal: AbortSignal | undefined;
        client.overrideCall = (name, _args, signal) => {
            if (name !== "cache.get") return undefined;
            ioSignal = signal;
            started.resolve();
            return pending.promise;
        };
        const cache = new McpTelemetryRecordCache({ ...options, timeoutMs: 20, maxConcurrent: 1 }, () => client);
        try {
            await cache.initialize();
            const controller = new AbortController();
            const loading = cache.getMany([entry()], controller.signal);
            await started.promise;
            controller.abort();
            expect(await loading).toEqual([undefined]);
            expect(ioSignal?.aborted).toBe(true);
            expect(cache.status()).toMatchObject({ activeCalls: 1, timeouts: 0, errors: 1 });
            await vi.advanceTimersByTimeAsync(20);
            expect(cache.status().timeouts).toBe(0);
            expect(await cache.getMany([entry()])).toEqual([undefined]);
            expect(client.calls.filter((item) => item.name === "cache.get")).toHaveLength(1);
            expect(cache.status().saturated).toBe(1);
            pending.resolve({ structuredContent: { items: [] } });
            await vi.advanceTimersByTimeAsync(0);
            expect(cache.status().activeCalls).toBe(0);
        } finally {
            pending.resolve({ structuredContent: { items: [] } });
            await cache.close();
            vi.useRealTimers();
        }
    });

    it("does not multiply hanging connection attempts and closes a late connection", async () => {
        const client = new FakeClient();
        const pending = deferred<void>();
        client.connect.mockImplementation(() => pending.promise);
        const cache = new McpTelemetryRecordCache({ ...options, timeoutMs: 20, maxConcurrent: 1 }, () => client);
        await cache.initialize();
        await cache.initialize();
        expect(client.connect).toHaveBeenCalledOnce();
        expect(cache.status()).toMatchObject({ initialized: false, activeCalls: 1 });
        await cache.close();
        pending.resolve();
        await Promise.resolve();
        await Promise.resolve();
        expect(client.disconnect).toHaveBeenCalled();
        expect(cache.status().closed).toBe(true);
        expect(await cache.getMany([entry()])).toEqual([undefined]);
    });

    it("honors abort, limits oversized values, and never starts another request after close", async () => {
        const client = new FakeClient();
        const cache = new McpTelemetryRecordCache({ ...options, maxValueBytes: 20 }, () => client);
        await cache.setMany([entry()]);
        expect(client.calls.filter((call) => call.name === "cache.set")).toHaveLength(0);
        expect(cache.status().writeRejected).toBe(1);
        const controller = new AbortController();
        controller.abort();
        expect(await cache.getMany([entry()], controller.signal)).toEqual([undefined]);
        await cache.close();
        const count = client.calls.length;
        await cache.setMany([entry()]);
        expect(await cache.getMany([entry()])).toEqual([undefined]);
        expect(client.calls).toHaveLength(count);
    });

    it.each([
        { url: "http://remote.example/cache/mcp" },
        { url: "https://u:p@example.test/cache/mcp" },
        { url: "https://example.test/cache/mcp?token=hidden" },
        { maxConcurrent: 0 },
        { maxBatch: -1 },
        { ttlMs: 0 },
        { timeoutMs: Infinity },
        { token: "bad\r\nheader" },
    ])("rejects unsafe configuration without creating a client", (invalid) => {
        const factory = vi.fn(() => new FakeClient());
        expect(() => new McpTelemetryRecordCache({ ...options, ...invalid }, factory)).toThrow();
        expect(factory).not.toHaveBeenCalled();
    });

    it("does not send invalid identity/hash data to the cache", async () => {
        const client = new FakeClient();
        const cache = new McpTelemetryRecordCache(options, () => client);
        await cache.initialize();
        const bad = { ...entry(), hash: "not-a-hash" };
        expect(await cache.getMany([bad as ITelemetryRecordCacheIdentity])).toEqual([undefined]);
        await cache.setMany([bad]);
        expect(client.calls.filter((call) => call.name !== "cache.capabilities")).toHaveLength(0);
        await cache.close();
    });
});
