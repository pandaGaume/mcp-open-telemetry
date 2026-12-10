import { describe, expect, it } from "vitest";
import { MemoryTelemetryStore, instantNano } from "../../src/storage/index.js";
import type { ITelemetryQuery } from "../../src/contract/index.js";
import { envelope, logs, QUERY, RESOURCE } from "./fixtures.js";

describe("bounded memory telemetry store", () => {
    it("keeps distinct nanoseconds, source/resource/scope context and stable time ordering", async () => {
        const store = new MemoryTelemetryStore();
        expect(await store.append(logs(["1796904000000000002", "1796904000000000001"]))).toEqual({ accepted: 2, rejected: 0 });
        const result = await store.query("logs", QUERY);
        expect(result.items.map((item) => item.timeUnixNano)).toEqual(["1796904000000000001", "1796904000000000002"]);
        expect(result.items[0]).toMatchObject({
            tenantId: "tenant-a",
            sourceId: "source-a",
            resource: RESOURCE,
            resourceSchemaUrl: "https://opentelemetry.io/schemas/1.39.0",
            scope: { name: "synthetic-scope", version: "1.0" },
            scopeSchemaUrl: "https://example.test/scope",
        });
        expect(instantNano("2026-12-10T12:00:00.000000001Z")).toBe(1796904000000000001n);
        expect(instantNano("2026-12-10T13:00:00.000000001+01:00")).toBe(1796904000000000001n);
    });

    it("combines typed filters and enforces exclusive range end", async () => {
        const store = new MemoryTelemetryStore();
        await store.append(logs(["1796904000000000001", "1796904000000000002"]));
        const query = {
            ...QUERY,
            from: "1796904000000000001",
            to: "1796904000000000002",
            serviceName: "sample",
            serviceNamespace: "example",
            sourceId: "source-a",
            scopeName: "synthetic-scope",
            attributes: { kind: "test" },
            resourceAttributes: { "service.instance.id": "one" },
            eventName: "synthetic.event",
            severityMin: 9,
            severityMax: 9,
        };
        expect((await store.query("logs", query)).items).toHaveLength(1);
        expect((await store.query("logs", { ...query, serviceName: "other" })).items).toEqual([]);
        expect((await store.query("logs", { ...query, severityMin: 10, severityMax: 24 })).items).toEqual([]);
    });

    it("identifies observed/reception fallback without changing absent source timestamps", async () => {
        const store = new MemoryTelemetryStore();
        await store.append(envelope("logs", [{ timeUnixNano: "0", observedTimeUnixNano: "2" }, { eventName: "received-only" }]));
        const result = await store.query("logs", QUERY);
        expect(result.items[0]).toMatchObject({ timeUnixNano: "2", timeOrigin: "observed", payload: { timeUnixNano: "0" } });
        expect(result.items[1]).toMatchObject({ timeOrigin: "received", payload: { eventName: "received-only" } });
        expect(result.items[1]!.payload.timeUnixNano).toBeUndefined();
    });

    it("matches metric exemplars by the same trace/span pair and preserves their integer values", async () => {
        const store = new MemoryTelemetryStore();
        const traceId = "1".repeat(32);
        const spanId = "2".repeat(16);
        await store.append(
            envelope("metrics", [
                {
                    name: "synthetic.exemplars",
                    gauge: { dataPoints: [{ timeUnixNano: "1", asInt: "9007199254740993", exemplars: [{ traceId, spanId, timeUnixNano: "1", asInt: "9007199254740993" }] }] },
                },
            ])
        );
        expect((await store.query("metrics", { ...QUERY, traceId, spanId })).items).toHaveLength(1);
        expect((await store.query("metrics", { ...QUERY, traceId, spanId: "3".repeat(16) })).items).toHaveLength(0);
    });

    it("counts metric data points and preserves each official metric type", async () => {
        const store = new MemoryTelemetryStore();
        const kinds = ["gauge", "sum", "histogram", "exponentialHistogram", "summary"];
        const metrics = kinds.map((kind) => {
            const point =
                kind === "histogram"
                    ? { count: "1", sum: 1, bucketCounts: ["1", "0"], explicitBounds: [1] }
                    : kind === "exponentialHistogram"
                      ? { count: "1", sum: 1, scale: 0, zeroCount: "1" }
                      : kind === "summary"
                        ? { count: "1", sum: 1, quantileValues: [{ quantile: 0.5, value: 1 }] }
                        : { asInt: "9007199254740993" };
            return {
                name: `synthetic.${kind}`,
                unit: "1",
                [kind]: {
                    ...(kind === "sum"
                        ? { aggregationTemporality: 2, isMonotonic: true }
                        : kind === "histogram" || kind === "exponentialHistogram"
                          ? { aggregationTemporality: 2 }
                          : {}),
                    dataPoints: [
                        { timeUnixNano: "1796904000000000001", ...point },
                        { timeUnixNano: "1796904000000000002", ...point },
                    ],
                },
            };
        });
        expect(await store.append(envelope("metrics", metrics))).toEqual({ accepted: 10, rejected: 0 });
        const result = await store.query("metrics", { ...QUERY, metricName: "synthetic.sum" });
        expect(result.items).toHaveLength(2);
        expect(result.items[0]!.payload).toMatchObject({
            name: "synthetic.sum",
            unit: "1",
            sum: { aggregationTemporality: 2, isMonotonic: true, dataPoints: [{ asInt: "9007199254740993" }] },
        });
    });

    it("paginates a stable snapshot and supports newest first", async () => {
        const store = new MemoryTelemetryStore();
        await store.append(logs(["1", "3", "5"]));
        const first = await store.query("logs", { ...QUERY, limit: 1 });
        await store.append(logs(["2", "4"], { ingestionId: "later" }));
        const second = await store.query("logs", { ...QUERY, limit: 1, cursor: first.nextCursor! });
        expect(second.items[0]!.timeUnixNano).toBe("3");
        const third = await store.query("logs", { ...QUERY, limit: 1, cursor: second.nextCursor! });
        expect(third.items[0]!.timeUnixNano).toBe("5");
        expect(third.nextCursor).toBeUndefined();
        expect((await store.query("logs", { ...QUERY, limit: 2, order: "desc" })).items.map((item) => item.timeUnixNano)).toEqual(["5", "4"]);
    });

    it("reports partial and retryable full capacity rejection without overwriting accepted records", async () => {
        const store = new MemoryTelemetryStore({ maxRecords: 2 });
        expect(await store.append(logs(["1", "2", "3"]))).toEqual({ accepted: 2, rejected: 1 });
        expect(await store.append(logs(["4"]))).toEqual({ accepted: 0, rejected: 1, retryable: true });
        expect((await store.query("logs", QUERY)).items.map((item) => item.timeUnixNano)).toEqual(["1", "2"]);
        expect(store.status()).toMatchObject({ durability: "memory", records: 2, accepted: 2, rejected: 2, queryCapabilities: { aggregations: false } });
        expect(store.status().bytes).toBeLessThanOrEqual(store.status().limits.maxBytes);
    });

    it("bounds bytes and source/service cardinality", async () => {
        expect(await new MemoryTelemetryStore({ maxBytes: 16 }).append(logs(["1"]))).toEqual({ accepted: 0, rejected: 1 });
        const store = new MemoryTelemetryStore({ maxSources: 1, maxServices: 1 });
        await store.append(logs(["1"]));
        expect(await store.append(logs(["2"], { sourceId: "new-source" }))).toMatchObject({ accepted: 0, rejected: 1 });
        expect((await store.listSources({ tenantId: "tenant-a" })).items).toHaveLength(1);
    });

    it("expires by retention since admission and makes capacity available again", async () => {
        let now = 1_000;
        const store = new MemoryTelemetryStore({ maxRecords: 1, retentionMs: 100, now: () => now });
        await store.append(logs(["1"]));
        now = 1_100;
        expect(store.status()).toMatchObject({ records: 0, expired: 1 });
        expect(await store.append(logs(["2"], { sourceId: "new" }))).toEqual({ accepted: 1, rejected: 0 });
    });

    it("keeps tenant/source/namespace/instance service identities distinct", async () => {
        const store = new MemoryTelemetryStore();
        await store.append(logs(["1"]));
        await store.append(logs(["2"], { sourceId: "second" }));
        await store.append(logs(["3"], { tenantId: "tenant-b" }));
        const a = await store.listServices({ tenantId: "tenant-a" });
        const b = await store.listServices({ tenantId: "tenant-b" });
        expect(a.items).toHaveLength(2);
        expect(b.items).toHaveLength(1);
        expect(new Set([...a.items, ...b.items].map((item) => item.serviceId)).size).toBe(3);
        expect((await store.listServices({ tenantId: "tenant-a", serviceId: a.items[0]!.serviceId })).items).toHaveLength(1);
    });

    it("reconstructs out-of-order trace arrivals without inventing parents or completeness", async () => {
        const store = new MemoryTelemetryStore();
        const traceId = "1".repeat(32);
        const parentId = "2".repeat(16);
        const childId = "3".repeat(16);
        await store.append(envelope("traces", [{ traceId, spanId: childId, parentSpanId: parentId, name: "child", startTimeUnixNano: "2", endTimeUnixNano: "3" }]));
        expect(await store.getTrace("tenant-a", traceId)).toMatchObject({ completeness: "partial", missingParentSpanIds: [parentId] });
        await store.append(
            envelope(
                "traces",
                [{ traceId, spanId: parentId, name: "parent", startTimeUnixNano: "1", endTimeUnixNano: "4", links: [{ traceId: "4".repeat(32), spanId: "5".repeat(16) }] }],
                { ingestionId: "parent" }
            )
        );
        const result = await store.getTrace("tenant-a", traceId);
        expect(result.spans.map((record) => record.payload.name)).toEqual(["parent", "child"]);
        expect(result.completeness).toBe("unknown");
        expect(result.missingParentSpanIds).toEqual([]);
        expect((await store.getSpan("tenant-a", traceId, parentId))?.payload.links).toHaveLength(1);
        expect((await store.getTrace("tenant-a", traceId, 1)).truncated).toBe(true);
    });

    it("keeps concurrent admission within configured bounds", async () => {
        const store = new MemoryTelemetryStore({ maxRecords: 10 });
        const results = await Promise.all(Array.from({ length: 20 }, (_, index) => store.append(logs([String(index + 1)], { ingestionId: String(index) }))));
        expect(results.reduce((sum, item) => sum + item.accepted, 0)).toBe(10);
        expect(results.reduce((sum, item) => sum + item.rejected, 0)).toBe(10);
        expect(store.status().records).toBe(10);
    });

    it("does not claim duplicate suppression and keeps replay rows separately addressable", async () => {
        const store = new MemoryTelemetryStore();
        await store.append(logs(["1"]));
        await store.append(logs(["1"]));
        const first = await store.query("logs", { ...QUERY, limit: 1 });
        const second = await store.query("logs", { ...QUERY, limit: 1, cursor: first.nextCursor! });
        expect(second.items).toHaveLength(1);
        expect(second.items[0]!.id).not.toBe(first.items[0]!.id);
    });

    it("rejects unsafe limits, unsupported aggregations and malformed nanosecond ranges", async () => {
        const store = new MemoryTelemetryStore({ maxQueryResults: 2 });
        for (const limit of [0, -1, 3, 0.5]) await expect(store.query("logs", { ...QUERY, limit })).rejects.toMatchObject({ code: "invalid_query" });
        await expect(store.query("logs", { ...QUERY, aggregate: "p99" } as ITelemetryQuery)).rejects.toMatchObject({ code: "invalid_query" });
        await expect(store.query("logs", { ...QUERY, from: "2026-02-31T00:00:00Z" })).rejects.toMatchObject({ code: "invalid_query" });
        await expect(store.query("logs", { ...QUERY, from: "2", to: "1" })).rejects.toMatchObject({ code: "invalid_query" });
        await store.close();
        expect(store.status().records).toBe(0);
        await expect(store.append(logs(["1"]))).rejects.toMatchObject({ code: "store_closed" });
    });
});
