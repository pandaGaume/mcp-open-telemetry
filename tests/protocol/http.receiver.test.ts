import { request as httpRequest } from "node:http";
import { gzipSync } from "node:zlib";
import { afterEach, describe, expect, it, vi } from "vitest";
import { EPBError, MemoryStream, PBReader } from "@cyanmycelium/protobuf";
import { OtlpHttpReceiver, type IHttpReceiverOptions, type IIngestionHandler } from "../../src/receiver/http.receiver.js";
import { encodeExportRequest, type OtlpObject, type TelemetrySignal } from "../../src/protocol/index.js";

const cleanups: (() => void | Promise<void>)[] = [];
afterEach(async () => {
    for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
    vi.restoreAllMocks();
});
const stamp = "1796900000123456789";
const traceId = "0102030405060708090a0b0c0d0e0f10";
const spanId = "0102030405060708";
const fixture: Record<TelemetrySignal, OtlpObject> = {
    logs: { resourceLogs: [{ scopeLogs: [{ logRecords: [{ timeUnixNano: stamp, severityNumber: 9, eventName: "http-test", body: { stringValue: "event" } }] }] }] },
    metrics: {
        resourceMetrics: [
            {
                scopeMetrics: [
                    {
                        metrics: [
                            {
                                name: "test.counter",
                                unit: "1",
                                sum: { aggregationTemporality: 2, isMonotonic: true, dataPoints: [{ timeUnixNano: stamp, asInt: "9223372036854775807" }] },
                            },
                        ],
                    },
                ],
            },
        ],
    },
    traces: { resourceSpans: [{ scopeSpans: [{ spans: [{ traceId, spanId, name: "http-test", startTimeUnixNano: stamp, endTimeUnixNano: "1796900001123456789" }] }] }] },
};

/** Decode the standard error independently from the receiver's encoder. */
function statusOf(bytes: Uint8Array): { code: number; message: string } {
    const reader = new PBReader(new MemoryStream(bytes));
    let code = 0,
        message = "";
    while (reader.readTag()) {
        if (reader.fieldNumber === 1) code = reader.readInt32() ?? 0;
        else if (reader.fieldNumber === 2) message = reader.readString() ?? "";
        else reader.skip();
    }
    expect(reader.error).toBe(EPBError.None);
    return { code, message };
}

function partialSuccessOf(bytes: Uint8Array): { rejected: string; message: string } {
    const reader = new PBReader(new MemoryStream(bytes));
    expect(reader.readTag()).toBe(true);
    expect(reader.fieldNumber).toBe(1);
    const partial = reader.getSubMessageReader()!;
    let rejected = "0",
        message = "";
    while (partial.readTag()) {
        if (partial.fieldNumber === 1) rejected = partial.readInt64BigInt()?.toString() ?? "0";
        else if (partial.fieldNumber === 2) message = partial.readString() ?? "";
        else partial.skip();
    }
    expect(partial.error).toBe(EPBError.None);
    expect(reader.error).toBe(EPBError.None);
    return { rejected, message };
}

async function receiverWith(pipeline: IIngestionHandler, options: IHttpReceiverOptions = {}) {
    const receiver = new OtlpHttpReceiver(pipeline, { port: 0, sources: [{ sourceId: "sender", tenantId: "trusted", token: "http-test-token" }], ...options });
    await receiver.start();
    cleanups.push(() => receiver.stop());
    const send = (signal: TelemetrySignal, bytes = encodeExportRequest(signal, fixture[signal]), headers: Record<string, string> = {}) =>
        fetch(`${receiver.address}/v1/${signal}`, {
            method: "POST",
            headers: { authorization: "Bearer http-test-token", "content-type": "application/x-protobuf", ...headers },
            body: Buffer.from(bytes),
            signal: AbortSignal.timeout(3_000),
        });
    return { receiver, send };
}

describe("OTLP HTTP protocol", () => {
    for (const signal of ["logs", "metrics", "traces"] as const) {
        it(`${signal}: receives official binary batches and returns standard full success`, async () => {
            const ingest = vi.fn<IIngestionHandler["ingest"]>().mockResolvedValue({ accepted: 1, rejected: 0 });
            const { receiver, send } = await receiverWith({ ingest });
            const response = await send(signal);
            expect(response.status).toBe(200);
            expect(response.headers.get("content-type")).toBe("application/x-protobuf");
            expect(new Uint8Array(await response.arrayBuffer())).toEqual(new Uint8Array());
            expect(ingest).toHaveBeenCalledOnce();
            expect(ingest.mock.calls[0]?.[0]).toMatchObject({ sourceId: "sender", tenantId: "trusted", signal, transport: "otlp-http", payload: fixture[signal] });
            expect(receiver.statistics().accepted[signal]).toBe(1);
            expect(receiver.statistics().activeRequests).toBe(0);
        });

        it(`${signal}: reports permanent rejection using standard partial-success counts`, async () => {
            const batch = structuredClone(fixture[signal]);
            const key = signal === "logs" ? "resourceLogs" : signal === "metrics" ? "resourceMetrics" : "resourceSpans";
            const groups = batch[key];
            if (!Array.isArray(groups)) throw new Error("Invalid test batch");
            groups.push(structuredClone(groups[0]!));
            const { send } = await receiverWith({ ingest: async () => ({ accepted: 1, rejected: 1 }) });
            const response = await send(signal, encodeExportRequest(signal, batch));
            expect(response.status).toBe(200);
            expect(response.headers.get("retry-after")).toBeNull();
            const partial = partialSuccessOf(new Uint8Array(await response.arrayBuffer()));
            expect(partial.rejected).toBe("1");
            expect(partial.message).toMatch(/rejected/i);
        });
    }

    it("supports gzip and accepts an empty standard Export request", async () => {
        const ingest = vi.fn<IIngestionHandler["ingest"]>().mockResolvedValueOnce({ accepted: 1, rejected: 0 }).mockResolvedValueOnce({ accepted: 0, rejected: 0 });
        const { send } = await receiverWith({ ingest });
        const zipped = await send("logs", gzipSync(encodeExportRequest("logs", fixture.logs)), { "content-encoding": "gzip" });
        expect(zipped.status).toBe(200);
        await zipped.arrayBuffer();
        expect(ingest.mock.calls[0]?.[0].payload).toEqual(fixture.logs);
        const empty = await send("logs", new Uint8Array());
        expect(empty.status).toBe(200);
        expect((await empty.arrayBuffer()).byteLength).toBe(0);
    });

    it.each([
        { name: "malformed protobuf", bytes: new Uint8Array([0x0a, 0x05, 0xff]), headers: {}, http: 400, code: 3 },
        { name: "unsupported media type", bytes: new Uint8Array([0x7b, 0x7d]), headers: { "content-type": "text/plain" }, http: 415, code: 12 },
        { name: "unsupported compression", bytes: new Uint8Array(), headers: { "content-encoding": "br" }, http: 415, code: 12 },
        { name: "invalid gzip", bytes: new Uint8Array([1, 2, 3]), headers: { "content-encoding": "gzip" }, http: 400, code: 3 },
    ])("rejects $name with google.rpc.Status", async ({ bytes, headers, http, code }) => {
        const ingest = vi.fn<IIngestionHandler["ingest"]>();
        const { send } = await receiverWith({ ingest });
        const response = await send("logs", bytes, headers);
        expect(response.status).toBe(http);
        expect(response.headers.get("content-type")).toBe("application/x-protobuf");
        expect(statusOf(new Uint8Array(await response.arrayBuffer())).code).toBe(code);
        expect(ingest).not.toHaveBeenCalled();
    });

    it("rejects oversized wire payloads before decoding or storage", async () => {
        const ingest = vi.fn<IIngestionHandler["ingest"]>();
        const bytes = encodeExportRequest("logs", fixture.logs);
        const { send } = await receiverWith({ ingest }, { maxPayloadBytes: bytes.length - 1 });
        const response = await send("logs", bytes);
        expect(response.status).toBe(413);
        expect(statusOf(new Uint8Array(await response.arrayBuffer())).code).toBe(8);
        expect(ingest).not.toHaveBeenCalled();
    });

    it("enforces byte limits for chunked requests without Content-Length", async () => {
        const ingest = vi.fn<IIngestionHandler["ingest"]>();
        const { receiver } = await receiverWith({ ingest }, { maxPayloadBytes: 16 });
        const response = await new Promise<{ status: number; body: Buffer }>((resolve, reject) => {
            const req = httpRequest(
                `${receiver.address}/v1/logs`,
                { method: "POST", headers: { authorization: "Bearer http-test-token", "content-type": "application/x-protobuf" } },
                (res) => {
                    const chunks: Buffer[] = [];
                    res.on("data", (chunk: Buffer) => chunks.push(chunk));
                    res.on("end", () => resolve({ status: res.statusCode!, body: Buffer.concat(chunks) }));
                }
            );
            req.on("error", reject);
            req.write(Buffer.alloc(10));
            req.write(Buffer.alloc(10));
            req.end();
        });
        expect(response.status).toBe(413);
        expect(statusOf(response.body).code).toBe(8);
        expect(ingest).not.toHaveBeenCalled();
    });

    it("limits gzip expansion and record count before ingestion", async () => {
        const ingest = vi.fn<IIngestionHandler["ingest"]>();
        const bomb = { resourceLogs: [{ scopeLogs: [{ logRecords: [{ body: { stringValue: "x".repeat(16_384) } }] }] }] };
        const compressed = gzipSync(encodeExportRequest("logs", bomb));
        expect(compressed.length).toBeLessThan(1_024);
        const { send } = await receiverWith({ ingest }, { maxPayloadBytes: 1_024, maxDecompressedBytes: 2_048 });
        const oversized = await send("logs", compressed, { "content-encoding": "gzip" });
        expect(oversized.status).toBe(413);
        expect(statusOf(new Uint8Array(await oversized.arrayBuffer())).code).toBe(8);
        const second = await receiverWith({ ingest }, { maxRecordsPerBatch: 1 });
        const batch = { resourceLogs: [{ scopeLogs: [{ logRecords: [{ timeUnixNano: stamp }, { timeUnixNano: stamp }] }] }] };
        const tooMany = await second.send("logs", encodeExportRequest("logs", batch));
        expect(tooMany.status).toBe(413);
        expect(statusOf(new Uint8Array(await tooMany.arrayBuffer())).code).toBe(8);
        expect(ingest).not.toHaveBeenCalled();
    });

    it.each([
        {
            name: "storage failure",
            ingest: async () => {
                throw new Error("private storage token must never appear");
            },
        },
        { name: "invalid acknowledgement", ingest: async () => ({ accepted: 999, rejected: 0 }) },
        { name: "temporary full store", ingest: async () => ({ accepted: 0, rejected: 1, retryable: true }) },
    ])("returns retryable standard failure for $name", async ({ ingest }) => {
        const { send } = await receiverWith({ ingest });
        const response = await send("logs");
        expect(response.status).toBe(503);
        expect(response.headers.get("retry-after")).toBe("1");
        const status = statusOf(new Uint8Array(await response.arrayBuffer()));
        expect(status.code).toBe(14);
        expect(status.message).not.toContain("private storage token");
    });
});

describe("OTLP HTTP JSON transport and ingestion acknowledgements", () => {
    const jsonHeaders = { "content-type": "application/json; charset=utf-8" };
    const jsonBytes = (value: OtlpObject) => Buffer.from(JSON.stringify(value));
    for (const signal of ["logs", "metrics", "traces"] as const) {
        it(signal + ": accepts JSON on the common authenticated ingestion path", async () => {
            const ingest = vi.fn<IIngestionHandler["ingest"]>().mockResolvedValue({ accepted: 1, rejected: 0 });
            const { receiver, send } = await receiverWith({ ingest });
            const response = await send(signal, jsonBytes(fixture[signal]), jsonHeaders);
            expect(response.status).toBe(200);
            expect(response.headers.get("content-type")).toBe("application/json");
            // This ACK describes receiver admission, not execution of an observed application operation.
            expect(await response.json()).toEqual({});
            expect(ingest.mock.calls[0]?.[0]).toMatchObject({ sourceId: "sender", tenantId: "trusted", signal, payload: fixture[signal] });
            expect(receiver.statistics().accepted[signal]).toBe(1);
        });
        it(signal + ": reports partial admission in the matching JSON response", async () => {
            const batch = structuredClone(fixture[signal]);
            const field = signal === "logs" ? "resourceLogs" : signal === "metrics" ? "resourceMetrics" : "resourceSpans";
            const groups = batch[field] as OtlpObject[];
            groups.push(structuredClone(groups[0]!));
            const { receiver, send } = await receiverWith({ ingest: async () => ({ accepted: 1, rejected: 1 }) });
            const response = await send(signal, jsonBytes(batch), jsonHeaders);
            expect(response.status).toBe(200);
            expect(response.headers.get("retry-after")).toBeNull();
            const rejectedField = signal === "logs" ? "rejectedLogRecords" : signal === "metrics" ? "rejectedDataPoints" : "rejectedSpans";
            expect(await response.json()).toMatchObject({ partialSuccess: { [rejectedField]: "1" } });
            expect(receiver.statistics()).toMatchObject({ accepted: { [signal]: 1 }, rejected: { [signal]: 1 } });
        });
    }
    it("keeps numeric 64-bit JSON values exact and authenticates before reading content", async () => {
        const ingest = vi.fn<IIngestionHandler["ingest"]>().mockResolvedValue({ accepted: 1, rejected: 0 });
        const { send } = await receiverWith({ ingest });
        const raw = JSON.stringify(fixture.metrics)
            .replace('"9223372036854775807"', "9223372036854775807")
            .replace('"' + stamp + '"', stamp);
        const response = await send("metrics", Buffer.from(raw), jsonHeaders);
        expect(response.status).toBe(200);
        await response.arrayBuffer();
        expect(ingest.mock.calls[0]?.[0].payload).toEqual(fixture.metrics);
        const denied = await send("logs", Buffer.from("private malformed content"), { ...jsonHeaders, authorization: "Bearer wrong" });
        expect(denied.status).toBe(401);
        expect(denied.headers.get("content-type")).toBe("application/json");
        expect(await denied.json()).toMatchObject({ code: 16 });
        expect(ingest).toHaveBeenCalledOnce();
    });
    it("supports JSON gzip and empty exports while enforcing the same expansion and batch limits", async () => {
        const ingest = vi.fn<IIngestionHandler["ingest"]>().mockResolvedValueOnce({ accepted: 1, rejected: 0 }).mockResolvedValueOnce({ accepted: 0, rejected: 0 });
        const { send } = await receiverWith({ ingest });
        const compressed = await send("logs", gzipSync(jsonBytes(fixture.logs)), { ...jsonHeaders, "content-encoding": "gzip" });
        expect(compressed.status).toBe(200);
        await compressed.arrayBuffer();
        const empty = await send("logs", Buffer.from("{}"), jsonHeaders);
        expect(await empty.json()).toEqual({});
        const limited = await receiverWith({ ingest }, { maxDecompressedBytes: 16 });
        const rejected = await limited.send("logs", gzipSync(jsonBytes(fixture.logs)), { ...jsonHeaders, "content-encoding": "gzip" });
        expect(rejected.status).toBe(413);
        expect(await rejected.json()).toMatchObject({ code: 8 });
        const byRecords = await receiverWith({ ingest }, { maxRecordsPerBatch: 1 });
        const batch = { resourceLogs: [{ scopeLogs: [{ logRecords: [{}, {}] }] }] };
        const tooMany = await byRecords.send("logs", jsonBytes(batch), jsonHeaders);
        expect(tooMany.status).toBe(413);
        expect(await tooMany.json()).toMatchObject({ code: 8 });
        expect(ingest).toHaveBeenCalledTimes(2);
    });
    it("returns JSON Status for invalid JSON without exposing source text", async () => {
        const ingest = vi.fn<IIngestionHandler["ingest"]>();
        const { send } = await receiverWith({ ingest });
        const response = await send("traces", Buffer.from('{"private":"secret",'), jsonHeaders);
        expect(response.status).toBe(400);
        expect(response.headers.get("content-type")).toBe("application/json");
        const status = await response.json();
        expect(status).toEqual({ code: 3, message: "Invalid OTLP JSON payload" });
        expect(ingest).not.toHaveBeenCalled();
    });
    it("does not acknowledge acceptance before ingestion settles, or add application-result fields", async () => {
        let accept!: (value: { accepted: number; rejected: number }) => void;
        const ingest = vi.fn<IIngestionHandler["ingest"]>(
            () =>
                new Promise((resolve) => {
                    accept = resolve;
                })
        );
        const { send } = await receiverWith({ ingest });
        let responded = false;
        const response = send("traces", jsonBytes(fixture.traces), jsonHeaders).then((value) => {
            responded = true;
            return value;
        });
        await vi.waitFor(() => expect(ingest).toHaveBeenCalledOnce());
        expect(responded).toBe(false);
        accept({ accepted: 1, rejected: 0 });
        expect(await (await response).json()).toEqual({});
    });
    it("keeps deadline ambiguity distinct from a definite rejected record", async () => {
        let finish!: (value: { accepted: number; rejected: number }) => void;
        const ingest: IIngestionHandler["ingest"] = () =>
            new Promise((resolve) => {
                finish = resolve;
            });
        const { receiver, send } = await receiverWith({ ingest }, { requestTimeoutMs: 30 });
        const response = await send("traces", jsonBytes(fixture.traces), jsonHeaders);
        try {
            expect(response.status).toBe(504);
            expect(await response.json()).toMatchObject({ code: 4 });
            expect(receiver.statistics()).toMatchObject({ indeterminate: { traces: 1 }, rejected: { traces: 0 }, accepted: { traces: 0 }, activeRequests: 1 });
        } finally {
            finish({ accepted: 1, rejected: 0 });
        }
        await vi.waitFor(() => expect(receiver.statistics().activeRequests).toBe(0));
    });
});
