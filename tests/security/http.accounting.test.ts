import { afterEach, describe, expect, it, vi } from "vitest";
import { OtlpHttpReceiver } from "../../src/receiver/index.js";
import type { IIngestionHandler } from "../../src/receiver/index.js";
import { MemoryTelemetryStore } from "../../src/storage/index.js";
import { IngestionPipeline } from "../../src/ingestion/index.js";
import { encodeExportRequest } from "../../src/protocol/index.js";
import { logs } from "../storage/fixtures.js";

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
    for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

async function receiverWith(handler: IIngestionHandler, requestTimeoutMs = 1_000) {
    const receiver = new OtlpHttpReceiver(handler, { development: true, port: 0, requestTimeoutMs, maxConcurrentRequests: 1 });
    await receiver.start();
    cleanups.push(() => receiver.stop());
    const send = async () => {
        const bytes = encodeExportRequest("logs", logs(["1"]).payload);
        const response = await fetch(`${receiver.address}/v1/logs`, {
            method: "POST",
            headers: { "content-type": "application/x-protobuf" },
            body: new Uint8Array(bytes).buffer,
            signal: AbortSignal.timeout(3_000),
        });
        await response.arrayBuffer();
        return response;
    };
    return { receiver, send };
}

describe("HTTP write outcome accounting", () => {
    it("keeps a write indeterminate when a noncooperative pipeline commits after a 504", async () => {
        const store = new MemoryTelemetryStore();
        cleanups.push(() => store.close());
        let release!: () => void;
        const gate = new Promise<void>((resolve) => {
            release = resolve;
        });
        const { receiver, send } = await receiverWith(
            {
                async ingest(batch) {
                    await gate;
                    return store.append(batch);
                },
            },
            30
        );
        try {
            expect((await send()).status).toBe(504);
            expect(receiver.statistics()).toMatchObject({ activeRequests: 1, accepted: { logs: 0 }, rejected: { logs: 0 }, indeterminate: { logs: 1 } });
            expect(store.status().records).toBe(0);
            release();
            await vi.waitFor(() => expect(store.status().records).toBe(1));
            await vi.waitFor(() => expect(receiver.statistics().activeRequests).toBe(0));
            expect(store.status()).toMatchObject({ accepted: 1 });
            expect(receiver.statistics()).toMatchObject({ accepted: { logs: 0 }, rejected: { logs: 0 }, indeterminate: { logs: 1 } });
        } finally {
            release();
        }
    });

    it.each(["throw-after-commit", "invalid-acknowledgement"] as const)("reports unknown outcome for %s rather than a confirmed rejection", async (failure) => {
        const store = new MemoryTelemetryStore();
        cleanups.push(() => store.close());
        const { receiver, send } = await receiverWith({
            async ingest(batch) {
                await store.append(batch);
                if (failure === "throw-after-commit") throw new Error("private backend failure detail");
                return { accepted: 999, rejected: 0 };
            },
        });
        expect((await send()).status).toBe(503);
        expect(store.status().records).toBe(1);
        expect(receiver.statistics()).toMatchObject({ storageFailures: 1, accepted: { logs: 0 }, rejected: { logs: 0 }, indeterminate: { logs: 1 } });
    });

    it("counts an explicit full-capacity refusal as known rejection with a retryable response", async () => {
        const store = new MemoryTelemetryStore({ maxRecords: 1 });
        cleanups.push(() => store.close());
        await store.append(logs(["1"], { tenantId: "default", sourceId: "local-development" }));
        const { receiver, send } = await receiverWith(new IngestionPipeline(store));
        const response = await send();
        expect(response.status).toBe(503);
        expect(response.headers.get("retry-after")).toBe("1");
        expect(store.status().records).toBe(1);
        expect(receiver.statistics()).toMatchObject({ accepted: { logs: 0 }, rejected: { logs: 1 }, indeterminate: { logs: 0 } });
    });
});
