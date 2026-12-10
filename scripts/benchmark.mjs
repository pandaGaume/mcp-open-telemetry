import { createHash } from "node:crypto";
import { mkdir, readFile, readdir, writeFile } from "node:fs/promises";
import { cpus, release, totalmem } from "node:os";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";
import { EPBError, MemoryStream, PBReader } from "@cyanmycelium/protobuf";
import { LoopbackTransport, McpClient, McpServerBuilder } from "@cyanmycelium/mcp-core";
import { MemoryTelemetryStore, IngestionPipeline, OtlpHttpReceiver, encodeExportRequest, createTelemetryBehavior, createDevelopmentTelemetryGuard } from "../dist/index.js";

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const sourceCount = 20;
const targetRecordsPerSecond = 1_000;
const sources = Array.from({ length: sourceCount }, (_, index) => ({ sourceId: `synthetic-${index}`, tenantId: "benchmark", token: `synthetic-benchmark-token-${index}` }));

function percentile(values, proportion) {
    if (!values.length) return null;
    const ordered = [...values].sort((a, b) => a - b);
    return Number(ordered[Math.max(0, Math.ceil(ordered.length * proportion) - 1)].toFixed(3));
}

function latency(values) {
    return { count: values.length, p50Ms: percentile(values, 0.5), p95Ms: percentile(values, 0.95), maximumMs: values.length ? Number(Math.max(...values).toFixed(3)) : null };
}

function partialRejected(bytes) {
    const reader = new PBReader(new MemoryStream(bytes));
    let rejected = 0;
    while (reader.readTag()) {
        if (reader.fieldNumber !== 1) {
            reader.skip();
            continue;
        }
        const partial = reader.getSubMessageReader();
        if (!partial) throw new Error("Malformed OTLP partial-success response");
        while (partial.readTag()) {
            if (partial.fieldNumber === 1) rejected = Number(partial.readInt64BigInt());
            else partial.skip();
        }
        if (partial.error !== EPBError.None) throw new Error("Invalid OTLP partial-success response");
    }
    if (reader.error !== EPBError.None) throw new Error("Invalid OTLP Export response");
    return rejected;
}

function encodedBatch(index, round, batchSize, paddingLength) {
    const baseTime = BigInt(Date.now()) * 1_000_000n + BigInt(round * batchSize);
    return Buffer.from(
        encodeExportRequest("logs", {
            resourceLogs: [
                {
                    resource: {
                        attributes: [
                            { key: "service.namespace", value: { stringValue: "controlled-benchmark" } },
                            { key: "service.name", value: { stringValue: "synthetic-emitter" } },
                            { key: "service.instance.id", value: { stringValue: `session-${index}` } },
                        ],
                    },
                    scopeLogs: [
                        {
                            scope: { name: "synthetic-http-benchmark", version: "1" },
                            logRecords: Array.from({ length: batchSize }, (_, record) => ({
                                timeUnixNano: (baseTime + BigInt(record)).toString(),
                                severityNumber: 9,
                                eventName: "benchmark.observation",
                                body: { stringValue: "Synthetic benchmark event, not native agent telemetry" },
                                attributes: [{ key: "benchmark.padding", value: { stringValue: "x".repeat(paddingLength) } }],
                            })),
                        },
                    ],
                },
            ],
        })
    );
}

async function builtFiles(directory = join(root, "dist")) {
    const output = {};
    for (const entry of await readdir(directory, { withFileTypes: true })) {
        const path = join(directory, entry.name);
        if (entry.isDirectory()) Object.assign(output, await builtFiles(path));
        else if (entry.name.endsWith(".js"))
            output[relative(root, path).replaceAll("\\", "/")] = createHash("sha256")
                .update(await readFile(path))
                .digest("hex");
    }
    return output;
}

async function sampleThroughMcp(store) {
    const behavior = createTelemetryBehavior({ store, guard: createDevelopmentTelemetryGuard({ loopbackOnly: true }) });
    const [serverEnd, clientEnd] = LoopbackTransport.createPair();
    const server = new McpServerBuilder().withName("synthetic-benchmark").withTransport(serverEnd).register(behavior).build();
    const client = new McpClient({ name: "synthetic-benchmark", version: "1" }, clientEnd, 10_000);
    try {
        await server.start();
        await client.connect();
        const started = performance.now();
        const result = await client.callTool("otel_query_logs", { tenantId: "benchmark", sourceId: "synthetic-0", from: "0", to: "18446744073709551615", limit: 3 });
        const elapsedMs = performance.now() - started;
        if (result.isError || !Array.isArray(result.structuredContent?.items)) throw new Error("MCP benchmark sample failed");
        const records = result.structuredContent.items;
        return {
            transport: "Core loopback, not a network broker",
            returnedRecords: records.length,
            elapsedMs: Number(elapsedMs.toFixed(3)),
            exactTimestampStrings: records.every((record) => typeof record.timeUnixNano === "string"),
            tenantAndSourceVerified: records.every((record) => record.tenantId === "benchmark" && record.sourceId === "synthetic-0"),
        };
    } finally {
        client.disconnect();
        await server.stop();
        behavior.dispose();
    }
}

async function runScenario(configuration) {
    const { name, batchSize, rounds, paddingLength, maxRecords, maxBytes, maxConcurrentRequests, holdWrites = false, mcpSample = false } = configuration;
    const store = new MemoryTelemetryStore({ maxRecords, maxBytes, maxSources: 100, maxServices: 100, retentionMs: 600_000 });
    const pipeline = new IngestionPipeline(store);
    const payloads = sources.map((_, index) => Array.from({ length: rounds }, (_, round) => encodedBatch(index, round, batchSize, paddingLength)));
    if (typeof globalThis.gc === "function") globalThis.gc();
    const before = process.memoryUsage();
    const peak = { rss: before.rss, heapUsed: before.heapUsed, external: before.external, activeRequests: 0 };
    let receiver;
    const observe = () => {
        const current = process.memoryUsage();
        peak.rss = Math.max(peak.rss, current.rss);
        peak.heapUsed = Math.max(peak.heapUsed, current.heapUsed);
        peak.external = Math.max(peak.external, current.external);
        if (receiver) peak.activeRequests = Math.max(peak.activeRequests, receiver.statistics().activeRequests);
    };
    let releaseWrites;
    const writeGate = new Promise((resolve) => {
        releaseWrites = resolve;
    });
    const pipelineLatencies = [];
    receiver = new OtlpHttpReceiver(
        {
            ingest: async (envelope, context) => {
                observe();
                const start = performance.now();
                try {
                    if (holdWrites) await writeGate;
                    return await pipeline.ingest(envelope, context);
                } finally {
                    pipelineLatencies.push(performance.now() - start);
                    observe();
                }
            },
        },
        { port: 0, sources, maxConcurrentRequests, requestTimeoutMs: 30_000, maxRequestsPerSourcePerMinute: 10_000 }
    );
    const statusCounts = {};
    const requestLatencies = [],
        successLatencies = [];
    let acknowledgedRecords = 0,
        permanentRejectedRecords = 0,
        retryableUnacknowledgedRecords = 0,
        transportUnknownRecords = 0,
        sentBytes = 0;
    let sampleTimer;
    await receiver.start();
    const startedAt = new Date().toISOString();
    const start = performance.now();
    try {
        sampleTimer = setInterval(observe, 10);
        const clients = sources.map(async (source, index) => {
            for (const payload of payloads[index]) {
                const requestStarted = performance.now();
                sentBytes += payload.length;
                try {
                    const response = await fetch(`${receiver.address}/v1/logs`, {
                        method: "POST",
                        headers: { authorization: `Bearer ${source.token}`, "content-type": "application/x-protobuf" },
                        body: payload,
                        signal: AbortSignal.timeout(35_000),
                    });
                    const responseBody = new Uint8Array(await response.arrayBuffer());
                    const elapsed = performance.now() - requestStarted;
                    requestLatencies.push(elapsed);
                    statusCounts[response.status] = (statusCounts[response.status] ?? 0) + 1;
                    if (response.status === 200) {
                        const rejected = partialRejected(responseBody);
                        if (!Number.isSafeInteger(rejected) || rejected < 0 || rejected > batchSize) throw new Error("Invalid record acknowledgement");
                        acknowledgedRecords += batchSize - rejected;
                        permanentRejectedRecords += rejected;
                        successLatencies.push(elapsed);
                    } else if ([408, 429, 502, 503, 504].includes(response.status)) retryableUnacknowledgedRecords += batchSize;
                    else permanentRejectedRecords += batchSize;
                } catch {
                    transportUnknownRecords += batchSize;
                }
            }
        });
        if (holdWrites) {
            const deadline = performance.now() + 5_000;
            try {
                while (receiver.statistics().overloads < sourceCount - maxConcurrentRequests) {
                    if (performance.now() > deadline) throw new Error("Concurrency probe did not reach admission limit");
                    await new Promise((resolve) => setTimeout(resolve, 5));
                }
            } finally {
                releaseWrites();
            }
        }
        await Promise.all(clients);
        const elapsedMs = performance.now() - start;
        observe();
        const after = process.memoryUsage();
        const storage = store.status();
        const receiverStatistics = receiver.statistics();
        const totalRecords = sourceCount * rounds * batchSize;
        const accountedRecords = acknowledgedRecords + permanentRejectedRecords + retryableUnacknowledgedRecords + transportUnknownRecords;
        const mcp = mcpSample ? await sampleThroughMcp(store) : undefined;
        return {
            name,
            startedAt,
            sourceCount,
            clientConcurrency: sourceCount,
            batchSize,
            roundsPerSource: rounds,
            totalRecords,
            encodedRequestBytes: {
                minimum: Math.min(...payloads.flat().map((payload) => payload.length)),
                maximum: Math.max(...payloads.flat().map((payload) => payload.length)),
                total: sentBytes,
            },
            paddingBytesPerRecord: paddingLength,
            elapsedMs: Number(elapsedMs.toFixed(3)),
            acceptedRecordsPerSecond: Number((acknowledgedRecords / (elapsedMs / 1_000)).toFixed(2)),
            httpResponsesByStatus: statusCounts,
            acknowledgedRecords,
            permanentRejectedRecords,
            retryableUnacknowledgedRecords,
            transportUnknownRecords,
            requestRoundTripLatency: latency(requestLatencies),
            successfulRequestRoundTripLatency: latency(successLatencies),
            pipelineLatency: latency(pipelineLatencies),
            limits: { maxRecords, maxBytes, maxConcurrentRequests },
            storage,
            receiver: receiverStatistics,
            memory: {
                unit: "bytes",
                before: { rss: before.rss, heapUsed: before.heapUsed, external: before.external },
                after: { rss: after.rss, heapUsed: after.heapUsed, external: after.external },
                delta: { rss: after.rss - before.rss, heapUsed: after.heapUsed - before.heapUsed, external: after.external - before.external },
                sampledPeak: { rss: peak.rss, heapUsed: peak.heapUsed, external: peak.external },
            },
            sampledPeakActiveRequests: peak.activeRequests,
            invariants: {
                recordAccountingComplete: accountedRecords === totalRecords,
                noTransportUnknowns: transportUnknownRecords === 0,
                recordsBounded: storage.records <= maxRecords,
                bytesBounded: storage.bytes <= maxBytes,
                activeRequestsBounded: peak.activeRequests <= maxConcurrentRequests && receiverStatistics.activeRequests === 0,
                storedMatchesAcknowledged: storage.records === acknowledgedRecords,
                acceptedCounterMatchesAcknowledged: receiverStatistics.accepted.logs === acknowledgedRecords,
            },
            ...(mcp ? { mcpSample: mcp } : {}),
        };
    } finally {
        releaseWrites();
        clearInterval(sampleTimer);
        await receiver.stop();
        await store.close();
    }
}

const artifactHashes = await builtFiles();
const revision = spawnSync("git", ["rev-parse", "--verify", "HEAD"], { cwd: root, encoding: "utf8" });
const environment = {
    node: process.version,
    platform: process.platform,
    architecture: process.arch,
    osRelease: release(),
    logicalCpuCount: cpus().length,
    cpuModel: cpus()[0]?.model ?? "unknown",
    totalMemoryBytes: totalmem(),
    gcExposed: typeof globalThis.gc === "function",
    process: "emitter and receiver share one Node process",
    gitHead: revision.status === 0 ? revision.stdout.trim() : null,
    sourceState: "local working tree; benchmark identifies built JavaScript artifacts by SHA-256",
};
console.log("Running separate warmup: 20 synthetic sources, 1,000 log records");
const warmup = await runScenario({ name: "warmup", batchSize: 50, rounds: 1, paddingLength: 32, maxRecords: 2_000, maxBytes: 8 * 1024 * 1024, maxConcurrentRequests: 32 });
console.log("Measuring: 20 synthetic sources, 20,000 log records");
const throughput = await runScenario({
    name: "throughput",
    batchSize: 50,
    rounds: 20,
    paddingLength: 32,
    maxRecords: 50_000,
    maxBytes: 32 * 1024 * 1024,
    maxConcurrentRequests: 32,
    mcpSample: true,
});
console.log("Measuring record, byte and concurrent-request admission under overload");
const recordOverload = await runScenario({
    name: "record-capacity-overload",
    batchSize: 60,
    rounds: 2,
    paddingLength: 32,
    maxRecords: 100,
    maxBytes: 1024 * 1024,
    maxConcurrentRequests: 32,
});
const byteOverload = await runScenario({
    name: "byte-capacity-overload",
    batchSize: 10,
    rounds: 1,
    paddingLength: 2_048,
    maxRecords: 100,
    maxBytes: 16 * 1024,
    maxConcurrentRequests: 32,
});
const concurrencyOverload = await runScenario({
    name: "concurrency-overload",
    batchSize: 1,
    rounds: 1,
    paddingLength: 32,
    maxRecords: 100,
    maxBytes: 1024 * 1024,
    maxConcurrentRequests: 4,
    holdWrites: true,
});
const scenarios = [throughput, recordOverload, byteOverload, concurrencyOverload];
const results = {
    recordedAt: new Date().toISOString(),
    benchmarkKind: "synthetic OTLP/HTTP Protobuf logs; not native agent connectivity evidence",
    environment,
    artifactHashes,
    builtArtifactsChangedDuringRun: JSON.stringify(artifactHashes) !== JSON.stringify(await builtFiles()),
    methodology: {
        warmupSeparateStore: true,
        warmupRecords: warmup.totalRecords,
        load: "saturated closed-loop: each of 20 independent source clients waits for its own request before sending the next batch",
        requestLatency: "fetch start through complete response body, excluding encoding; includes local transport and receiver",
        throughput: "acknowledged records divided by timed workload wall time; encoding occurs before timing",
        pipelineLatency: "ingest call through completed in-memory append, including deterministic privacy processing",
        memory: "single shared process; emitter, HTTP client, receiver, decoded objects and store all contribute; sampled every 10 ms and at pipeline entry/exit; GC and shared workstation activity make deltas noisy",
        durability: "bounded process memory only; every stored record is lost on restart",
        scope: "logs only; metrics and trace throughput are not measured; no external SDK, Collector or native agent exporter used",
    },
    target: {
        acceptedRecordsPerSecond: targetRecordsPerSecond,
        observed: throughput.acceptedRecordsPerSecond,
        metInThisRun: throughput.acceptedRecordsPerSecond >= targetRecordsPerSecond && throughput.acknowledgedRecords === throughput.totalRecords,
    },
    scenarios,
    allInvariantsPassed: scenarios.every((scenario) => Object.values(scenario.invariants).every(Boolean)),
};
const outputDirectory = join(root, "docs", "performance");
await mkdir(outputDirectory, { recursive: true });
// Load existing development formatting tools only after all measurements finish.
const { format, resolveConfig } = await import("prettier");
const formatting = (await resolveConfig(root)) ?? {};
await writeFile(join(outputDirectory, "results.json"), await format(JSON.stringify(results), { ...formatting, parser: "json" }), "utf8");
const mib = (bytes) => (bytes / (1024 * 1024)).toFixed(2);
const rows = scenarios
    .map(
        (scenario) =>
            `| ${scenario.name} | ${scenario.totalRecords} | ${scenario.acknowledgedRecords} | ${scenario.permanentRejectedRecords} | ${scenario.retryableUnacknowledgedRecords} | ${scenario.acceptedRecordsPerSecond} | ${scenario.requestRoundTripLatency.p50Ms} | ${scenario.requestRoundTripLatency.p95Ms} |`
    )
    .join("\n");
const document = `# Controlled HTTP receiver benchmark

Recorded at ${results.recordedAt}. These are synthetic log emitters, not Claude Code or Codex sessions. This run does not satisfy native-agent live validation or establish durable storage.

## Measured result

The receiver acknowledged ${throughput.acknowledgedRecords.toLocaleString("en-US")} of ${throughput.totalRecords.toLocaleString("en-US")} log records in ${(throughput.elapsedMs / 1_000).toFixed(3)} seconds: **${throughput.acceptedRecordsPerSecond.toLocaleString("en-US")} accepted records/second**. The initial 1,000-record/second target was ${results.target.metInThisRun ? "met" : "not met"} in this short controlled run. All recorded admission and accounting invariants ${results.allInvariantsPassed ? "passed" : "did not pass"}.

| Scenario | Sent records | Acknowledged | Permanent rejections | Retryable unacknowledged | Accepted records/s | HTTP p50 ms | HTTP p95 ms |
|---|---:|---:|---:|---:|---:|---:|---:|
${rows}

HTTP latency covers request start through the complete response, including local transport. It is not source event-to-export latency. Throughput-case pipeline p50/p95 were ${throughput.pipelineLatency.p50Ms}/${throughput.pipelineLatency.p95Ms} ms. Encoding occurs before the timed load. Each source sends one batch at a time; the aggregate concurrency is 20. This is a saturated closed-loop capacity probe, not a paced arrival-rate or long-duration soak test.

## Workload and environment

- 20 separately authenticated synthetic sources and service instances, all within a synthetic benchmark tenant.
- Separate 1,000-record warmup with its own store, followed by 400 requests containing 50 logs each, totaling 20,000 measured logs.
- Incoming batch sizes ${throughput.encodedRequestBytes.minimum}-${throughput.encodedRequestBytes.maximum} bytes. Each log includes a nanosecond timestamp, event name, body and a 32-byte attribute. Default privacy processing removes log bodies before storage.
- Main store limits: 50,000 records and 32 MiB; receiver admission limit: 32 simultaneous requests. No automatic retries are performed by the benchmark client.
- ${environment.node}, ${environment.platform}/${environment.architecture}, ${environment.osRelease}; ${environment.logicalCpuCount} logical CPUs, ${environment.cpuModel}; ${(environment.totalMemoryBytes / 1024 ** 3).toFixed(1)} GiB system memory.
- The emitter and receiver share one Node process on a shared workstation. No external SDK or new package installation is used. Only log throughput is measured.

## Bounded overload

The 100-record scenario retained ${recordOverload.storage.records} records and ${recordOverload.storage.bytes} bytes. It returned ${JSON.stringify(recordOverload.httpResponsesByStatus)} HTTP responses; partial successes report permanent record rejection, and full capacity rejection returns retryable HTTP 503.

The larger-payload scenario uses 2,048-byte attributes and a 16 KiB store limit. It retained ${byteOverload.storage.records} records using ${byteOverload.storage.bytes} bytes, within both its byte and 100-record limits. Record-size and capacity refusals are represented in the HTTP accounting.

The concurrency probe deliberately holds admitted ingestion calls while 20 clients send requests. With a limit of 4, the observed peak was ${concurrencyOverload.sampledPeakActiveRequests}; ${concurrencyOverload.retryableUnacknowledgedRecords} records received retryable refusal. Requests finish with no outstanding admissions. Every attempted record across these scenarios is classified as acknowledged, permanently rejected, retryable unacknowledged, or transport-unknown. Transport-unknown records: ${scenarios.reduce((sum, scenario) => sum + scenario.transportUnknownRecords, 0)}.

Receiver record-rejection counters cover decoded records. Admission refusals before decoding are counted as HTTP refusals; the benchmark client accounts for their known batch record counts separately.

## Memory and MCP sample

For the main workload, shared-process RSS delta was ${mib(throughput.memory.delta.rss)} MiB and heap delta ${mib(throughput.memory.delta.heapUsed)} MiB; sampled RSS/heap peaks were ${mib(throughput.memory.sampledPeak.rss)}/${mib(throughput.memory.sampledPeak.heapUsed)} MiB. These include client payloads, HTTP clients, decoded batches and runtime allocation. They are noisy process observations, not the store's configured byte accounting or proof of a fixed RSS ceiling. The store's retained serialized-record size was ${throughput.storage.bytes} bytes.

After the timed load, an MCP query through Core's loopback transport retrieved ${throughput.mcpSample.returnedRecords} records in ${throughput.mcpSample.elapsedMs} ms. Tenant/source identities and string timestamps were verified. This is an MCP API sample, not a network-broker or native-agent latency measurement.

## Reproduction and limits

After an approved dependency installation and a successful build, run:

\`\`\`powershell
npm run build
node --expose-gc scripts/benchmark.mjs
\`\`\`

The script writes this report and [results.json](results.json), which includes exact configuration, response counts, operational counters, memory samples, environment and SHA-256 hashes of the built JavaScript. The source is an uncommitted local working tree${environment.gitHead ? ` at HEAD ${environment.gitHead}` : " without a verified commit ID"}. Built artifacts changed during this run: ${results.builtArtifactsChangedDuringRun}. Metrics/traces performance, long-duration stability, remote TLS transport, external storage and native exporter coverage remain unmeasured. No exactly-once or durability guarantee is claimed.
`;
await writeFile(join(outputDirectory, "BENCHMARK.md"), await format(document, { ...formatting, parser: "markdown" }), "utf8");
console.log(
    JSON.stringify(
        {
            recordsPerSecond: throughput.acceptedRecordsPerSecond,
            httpP50Ms: throughput.requestRoundTripLatency.p50Ms,
            httpP95Ms: throughput.requestRoundTripLatency.p95Ms,
            targetMet: results.target.metInThisRun,
            allInvariantsPassed: results.allInvariantsPassed,
            results: "docs/performance/results.json",
            report: "docs/performance/BENCHMARK.md",
        },
        null,
        2
    )
);
if (!results.allInvariantsPassed || results.builtArtifactsChangedDuringRun) process.exitCode = 1;
