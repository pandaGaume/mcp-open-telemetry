import { request as httpRequest } from "node:http";
import { afterEach, describe, expect, it, vi } from "vitest";
import { MemoryStream, PBReader } from "@cyanmycelium/protobuf";
import { OtlpHttpReceiver, type IHttpReceiverOptions, type IIngestionHandler } from "../../src/receiver/http.receiver.js";
import { encodeExportRequest } from "../../src/protocol/index.js";
import { IngestionPipeline } from "../../src/ingestion/ingestion.pipeline.js";
import { MemoryTelemetryStore } from "../../src/storage/memory.telemetry.store.js";
import type { ITelemetryEnvelope, ITelemetryWriteResult } from "../../src/contract/index.js";

const cleanups: (() => void | Promise<void>)[] = [];
afterEach(async () => {
    for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
    vi.restoreAllMocks();
});
const payload = { resourceLogs: [{ scopeLogs: [{ logRecords: [{ timeUnixNano: "1796900000123456789", severityNumber: 9 }] }] }] };
const bytes = Buffer.from(encodeExportRequest("logs", payload));
const sources = [
    { sourceId: "source-a", tenantId: "tenant-a", token: "token-a" },
    { sourceId: "source-b", tenantId: "tenant-b", token: "token-b" },
];

function deferred<T>() {
    let resolve!: (value: T) => void, reject!: (reason: unknown) => void;
    const promise = new Promise<T>((accept, refuse) => {
        resolve = accept;
        reject = refuse;
    });
    return { promise, resolve, reject };
}

async function receiverWith(pipeline: IIngestionHandler, options: IHttpReceiverOptions = {}) {
    const receiver = new OtlpHttpReceiver(pipeline, { port: 0, sources, ...options });
    await receiver.start();
    cleanups.push(() => receiver.stop());
    const send = (authorization: string | null = "Bearer token-a", body = bytes, extraHeaders: Record<string, string> = {}, signal = AbortSignal.timeout(3_000)) =>
        fetch(`${receiver.address}/v1/logs`, {
            method: "POST",
            headers: { "content-type": "application/x-protobuf", ...(authorization === null ? {} : { authorization }), ...extraHeaders },
            body,
            signal,
        });
    return { receiver, send };
}

async function statusOf(response: Response): Promise<{ code: number; message: string }> {
    const reader = new PBReader(new MemoryStream(new Uint8Array(await response.arrayBuffer())));
    let code = 0,
        message = "";
    while (reader.readTag()) {
        if (reader.fieldNumber === 1) code = reader.readInt32() ?? 0;
        else if (reader.fieldNumber === 2) message = reader.readString() ?? "";
        else reader.skip();
    }
    return { code, message };
}

describe("HTTP ingestion security", () => {
    it("fails closed without explicit source credentials or local development configuration", () => {
        expect(() => new OtlpHttpReceiver({ ingest: async () => ({ accepted: 0, rejected: 0 }) })).toThrow(/sources|development/);
        expect(() => new OtlpHttpReceiver({ ingest: async () => ({ accepted: 0, rejected: 0 }) }, { development: true, host: "0.0.0.0" })).toThrow(/loopback/);
        expect(() => new OtlpHttpReceiver({ ingest: async () => ({ accepted: 0, rejected: 0 }) }, { sources: [sources[0]!, { ...sources[1]!, token: "token-a" }] })).toThrow(
            /duplicate/
        );
    });

    it.each([undefined, "Bearer invalid", "Basic token-a"])("refuses missing or invalid credentials: %s", async (authorization) => {
        const ingest = vi.fn<IIngestionHandler["ingest"]>();
        const { receiver, send } = await receiverWith({ ingest });
        const response = await send(authorization ?? null);
        expect(response.status).toBe(401);
        expect(response.headers.get("www-authenticate")).toBe("Bearer");
        const status = await statusOf(response);
        expect(status.code).toBe(16);
        expect(status.message).not.toContain("token-a");
        expect(ingest).not.toHaveBeenCalled();
        expect(receiver.statistics().authenticationFailures).toBe(1);
    });

    it("permits unauthenticated loopback ingestion only in explicit development mode", async () => {
        const ingest = vi.fn<IIngestionHandler["ingest"]>().mockResolvedValue({ accepted: 1, rejected: 0 });
        const { send } = await receiverWith({ ingest }, { sources: [], development: true });
        const development = await send(null);
        expect(development.status).toBe(200);
        await development.arrayBuffer();
        expect(ingest.mock.calls[0]?.[0]).toMatchObject({ sourceId: "local-development", tenantId: "default" });
        const invalid = await send("Bearer invalid");
        expect(invalid.status).toBe(401);
        await invalid.arrayBuffer();
        expect(ingest).toHaveBeenCalledOnce();
    });

    it("uses configured source and tenant identities, preserves nanoseconds and redacts before storage", async () => {
        const store = new MemoryTelemetryStore();
        cleanups.push(() => store.close());
        const { receiver, send } = await receiverWith(new IngestionPipeline(store));
        const forged = {
            resourceLogs: [
                {
                    resource: {
                        attributes: [
                            { key: "service.name", value: { stringValue: "native-agent" } },
                            { key: "tenant.id", value: { stringValue: "tenant-b" } },
                            { key: "source.id", value: { stringValue: "source-b" } },
                        ],
                    },
                    scopeLogs: [
                        {
                            scope: { name: "native-exporter" },
                            logRecords: [
                                {
                                    timeUnixNano: "1796900000123456789",
                                    body: { stringValue: "private conversation body" },
                                    attributes: [
                                        { key: "gen_ai.prompt", value: { stringValue: "private prompt" } },
                                        { key: "tool.arguments", value: { stringValue: "private arguments" } },
                                        { key: "session.id", value: { stringValue: "session-1" } },
                                    ],
                                },
                            ],
                        },
                    ],
                },
            ],
        };
        const response = await send("Bearer token-a", Buffer.from(encodeExportRequest("logs", forged)), { "x-tenant-id": "tenant-b", "x-source-id": "source-b" });
        expect(response.status).toBe(200);
        await response.arrayBuffer();
        const query = { tenantId: "tenant-a", from: "0", to: "18446744073709551615" };
        const page = await store.query("logs", query);
        expect(page.items).toHaveLength(1);
        expect(page.items[0]).toMatchObject({ tenantId: "tenant-a", sourceId: "source-a", timeUnixNano: "1796900000123456789" });
        expect(page.items[0]?.payload.body).toBeUndefined();
        const stored = JSON.stringify(page);
        expect(stored).not.toContain("private prompt");
        expect(stored).not.toContain("private arguments");
        expect(stored).not.toContain("private conversation");
        expect(stored).toContain("session-1");
        expect((await store.query("logs", { ...query, tenantId: "tenant-b" })).items).toEqual([]);
        expect(JSON.stringify(receiver.statistics())).not.toContain("private");
    });

    it("enforces source-specific rate limits with standard retryable responses", async () => {
        vi.spyOn(Date, "now").mockReturnValue(1_796_900_000_000);
        const { receiver, send } = await receiverWith({ ingest: async () => ({ accepted: 1, rejected: 0 }) }, { maxRequestsPerSourcePerMinute: 1 });
        const first = await send();
        expect(first.status).toBe(200);
        await first.arrayBuffer();
        const limited = await send();
        expect(limited.status).toBe(429);
        expect(limited.headers.get("retry-after")).toBe("1");
        expect((await statusOf(limited)).code).toBe(8);
        const independent = await send("Bearer token-b");
        expect(independent.status).toBe(200);
        await independent.arrayBuffer();
        expect(receiver.statistics().accepted.logs).toBe(2);
    });

    it("rejects overload while the admitted request is pending and recovers when it completes", async () => {
        const gate = deferred<ITelemetryWriteResult>();
        const ingest = vi.fn<IIngestionHandler["ingest"]>().mockImplementation(() => gate.promise);
        const { receiver, send } = await receiverWith({ ingest }, { maxConcurrentRequests: 1 });
        const first = send();
        try {
            await vi.waitFor(() => expect(ingest).toHaveBeenCalledOnce());
            const overloaded = await send("Bearer token-b");
            expect(overloaded.status).toBe(503);
            expect(overloaded.headers.get("retry-after")).toBe("1");
            expect((await statusOf(overloaded)).code).toBe(14);
            expect(ingest).toHaveBeenCalledOnce();
        } finally {
            gate.resolve({ accepted: 1, rejected: 0 });
        }
        const completed = await first;
        expect(completed.status).toBe(200);
        await completed.arrayBuffer();
        await vi.waitFor(() => expect(receiver.statistics().activeRequests).toBe(0));
        const recovered = await send();
        expect(recovered.status).toBe(200);
        await recovered.arrayBuffer();
    });

    it("times out an unfinished request body before decoding or ingestion", async () => {
        const ingest = vi.fn<IIngestionHandler["ingest"]>();
        const { receiver } = await receiverWith({ ingest }, { requestTimeoutMs: 30 });
        const response = await new Promise<{ status: number; body: Buffer }>((resolve, reject) => {
            const req = httpRequest(
                `${receiver.address}/v1/logs`,
                { method: "POST", headers: { authorization: "Bearer token-a", "content-type": "application/x-protobuf", "content-length": "100" } },
                (res) => {
                    const chunks: Buffer[] = [];
                    res.on("data", (chunk: Buffer) => chunks.push(chunk));
                    res.on("end", () => {
                        resolve({ status: res.statusCode!, body: Buffer.concat(chunks) });
                        req.destroy();
                    });
                }
            );
            req.on("error", reject);
            req.write(Buffer.from([0x0a, 0x10]));
            cleanups.push(() => {
                req.destroy();
            });
        });
        expect([408, 504]).toContain(response.status);
        expect(ingest).not.toHaveBeenCalled();
        expect(receiver.statistics().timeouts).toBe(1);
        expect(receiver.statistics().activeRequests).toBe(0);
    });

    it("propagates a pipeline deadline and responds 504 instead of acknowledging a late write", async () => {
        let capturedSignal: AbortSignal | undefined;
        const gate = deferred<ITelemetryWriteResult>();
        const ingest = vi.fn((_batch: ITelemetryEnvelope, context?: { signal?: AbortSignal }) => {
            capturedSignal = context?.signal;
            capturedSignal?.addEventListener("abort", () => gate.reject(new Error("cooperative deadline cancellation")), { once: true });
            return gate.promise;
        });
        const { receiver, send } = await receiverWith({ ingest }, { requestTimeoutMs: 30 });
        try {
            const response = await send();
            expect(response.status).toBe(504);
            expect(response.headers.get("retry-after")).toBe("1");
            expect((await statusOf(response)).code).toBe(4);
            expect(capturedSignal?.aborted).toBe(true);
            await vi.waitFor(() => expect(receiver.statistics().activeRequests).toBe(0));
            expect(receiver.statistics().accepted.logs).toBe(0);
        } finally {
            gate.resolve({ accepted: 1, rejected: 0 });
        }
    });

    it("keeps noncooperative work admitted after timeout to prevent unlimited background writes", async () => {
        const gate = deferred<ITelemetryWriteResult>();
        const ingest = vi.fn<IIngestionHandler["ingest"]>().mockImplementation(() => gate.promise);
        const { receiver, send } = await receiverWith({ ingest }, { requestTimeoutMs: 30, maxConcurrentRequests: 1 });
        try {
            const timedOut = await send();
            expect(timedOut.status).toBe(504);
            await timedOut.arrayBuffer();
            expect(receiver.statistics().activeRequests).toBe(1);
            const repeated = await send("Bearer token-b");
            expect(repeated.status).toBe(503);
            await repeated.arrayBuffer();
            expect(ingest).toHaveBeenCalledOnce();
            expect(receiver.statistics().accepted.logs).toBe(0);
        } finally {
            gate.resolve({ accepted: 1, rejected: 0 });
        }
        await vi.waitFor(() => expect(receiver.statistics().activeRequests).toBe(0));
        expect(receiver.statistics().accepted.logs).toBe(0);
    });

    it("propagates a client disconnect to a cooperative pending pipeline", async () => {
        let capturedSignal: AbortSignal | undefined;
        const gate = deferred<ITelemetryWriteResult>();
        const ingest = vi.fn((_batch: ITelemetryEnvelope, context?: { signal?: AbortSignal }) => {
            capturedSignal = context?.signal;
            capturedSignal?.addEventListener("abort", () => gate.reject(new Error("client disconnected")), { once: true });
            return gate.promise;
        });
        const { receiver, send } = await receiverWith({ ingest });
        const abort = new AbortController();
        const pending = send("Bearer token-a", bytes, {}, abort.signal);
        try {
            await vi.waitFor(() => expect(ingest).toHaveBeenCalledOnce());
            abort.abort();
            await expect(pending).rejects.toThrow();
            await vi.waitFor(() => expect(capturedSignal?.aborted).toBe(true));
            await vi.waitFor(() => expect(receiver.statistics().activeRequests).toBe(0));
            expect(receiver.statistics().accepted.logs).toBe(0);
        } finally {
            abort.abort();
            gate.resolve({ accepted: 1, rejected: 0 });
        }
    });
});
