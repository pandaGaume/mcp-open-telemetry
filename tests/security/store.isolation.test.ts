import { describe, expect, it } from "vitest";
import { MemoryTelemetryStore } from "../../src/storage/index.js";
import { IngestionPipeline } from "../../src/ingestion/index.js";
import { validateTelemetryIdentity } from "../../src/contract/index.js";
import type { ITelemetryProcessor } from "../../src/ingestion/index.js";
import { envelope, logs, QUERY } from "../storage/fixtures.js";

describe("store isolation and privacy", () => {
    it.each(["", ".", "..", " padded", "padded ", "control\u0085", "\ud800", "x".repeat(257)])("rejects an identity that MCP cannot address: %j", async (tenantId) => {
        const store = new MemoryTelemetryStore();
        expect(() => validateTelemetryIdentity(tenantId, "tenantId")).toThrow();
        await expect(store.append(logs(["1"], { tenantId }))).rejects.toMatchObject({ code: "invalid_query" });
        await expect(store.listServices({ tenantId })).rejects.toMatchObject({ code: "invalid_query" });
        expect(store.status().records).toBe(0);
    });

    it("scopes queries, discovery, trace lookup and counters to the required tenant", async () => {
        const store = new MemoryTelemetryStore();
        const traceId = "1".repeat(32);
        const spanId = "2".repeat(16);
        await store.append(envelope("traces", [{ traceId, spanId, startTimeUnixNano: "1", endTimeUnixNano: "2" }], { tenantId: "private" }));
        expect((await store.query("traces", QUERY)).items).toEqual([]);
        expect((await store.listSources({ tenantId: "tenant-a" })).items).toEqual([]);
        expect((await store.listServices({ tenantId: "tenant-a" })).items).toEqual([]);
        expect((await store.getTrace("tenant-a", traceId)).spans).toEqual([]);
        expect(await store.getSpan("tenant-a", traceId, spanId)).toBeUndefined();
        expect(store.status("tenant-a")).toMatchObject({ records: 0, accepted: 0 });
        await expect(store.query("logs", { ...QUERY, tenantId: "" })).rejects.toMatchObject({ code: "invalid_query" });
    });

    it("binds signed cursors to tenant, signal, query and store instance", async () => {
        const store = new MemoryTelemetryStore();
        await store.append(logs(["1", "2"]));
        const first = await store.query("logs", { ...QUERY, limit: 1 });
        for (const query of [
            { ...QUERY, tenantId: "another" },
            { ...QUERY, sourceId: "other" },
        ])
            await expect(store.query("logs", { ...query, limit: 1, cursor: first.nextCursor! })).rejects.toMatchObject({ code: "invalid_cursor" });
        await expect(store.query("traces", { ...QUERY, limit: 1, cursor: first.nextCursor! })).rejects.toMatchObject({ code: "invalid_cursor" });
        await expect(new MemoryTelemetryStore().query("logs", { ...QUERY, limit: 1, cursor: first.nextCursor! })).rejects.toMatchObject({ code: "invalid_cursor" });
        await expect(store.query("logs", { ...QUERY, limit: 1, cursor: first.nextCursor!.slice(0, -1) + "!" })).rejects.toMatchObject({ code: "invalid_cursor" });
    });

    it("clones input/output and does not let a caller mutate stored identity or payload", async () => {
        const store = new MemoryTelemetryStore();
        const batch = logs(["1"]);
        await store.append(batch);
        batch.payload.resourceLogs = [];
        const result = await store.query("logs", QUERY);
        result.items[0]!.tenantId = "changed";
        result.items[0]!.payload.eventName = "changed";
        expect((await store.query("logs", QUERY)).items[0]).toMatchObject({ tenantId: "tenant-a", payload: { eventName: "synthetic.event" } });
    });

    it("redacts bodies and content attributes before append while preserving identifiers and event names", async () => {
        const store = new MemoryTelemetryStore();
        const pipeline = new IngestionPipeline(store);
        const batch = envelope("logs", [
            {
                timeUnixNano: "1",
                eventName: "synthetic.event",
                body: { stringValue: "private conversation" },
                attributes: [
                    { key: "user_prompt", value: { stringValue: "private prompt" } },
                    { key: "gen_ai.tool.call.arguments", value: { stringValue: "private tool arguments" } },
                    { key: "tool_output", value: { stringValue: "private tool output" } },
                    { key: "gen_ai.conversation.id", value: { stringValue: "conversation-1" } },
                    { key: "gen_ai.usage.input_tokens", value: { intValue: "10" } },
                ],
            },
        ]);
        expect(await pipeline.ingest(batch)).toEqual({ accepted: 1, rejected: 0 });
        const payload = (await store.query("logs", QUERY)).items[0]!.payload;
        expect(payload.body).toBeUndefined();
        expect(payload.eventName).toBe("synthetic.event");
        expect(payload.attributes).toEqual([
            { key: "gen_ai.conversation.id", value: { stringValue: "conversation-1" } },
            { key: "gen_ai.usage.input_tokens", value: { intValue: "10" } },
        ]);
        expect(JSON.stringify(payload)).not.toContain("private");
    });

    it("supports explicit body/content opt-in and attribute allow/deny lists", async () => {
        const store = new MemoryTelemetryStore();
        const pipeline = new IngestionPipeline(store, {
            storeLogBodies: true,
            storeSensitiveContent: true,
            allowedAttributeKeys: ["user_prompt", "allowed", "denied"],
            deniedAttributeKeys: ["denied"],
        });
        await pipeline.ingest(
            envelope("logs", [
                {
                    timeUnixNano: "1",
                    body: { stringValue: "explicit content" },
                    attributes: [
                        { key: "user_prompt", value: { stringValue: "explicit prompt" } },
                        { key: "allowed", value: { boolValue: true } },
                        { key: "denied", value: { stringValue: "no" } },
                        { key: "other", value: { stringValue: "no" } },
                    ],
                },
            ])
        );
        const payload = (await store.query("logs", QUERY)).items[0]!.payload;
        expect(payload.body).toEqual({ stringValue: "explicit content" });
        expect(payload.attributes).toEqual([
            { key: "user_prompt", value: { stringValue: "explicit prompt" } },
            { key: "allowed", value: { boolValue: true } },
        ]);
    });

    it("rejects over-limit records permanently and accepts valid records in the same batch", async () => {
        const store = new MemoryTelemetryStore();
        const pipeline = new IngestionPipeline(store, { maxAttributeLength: 4_096 });
        const result = await pipeline.ingest(
            envelope("logs", [
                { timeUnixNano: "1", attributes: [{ key: "unbounded", value: { stringValue: "x".repeat(4_097) } }] },
                { timeUnixNano: "2", eventName: "accepted" },
            ])
        );
        expect(result).toEqual({ accepted: 1, rejected: 1 });
        expect((await store.query("logs", QUERY)).items[0]!.payload.eventName).toBe("accepted");
        const full = new MemoryTelemetryStore({ maxRecords: 1 });
        await full.append(logs(["1"]));
        const combined = await new IngestionPipeline(full).ingest(
            envelope("logs", [{ timeUnixNano: "3", attributes: [{ key: "unbounded", value: { stringValue: "x".repeat(4_097) } }] }, { timeUnixNano: "4" }])
        );
        expect(combined).toEqual({ accepted: 0, rejected: 2 });
    });

    it("preserves trusted provenance across processors and honors cancellation before append", async () => {
        const store = new MemoryTelemetryStore();
        const processor: ITelemetryProcessor = {
            id: "bad-source",
            async process(batch) {
                return { batch: { ...batch, tenantId: "forged" }, rejected: 0 };
            },
        };
        await expect(new IngestionPipeline(store, { processors: [processor] }).ingest(logs(["1"]))).rejects.toThrow("trusted ingestion provenance");
        const controller = new AbortController();
        controller.abort();
        await expect(new IngestionPipeline(store).ingest(logs(["1"]), { signal: controller.signal })).rejects.toThrow();
        expect(store.status().records).toBe(0);
    });

    it("rejects attribute-count and nesting overload before storage", async () => {
        const store = new MemoryTelemetryStore();
        const countLimited = new IngestionPipeline(store, { maxAttributes: 3 });
        expect(
            await countLimited.ingest(
                envelope("logs", [{ timeUnixNano: "1", attributes: Array.from({ length: 4 }, (_, index) => ({ key: `key-${index}`, value: { stringValue: "value" } })) }])
            )
        ).toEqual({ accepted: 0, rejected: 1 });
        const depthLimited = new IngestionPipeline(store, { maxDepth: 3 });
        expect(
            await depthLimited.ingest(
                envelope("logs", [
                    { timeUnixNano: "2", attributes: [{ key: "nested", value: { arrayValue: { values: [{ arrayValue: { values: [{ stringValue: "nested" }] } }] } } }] },
                ])
            )
        ).toEqual({ accepted: 0, rejected: 1 });
        expect(store.status().records).toBe(0);
    });
});
