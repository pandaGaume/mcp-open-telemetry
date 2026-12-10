import { describe, expect, it } from "vitest";
import { IngestionPipeline } from "../../src/ingestion/index.js";
import { MemoryTelemetryStore } from "../../src/storage/index.js";
import { OtlpHttpReceiver } from "../../src/receiver/index.js";
import { encodeExportRequest } from "../../src/protocol/index.js";
import { PBReader, MemoryStream } from "@cyanmycelium/protobuf";
import { envelope } from "../storage/fixtures.js";

describe("mandatory OTLP trace identity semantics", () => {
    it("returns HTTP partial success for malformed span IDs while preserving valid spans and unknown enums", async () => {
        const store = new MemoryTelemetryStore();
        const receiver = new OtlpHttpReceiver(new IngestionPipeline(store), { development: true, port: 0 });
        const traceId = "1".repeat(32);
        const valid = { traceId, spanId: "2".repeat(16), startTimeUnixNano: "1", endTimeUnixNano: "2", kind: 12345 };
        const batch = envelope("traces", [
            valid,
            { ...valid, spanId: "3".repeat(16), parentSpanId: "" },
            { ...valid, traceId: "1".repeat(30) },
            { ...valid, traceId: "0".repeat(32) },
            { ...valid, spanId: "2".repeat(14) },
            { ...valid, spanId: "0".repeat(16) },
            { ...valid, parentSpanId: "0".repeat(16) },
            { ...valid, parentSpanId: "4".repeat(14) },
            { spanId: "5".repeat(16), startTimeUnixNano: "1" },
        ]);
        try {
            await receiver.start();
            const response = await fetch(`${receiver.address}/v1/traces`, {
                method: "POST",
                headers: { "content-type": "application/x-protobuf" },
                body: new Uint8Array(encodeExportRequest("traces", batch.payload)).buffer,
                signal: AbortSignal.timeout(3_000),
            });
            expect(response.status).toBe(200);
            const reader = new PBReader(new MemoryStream(new Uint8Array(await response.arrayBuffer())));
            expect(reader.readTag()).toBe(true);
            expect(reader.fieldNumber).toBe(1);
            const partial = reader.getSubMessageReader()!;
            expect(partial.readTag()).toBe(true);
            expect(partial.fieldNumber).toBe(1);
            expect(partial.readInt64BigInt()).toBe(7n);
            expect(receiver.statistics()).toMatchObject({ accepted: { traces: 2 }, rejected: { traces: 7 }, indeterminate: { traces: 0 } });
            const trace = await store.getTrace("default", traceId);
            expect(trace.spans).toHaveLength(2);
            expect(trace.spans.every((record) => record.payload.kind === 12345)).toBe(true);
            expect(store.status().records).toBe(2);
        } finally {
            await receiver.stop();
            await store.close();
        }
    });
});
