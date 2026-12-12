import { createHash, randomUUID, timingSafeEqual } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { gunzip } from "node:zlib";
import { promisify } from "node:util";
import {
    decodeExportRequest,
    decodeJsonExportRequest,
    encodeExportResponse,
    encodeJsonExportResponse,
    encodeStatus,
    encodeJsonStatus,
    countRecords,
    type TelemetrySignal,
} from "../protocol/index.js";
import type { ITelemetryEnvelope, ITelemetryWriteResult } from "../contract/index.js";
import { validateTelemetryIdentity } from "../contract/index.js";

const unzip = promisify(gunzip);
const signals = new Map<string, TelemetrySignal>([
    ["/v1/logs", "logs"],
    ["/v1/metrics", "metrics"],
    ["/v1/traces", "traces"],
]);
export interface ITelemetrySource {
    sourceId: string;
    tenantId: string;
    token: string;
}
export interface IHttpReceiverOptions {
    host?: string;
    port?: number;
    development?: boolean;
    sources?: readonly ITelemetrySource[];
    maxPayloadBytes?: number;
    maxDecompressedBytes?: number;
    maxConcurrentRequests?: number;
    maxRecordsPerBatch?: number;
    requestTimeoutMs?: number;
    maxRequestsPerSourcePerMinute?: number;
}
export interface IIngestionHandler {
    ingest(batch: ITelemetryEnvelope, context?: { signal?: AbortSignal }): Promise<ITelemetryWriteResult>;
}
export interface IReceiverStatistics {
    requests: number;
    receivedBytes: number;
    authenticationFailures: number;
    parsingFailures: number;
    overloads: number;
    timeouts: number;
    storageFailures: number;
    activeRequests: number;
    accepted: Record<TelemetrySignal, number>;
    rejected: Record<TelemetrySignal, number>;
    /** Records with an unknown write outcome when the request failed; retries can duplicate them. */
    indeterminate: Record<TelemetrySignal, number>;
    processingTimeMs: number;
}
type OtlpHttpEncoding = "protobuf" | "json";
function requestEncoding(request: IncomingMessage): OtlpHttpEncoding {
    return request.headers["content-type"]?.split(";")[0]?.trim().toLowerCase() === "application/json" ? "json" : "protobuf";
}
class HttpFailure extends Error {
    constructor(
        readonly status: number,
        readonly rpcCode: number,
        message: string,
        readonly retry = false
    ) {
        super(message);
    }
}
/** Numeric loopback addresses avoid ambiguous DNS binding in the development receiver. */
export function isLoopback(host: string): boolean {
    return host === "127.0.0.1" || host === "::1" || host === "::ffff:127.0.0.1";
}
function positive(value: number | undefined, fallback: number, name: string, max = 2147483647): number {
    const actual = value ?? fallback;
    if (!Number.isSafeInteger(actual) || actual <= 0 || actual > max) throw new TypeError(name + " is outside its supported range");
    return actual;
}
function readBody(request: IncomingMessage, limit: number, signal: AbortSignal): Promise<Buffer> {
    return new Promise((resolve, reject) => {
        let size = 0;
        const chunks: Buffer[] = [];
        const cleanup = () => {
            request.off("data", data);
            request.off("end", end);
            request.off("error", failure);
            request.off("aborted", aborted);
            signal.removeEventListener("abort", aborted);
        };
        const failure = (error: Error) => {
            cleanup();
            reject(error);
        };
        const aborted = () => failure(new HttpFailure(408, 4, "Export request cancelled or timed out", true));
        const data = (chunk: Buffer) => {
            size += chunk.length;
            if (size > limit) {
                failure(new HttpFailure(413, 8, "Request exceeds the configured byte limit"));
                request.resume();
                return;
            }
            chunks.push(chunk);
        };
        const end = () => {
            cleanup();
            resolve(Buffer.concat(chunks, size));
        };
        request.on("data", data);
        request.on("end", end);
        request.on("error", failure);
        request.on("aborted", aborted);
        signal.addEventListener("abort", aborted, { once: true });
        if (signal.aborted) aborted();
    });
}
/** Bounded OTLP/HTTP ingestion. Successful writes inherit the supplied pipeline's durability. */
export class OtlpHttpReceiver {
    private readonly server: Server;
    private readonly options: Required<Omit<IHttpReceiverOptions, "sources">>;
    private readonly credentials: { source: ITelemetrySource; digest: Buffer }[];
    private readonly rates = new Map<string, { window: number; count: number }>();
    private readonly controllers = new Set<AbortController>();
    private readonly counters: IReceiverStatistics = {
        requests: 0,
        receivedBytes: 0,
        authenticationFailures: 0,
        parsingFailures: 0,
        overloads: 0,
        timeouts: 0,
        storageFailures: 0,
        activeRequests: 0,
        accepted: { logs: 0, metrics: 0, traces: 0 },
        rejected: { logs: 0, metrics: 0, traces: 0 },
        indeterminate: { logs: 0, metrics: 0, traces: 0 },
        processingTimeMs: 0,
    };
    constructor(
        private readonly pipeline: IIngestionHandler,
        options: IHttpReceiverOptions = {}
    ) {
        const port = options.port ?? 4318;
        if (!Number.isInteger(port) || port < 0 || port > 65535) throw new TypeError("Invalid receiver port");
        this.options = {
            host: options.host ?? "127.0.0.1",
            port,
            development: options.development ?? false,
            maxPayloadBytes: positive(options.maxPayloadBytes, 1024 * 1024, "maxPayloadBytes"),
            maxDecompressedBytes: positive(options.maxDecompressedBytes, 8 * 1024 * 1024, "maxDecompressedBytes"),
            maxConcurrentRequests: positive(options.maxConcurrentRequests, 8, "maxConcurrentRequests", 1024),
            maxRecordsPerBatch: positive(options.maxRecordsPerBatch, 10000, "maxRecordsPerBatch", 1000000),
            requestTimeoutMs: positive(options.requestTimeoutMs, 10000, "requestTimeoutMs"),
            maxRequestsPerSourcePerMinute: positive(options.maxRequestsPerSourcePerMinute, 600, "maxRequestsPerSourcePerMinute"),
        };
        if (!isLoopback(this.options.host)) throw new TypeError("Bind the receiver to loopback; terminate authenticated TLS in a reverse proxy for remote deployments");
        if (!this.options.development && !options.sources?.length) throw new TypeError("Configure ingestion sources or explicitly enable local development");
        const seenTokens = new Set<string>(),
            seenSources = new Set<string>();
        this.credentials = (options.sources ?? []).map((source) => {
            validateTelemetryIdentity(source.sourceId, "sourceId");
            validateTelemetryIdentity(source.tenantId, "tenantId");
            if (
                !source.sourceId ||
                !source.tenantId ||
                source.sourceId.length > 256 ||
                source.tenantId.length > 256 ||
                !source.token ||
                source.token.length > 4096 ||
                /[\u0000-\u001f\u007f]/.test(source.sourceId + source.tenantId) ||
                seenSources.has(source.sourceId) ||
                seenTokens.has(source.token)
            ) {
                throw new TypeError("Invalid or duplicate ingestion source configuration");
            }
            seenTokens.add(source.token);
            seenSources.add(source.sourceId);
            return { source: { ...source }, digest: createHash("sha256").update(source.token).digest() };
        });
        this.server = createServer((request, response) => {
            void this.handle(request, response);
        });
        this.server.headersTimeout = this.options.requestTimeoutMs;
        this.server.requestTimeout = this.options.requestTimeoutMs;
        this.server.maxHeadersCount = 64;
        this.server.maxRequestsPerSocket = 100;
    }
    get address(): string | undefined {
        const address = this.server.address();
        return address && typeof address !== "string" ? `http://${address.family === "IPv6" ? "[" + address.address + "]" : address.address}:${address.port}` : undefined;
    }
    statistics(): IReceiverStatistics {
        return structuredClone(this.counters);
    }
    async start(): Promise<void> {
        await new Promise<void>((resolve, reject) => {
            this.server.once("error", reject);
            this.server.listen(this.options.port, this.options.host, () => {
                this.server.off("error", reject);
                resolve();
            });
        });
    }
    async stop(): Promise<void> {
        for (const controller of this.controllers) controller.abort();
        if (!this.server.listening) return;
        const done = new Promise<void>((resolve, reject) => this.server.close((error) => (error ? reject(error) : resolve())));
        this.server.closeIdleConnections();
        const forced = setTimeout(() => this.server.closeAllConnections(), 1000).unref();
        try {
            await done;
        } finally {
            clearTimeout(forced);
        }
    }
    private source(request: IncomingMessage): Pick<ITelemetrySource, "sourceId" | "tenantId"> {
        const authorization = request.headers.authorization;
        const match = typeof authorization === "string" ? /^Bearer ([^\r\n]+)$/i.exec(authorization) : null;
        const supplied = createHash("sha256")
            .update(match?.[1] ?? "")
            .digest();
        let found: ITelemetrySource | undefined;
        for (const credential of this.credentials) if (timingSafeEqual(supplied, credential.digest) && match) found = credential.source;
        if (found) return { sourceId: found.sourceId, tenantId: found.tenantId };
        if (this.options.development && !this.credentials.length && !authorization && isLoopback(request.socket.remoteAddress ?? ""))
            return { sourceId: "local-development", tenantId: "default" };
        throw new HttpFailure(401, 16, "Valid ingestion credentials are required");
    }
    private sendFailure(response: ServerResponse, error: HttpFailure, encoding: OtlpHttpEncoding): void {
        if (response.destroyed || response.writableEnded) return;
        response.statusCode = error.status;
        response.setHeader("Content-Type", encoding === "json" ? "application/json" : "application/x-protobuf");
        response.setHeader("Connection", "close");
        if (error.retry) response.setHeader("Retry-After", "1");
        if (error.status === 401) response.setHeader("WWW-Authenticate", "Bearer");
        response.end(encoding === "json" ? encodeJsonStatus(error.rpcCode, error.message) : encodeStatus(error.rpcCode, error.message));
    }
    private async handle(request: IncomingMessage, response: ServerResponse): Promise<void> {
        const format = requestEncoding(request);
        if (request.url === "/health" && request.method === "GET") {
            response.setHeader("Content-Type", "application/json");
            response.end(JSON.stringify({ status: "ok", protocol: "otlp-http", encodings: ["protobuf", "json"] }));
            return;
        }
        const signal = signals.get(request.url ?? "");
        if (!signal) {
            this.sendFailure(response, new HttpFailure(404, 5, "Unknown OTLP endpoint"), format);
            return;
        }
        if (request.method !== "POST") {
            this.sendFailure(response, new HttpFailure(405, 12, "OTLP export requires POST"), format);
            return;
        }
        this.counters.requests++;
        const started = performance.now();
        let admitted = false,
            records = 0,
            pipelinePending = false,
            releaseOnSettlement = false,
            writeOutcomeKnown = true;
        const controller = new AbortController();
        const disconnected = () => {
            if (!response.writableFinished) controller.abort();
        };
        response.once("close", disconnected);
        const timeout = setTimeout(() => controller.abort(), this.options.requestTimeoutMs).unref();
        this.controllers.add(controller);
        try {
            const source = this.source(request);
            const window = Math.floor(Date.now() / 60000),
                rate = this.rates.get(source.sourceId);
            if (!rate || rate.window !== window) this.rates.set(source.sourceId, { window, count: 1 });
            else if (++rate.count > this.options.maxRequestsPerSourcePerMinute) throw new HttpFailure(429, 8, "Source rate limit exceeded", true);
            if (this.counters.activeRequests >= this.options.maxConcurrentRequests) throw new HttpFailure(503, 14, "Receiver concurrency limit reached", true);
            admitted = true;
            this.counters.activeRequests++;
            const mediaType = request.headers["content-type"]?.split(";")[0]?.trim().toLowerCase();
            if (mediaType !== "application/x-protobuf" && mediaType !== "application/json") throw new HttpFailure(415, 12, "OTLP Protobuf or JSON is required");
            const encoding = request.headers["content-encoding"]?.trim().toLowerCase() ?? "identity";
            if (encoding !== "identity" && encoding !== "gzip") throw new HttpFailure(415, 12, "Unsupported content encoding");
            const length = request.headers["content-length"];
            if (length && Number(length) > this.options.maxPayloadBytes) throw new HttpFailure(413, 8, "Request exceeds the configured limit");
            const compressed = await readBody(request, this.options.maxPayloadBytes, controller.signal);
            this.counters.receivedBytes += compressed.length;
            let body: Buffer;
            try {
                body = encoding === "gzip" ? await unzip(compressed, { maxOutputLength: this.options.maxDecompressedBytes }) : compressed;
            } catch (error) {
                if ((error as NodeJS.ErrnoException).code === "ERR_BUFFER_TOO_LARGE") throw new HttpFailure(413, 8, "Decompressed request exceeds the configured limit");
                throw new HttpFailure(400, 3, "Invalid gzip payload");
            }
            if (body.length > this.options.maxDecompressedBytes) throw new HttpFailure(413, 8, "Decompressed request exceeds the configured limit");
            if (controller.signal.aborted) throw new HttpFailure(408, 4, "Export request timed out", true);
            let payload;
            try {
                payload = format === "json" ? decodeJsonExportRequest(signal, body) : decodeExportRequest(signal, body);
                records = countRecords(signal, payload);
            } catch {
                throw new HttpFailure(400, 3, format === "json" ? "Invalid OTLP JSON payload" : "Invalid OTLP Protobuf payload");
            }
            if (records > this.options.maxRecordsPerBatch) throw new HttpFailure(413, 8, "Export batch exceeds the configured record limit");
            if (controller.signal.aborted || (request.destroyed && !request.complete)) throw new HttpFailure(408, 4, "Export request cancelled", true);
            let result: ITelemetryWriteResult;
            let onAbort: (() => void) | undefined;
            try {
                pipelinePending = true;
                writeOutcomeKnown = false;
                const pending = this.pipeline.ingest(
                    { ...source, ingestionId: randomUUID(), receivedAt: new Date().toISOString(), signal, transport: "otlp-http", payload },
                    { signal: controller.signal }
                );
                const settled = pending.then(
                    (value) => {
                        pipelinePending = false;
                        if (releaseOnSettlement) this.counters.activeRequests--;
                        return value;
                    },
                    (error: unknown) => {
                        pipelinePending = false;
                        if (releaseOnSettlement) this.counters.activeRequests--;
                        throw error;
                    }
                );
                result = await Promise.race([
                    settled,
                    new Promise<never>((_, reject) => {
                        onAbort = () => reject(new HttpFailure(504, 4, "Ingestion deadline exceeded or client disconnected", true));
                        controller.signal.addEventListener("abort", onAbort, { once: true });
                        if (controller.signal.aborted) onAbort();
                    }),
                ]);
                if (controller.signal.aborted) throw new HttpFailure(504, 4, "Ingestion deadline exceeded", true);
            } catch (error) {
                if (error instanceof HttpFailure) throw error;
                if (controller.signal.aborted) throw new HttpFailure(504, 4, "Ingestion deadline exceeded or cancelled", true);
                this.counters.storageFailures++;
                throw new HttpFailure(503, 14, "Ingestion pipeline is unavailable", true);
            } finally {
                if (onAbort) controller.signal.removeEventListener("abort", onAbort);
            }
            if (
                !Number.isSafeInteger(result.accepted) ||
                !Number.isSafeInteger(result.rejected) ||
                result.accepted < 0 ||
                result.rejected < 0 ||
                result.accepted + result.rejected !== records
            ) {
                this.counters.storageFailures++;
                throw new HttpFailure(503, 14, "Ingestion pipeline returned an invalid acknowledgement", true);
            }
            writeOutcomeKnown = true;
            if (result.accepted === 0 && result.rejected > 0 && "retryable" in result && result.retryable) throw new HttpFailure(503, 14, "Telemetry store capacity reached", true);
            this.counters.accepted[signal] += result.accepted;
            this.counters.rejected[signal] += result.rejected;
            records = 0;
            response.statusCode = 200;
            response.setHeader("Content-Type", format === "json" ? "application/json" : "application/x-protobuf");
            // The OTLP acknowledgement covers ingestion only, never application execution or business outcome.
            const encodeResponse = format === "json" ? encodeJsonExportResponse : encodeExportResponse;
            response.end(encodeResponse(signal, result.rejected, result.rejected ? "Records rejected by admission, processing or storage limits" : ""));
        } catch (error) {
            const failure = error instanceof HttpFailure ? error : new HttpFailure(500, 13, "Internal receiver failure");
            if (failure.status === 401) this.counters.authenticationFailures++;
            if (failure.status === 400 || failure.status === 415) this.counters.parsingFailures++;
            if (failure.status === 429 || failure.status === 503) this.counters.overloads++;
            if (failure.status === 408 || failure.status === 504) this.counters.timeouts++;
            if (writeOutcomeKnown) this.counters.rejected[signal] += records;
            else this.counters.indeterminate[signal] += records;
            this.sendFailure(response, failure, format);
            request.resume();
        } finally {
            clearTimeout(timeout);
            this.controllers.delete(controller);
            response.off("close", disconnected);
            if (admitted && pipelinePending) releaseOnSettlement = true;
            else if (admitted) this.counters.activeRequests--;
            this.counters.processingTimeMs += performance.now() - started;
        }
    }
}
