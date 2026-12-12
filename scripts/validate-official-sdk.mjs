import assert from "node:assert/strict";
import { randomBytes, createHash, createHmac } from "node:crypto";
import { createServer } from "node:http";
import { readFile, writeFile, mkdir } from "node:fs/promises";
import { createRequire } from "node:module";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const gatewayRoot = resolve(process.env.MCP_OTEL_GATEWAY_ROOT ?? process.cwd());
const brokerRoot = resolve(process.env.MCP_OTEL_BROKER_ROOT ?? join(gatewayRoot, "..", "mcp-broker"));
assert(process.env.MCP_OTEL_SDK_ROOT, "MCP_OTEL_SDK_ROOT must name the separately installed official SDK fixture");
const sdkRoot = resolve(process.env.MCP_OTEL_SDK_ROOT);
const outputDirectory = resolve(process.env.MCP_OTEL_VALIDATION_DIR ?? dirname(fileURLToPath(import.meta.url)));
const requireSdk = createRequire(join(sdkRoot, "package.json"));
const requireGateway = createRequire(join(gatewayRoot, "package.json"));
const brokerPackage = join(brokerRoot, "node", "packages", "broker");
const salt = randomBytes(32);
const pseudo = (value) => createHmac("sha256", salt).update(String(value)).digest("hex").slice(0, 20);
const random = () => randomBytes(24).toString("hex");
const secret = { sdk: random(), broker: random(), partial: random(), telemetry: random(), partialTelemetry: random(), providerA: random(), providerB: random(), invalid: random() };
const sensitive = {
    body: "private-body-" + random(),
    prompt: "private-prompt-" + random(),
    arguments: "private-arguments-" + random(),
    authorization: "private-authorization-" + random(),
    reply: "private-reply-" + random(),
};
const tenant = "official-sdk-tenant";
const spoofTenant = "official-sdk-spoofed-tenant";
const sdkSource = "official-sdk-source";
const brokerSource = "official-sdk-broker-source";
const spoofSource = "official-sdk-spoofed-source";
const slot = { telemetry: "official-sdk-telemetry", partial: "official-sdk-partial", a: "official-sdk-slot-a", b: "official-sdk-slot-b" };
const serviceName = "official-js-sdk-proof";
const serviceInstanceId = "official-js-sdk-instance";
const scopeName = "official-sdk.validation";
const scopeVersion = "1.0.0";
const schemaUrl = "https://example.invalid/schemas/official-sdk-proof/1";
const begin = performance.now();
const report = {
    schemaVersion: 1,
    startedAt: new Date().toISOString(),
    status: "RUNNING",
    modelInvocations: 0,
    deadlineMs: 90000,
    fixtureKind: "Official OpenTelemetry JavaScript SDK 3 and HTTP JSON exporters; real two-slot MCP chain, receiver and authenticated MCP queries",
    versions: {},
    artifactHashes: {},
    checks: [],
    observations: {},
    limitations: [
        "Controlled synthetic operations, no native agents or model calls.",
        "HTTP ACKs and SDK exporter callbacks concern telemetry transport/admission; observed MCP isError is a separate operation result, not independent business verification.",
        "Flush-to-MCP visibility is measured from the call to SDK forceFlush; it is not source latency or a production performance claim.",
        "Metric quality counts exported data points. Multiple counter updates aggregate into a point; cumulative shutdown exports occur after the frozen measurement window.",
        "No durable storage, restart or cross-host deployment is exercised. Built packages come from the local working tree.",
    ],
};
let phase = "loading",
    broker,
    gateway,
    partialGateway,
    proxy,
    providerError,
    brokerExporter;
let observer, partialObserver, actor, clientB, inspector;
let sdk, traceProvider, logProvider, meterProvider;
const ownedProviders = [],
    transports = [],
    clients = [],
    receipts = [],
    captures = [],
    exportCallbacks = [],
    expectedSpans = new Map(),
    expectedLogs = [],
    expectedPoints = [],
    latencies = [];
let measurementOpen = true,
    appendPrivacyChecks = 0;
const consoles = Object.fromEntries(["log", "info", "warn", "error"].map((name) => [name, console[name]]));
const suppressedLogs = { log: 0, info: 0, warn: 0, error: 0 };
for (const name of Object.keys(consoles)) console[name] = () => suppressedLogs[name]++;
const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const nano = ([seconds, nanos]) => (BigInt(seconds) * 1_000_000_000n + BigInt(nanos)).toString();
const attrs = (values = []) => Object.fromEntries(values.map(({ key, value }) => [key, value?.stringValue ?? value?.boolValue ?? value?.intValue ?? value?.doubleValue]));
function check(condition, name, evidence = {}) {
    assert(condition, name);
    report.checks.push({ name, phase, status: "PASS", ...evidence });
}
async function until(predicate, label, timeoutMs = 7000) {
    const end = performance.now() + timeoutMs;
    while (performance.now() < end) {
        if (providerError) throw providerError;
        const result = await predicate();
        if (result) return result;
        await pause(25);
    }
    throw new Error(label);
}
async function save() {
    await mkdir(outputDirectory, { recursive: true });
    await writeFile(join(outputDirectory, "official-sdk-results.json"), JSON.stringify(report, null, 2) + "\n", "utf8");
}
const watchdog = setTimeout(async () => {
    report.status = "FAIL";
    report.failure = { phase, reason: "Global 90 s deadline exceeded" };
    try {
        await save();
    } finally {
        process.exit(1);
    }
}, report.deadlineMs);
function privateAbsent(value) {
    const text = JSON.stringify(value);
    for (const sentinel of [...Object.values(sensitive), ...Object.values(secret)]) assert(!text.includes(sentinel), "Private sentinel reached storage or MCP");
}
function countPayload(signal, body) {
    const root = signal === "traces" ? "resourceSpans" : signal === "logs" ? "resourceLogs" : "resourceMetrics";
    const scopes = signal === "traces" ? "scopeSpans" : signal === "logs" ? "scopeLogs" : "scopeMetrics";
    return (body[root] ?? []).reduce(
        (sum, resource) =>
            sum +
            (resource[scopes] ?? []).reduce(
                (subtotal, scope) =>
                    subtotal +
                    (signal === "traces"
                        ? scope.spans.length
                        : signal === "logs"
                          ? scope.logRecords.length
                          : scope.metrics.reduce(
                                (points, metric) => points + (metric.sum ?? metric.gauge ?? metric.histogram ?? metric.exponentialHistogram ?? metric.summary).dataPoints.length,
                                0
                            )),
                0
            ),
        0
    );
}
function observeExporter(exporter, label, capture) {
    const original = exporter.export.bind(exporter);
    exporter.export = (data, callback) => {
        if (measurementOpen) capture?.(data);
        // The official exporter receives the identical SDK object and owns serialization and transport.
        original(data, (result) => {
            if (measurementOpen) exportCallbacks.push({ label, code: result.code });
            callback(result);
        });
    };
    return exporter;
}
async function close() {
    measurementOpen = false;
    for (const provider of ownedProviders.reverse()) await provider.shutdown();
    for (const client of clients) client.disconnect();
    for (const transport of transports) transport.close();
    await partialGateway?.stop();
    await gateway?.stop();
    await broker?.stop();
    if (proxy)
        await new Promise((resolve, reject) => {
            proxy.close((error) => (error ? reject(error) : resolve()));
            proxy.closeIdleConnections();
        });
    report.cleanupDetails = {
        gatewayActiveRequests: gateway?.receiver.statistics().activeRequests ?? 0,
        partialGatewayActiveRequests: partialGateway?.receiver.statistics().activeRequests ?? 0,
        brokerActiveRequests: broker?.tunnel.getBrokerRequestTelemetryStats()?.active ?? 0,
        brokerActiveStreams: broker?.tunnel.getBrokerRequestTelemetryStats()?.activeStreams ?? 0,
        brokerQueuedSpans: broker?.tunnel.getTelemetryStats().queued ?? 0,
        proxyListening: proxy?.listening ?? false,
    };
    for (const [key, value] of Object.entries(report.cleanupDetails)) assert.equal(value, key === "proxyListening" ? false : 0);
}

async function main() {
    const api = requireSdk("@opentelemetry/api");
    const { resourceFromAttributes } = requireSdk("@opentelemetry/resources");
    const { W3CTraceContextPropagator } = requireSdk("@opentelemetry/core");
    const { TracerProvider, BatchSpanProcessor } = requireSdk("@opentelemetry/sdk-trace");
    const { LoggerProvider, BatchLogRecordProcessor } = requireSdk("@opentelemetry/sdk-logs");
    const { MeterProvider, PeriodicExportingMetricReader } = requireSdk("@opentelemetry/sdk-metrics");
    const { OTLPTraceExporter } = requireSdk("@opentelemetry/exporter-trace-otlp-http");
    const { OTLPLogExporter } = requireSdk("@opentelemetry/exporter-logs-otlp-http");
    const { OTLPMetricExporter } = requireSdk("@opentelemetry/exporter-metrics-otlp-http");
    const { TelemetryGateway, MemoryTelemetryStore } = await import(pathToFileURL(join(gatewayRoot, "dist/index.js")).href);
    const brokerModule = await import(pathToFileURL(join(brokerPackage, "dist/index.js")).href);
    const { startTestBroker } = await import(pathToFileURL(join(brokerPackage, "dist/testing/index.js")).href);
    const { McpClient } = await import(pathToFileURL(requireGateway.resolve("@cyanmycelium/mcp-core")).href);
    const { StreamableHttpTransport } = await import(pathToFileURL(requireGateway.resolve("@cyanmycelium/mcp-core/node")).href);
    const { DirectTransport } = await import(pathToFileURL(requireGateway.resolve("@cyanmycelium/mcp-broker-provider")).href);
    const manifest = JSON.parse(await readFile(join(sdkRoot, "package.json"), "utf8"));
    for (const name of Object.keys(manifest.dependencies))
        report.versions[name] = JSON.parse(await readFile(join(sdkRoot, "node_modules", ...name.split("/"), "package.json"), "utf8")).version;
    for (const [label, root, entries] of [
        ["broker", brokerPackage, ["dist/index.js", "dist/testing/index.js"]],
        ["gateway", gatewayRoot, ["dist/index.js"]],
        ["sdk", sdkRoot, ["package-lock.json"]],
    ]) {
        report.versions[label === "sdk" ? "sdkFixture" : label] = JSON.parse(await readFile(join(root, "package.json"), "utf8")).version;
        for (const entry of entries)
            report.artifactHashes[label + "/" + entry] = createHash("sha256")
                .update(await readFile(join(root, entry)))
                .digest("hex");
    }
    report.versions.node = process.version;
    report.artifactHashes.validatorScript = createHash("sha256")
        .update(await readFile(fileURLToPath(import.meta.url)))
        .digest("hex");
    sdk = { api, TracerProvider, BatchSpanProcessor, OTLPTraceExporter };

    phase = "isolated-setup";
    broker = await startTestBroker({
        callers: { reader: {}, actor: {}, serviceA: {} },
        providers: { telemetry: { allowedResources: ["/tenants/**"] }, a: {}, b: {} },
        policy: {
            roles: {
                transport: { capabilities: ["mcp.tools.list", "mcp.tools.call", "broker.providers.read"] },
                tenant: { capabilities: ["telemetry.read"] },
            },
            assignments: [
                ...["reader", "actor", "serviceA"].map((name) => ({ subject: "user:" + name, role: "transport", resource: "/**" })),
                { subject: "user:reader", role: "tenant", resource: "/tenants/" + tenant },
            ],
            slotResources: { [slot.telemetry]: "/tenants", [slot.partial]: "/tenants" },
        },
        configure(builder) {
            builder
                .withProviderPrincipals([
                    { id: "telemetry", secret: secret.telemetry, allowedResources: ["/tenants/**"] },
                    { id: "a", secret: secret.providerA },
                    { id: "b", secret: secret.providerB },
                ])
                .withTelemetry({
                    brokerRequests: {
                        serviceName: "mcp-broker-official-sdk-proof",
                        serviceInstanceId: "broker-official-sdk-instance",
                        excludedSlots: [slot.telemetry, slot.partial],
                    },
                    queueCapacity: 64,
                    batchSize: 8,
                    exporter: {
                        export: (records) => {
                            assert(brokerExporter);
                            return brokerExporter.export(records);
                        },
                    },
                });
        },
    });
    const store = new MemoryTelemetryStore({ maxRecords: 1000, maxBytes: 4 * 1024 * 1024 });
    const append = store.append.bind(store);
    store.append = async (envelope) => {
        privateAbsent(envelope);
        appendPrivacyChecks++;
        return append(envelope);
    };
    gateway = new TelemetryGateway({
        store,
        receiver: {
            host: "127.0.0.1",
            port: 0,
            sources: [
                { sourceId: sdkSource, tenantId: tenant, token: secret.sdk },
                { sourceId: brokerSource, tenantId: tenant, token: secret.broker },
            ],
        },
        broker: { url: broker.wsUrl, slotName: slot.telemetry, secret: secret.telemetry, reconnectDelayMs: 50, maxReconnectDelayMs: 100 },
        events: { enabled: false },
    });
    partialGateway = new TelemetryGateway({
        storage: { maxRecords: 1, maxBytes: 1024 * 1024 },
        receiver: { host: "127.0.0.1", port: 0, sources: [{ sourceId: "official-sdk-partial-source", tenantId: tenant, token: secret.partial }] },
        broker: { url: broker.wsUrl, slotName: slot.partial, secret: secret.telemetry, reconnectDelayMs: 50, maxReconnectDelayMs: 100 },
        events: { enabled: false },
    });
    await gateway.start();
    await partialGateway.start();
    const destinations = { sdk: gateway.receiver.address, broker: gateway.receiver.address, invalid: gateway.receiver.address, partial: partialGateway.receiver.address };
    proxy = createServer((request, response) => {
        void (async () => {
            const match = /^\/(sdk|broker|invalid|partial)(\/v1\/(traces|logs|metrics))$/.exec(request.url ?? "");
            assert(match && request.method === "POST", "Only declared proof routes accepted");
            const [, origin, path, signal] = match;
            const chunks = [];
            let size = 0;
            for await (const chunk of request) {
                size += chunk.length;
                assert(size <= 1024 * 1024, "Bounded proxy payload");
                chunks.push(chunk);
            }
            const raw = Buffer.concat(chunks);
            const payload = JSON.parse(raw.toString("utf8"));
            const headers = new Headers();
            for (const [key, value] of Object.entries(request.headers))
                if (!["host", "connection", "transfer-encoding"].includes(key) && value !== undefined) headers.set(key, Array.isArray(value) ? value.join(", ") : value);
            assert.equal(headers.get("content-type")?.split(";")[0], "application/json");
            const result = await fetch(destinations[origin] + path, { method: "POST", headers, body: raw, signal: AbortSignal.timeout(2500) });
            assert.equal(result.headers.get("content-type")?.split(";")[0], "application/json", "Receiver ACK must actually declare JSON");
            const acknowledgementBytes = Buffer.from(await result.arrayBuffer());
            const acknowledgement = acknowledgementBytes.length ? JSON.parse(acknowledgementBytes.toString("utf8")) : {};
            if (measurementOpen) {
                assert(captures.length < 50, "Bounded proxy capture");
                captures.push({ origin, signal, payload });
                const rejectedField = signal === "traces" ? "rejectedSpans" : signal === "logs" ? "rejectedLogRecords" : "rejectedDataPoints";
                receipts.push({
                    origin,
                    signal,
                    status: result.status,
                    requestContentType: headers.get("content-type"),
                    responseContentType: result.headers.get("content-type"),
                    emittedRecords: countPayload(signal, payload),
                    rejectedRecords: result.status === 200 ? Number(acknowledgement.partialSuccess?.[rejectedField] ?? 0) : null,
                    hasErrorMessage: Boolean(acknowledgement.partialSuccess?.errorMessage),
                    credentialMatched: headers.get("authorization") === "Bearer " + (secret[origin] ?? secret.sdk),
                });
            }
            response.writeHead(result.status, { "content-type": result.headers.get("content-type") });
            response.end(acknowledgementBytes);
        })().catch(() => {
            providerError = new Error("Proof HTTP proxy failed");
            if (!response.headersSent) response.writeHead(502);
            response.end();
        });
    });
    await new Promise((resolve, reject) => {
        proxy.once("error", reject);
        proxy.listen(0, "127.0.0.1", resolve);
    });
    const proxyAddress = "http://127.0.0.1:" + proxy.address().port;
    const ports = [Number(new URL(broker.url).port), Number(new URL(gateway.receiver.address).port), Number(new URL(partialGateway.receiver.address).port), proxy.address().port];
    check(new Set(ports).size === 4 && ports.every((port) => ![3000, 3001].includes(port)), "four-isolated-ephemeral-loopback-listeners");
    brokerExporter = new brokerModule.OtlpHttpTraceExporter({
        endpoint: proxyAddress + "/broker/v1/traces",
        headers: { authorization: "Bearer " + secret.broker },
        timeoutMs: 2000,
    });
    await until(() => ["declared", "serving"].includes(gateway.brokerStatus().state) && ["declared", "serving"].includes(partialGateway.brokerStatus().state), "Gateways declared");
    async function client(slotName, caller) {
        const value = new McpClient(
            { name: "official-sdk-proof", version: "1" },
            new StreamableHttpTransport(broker.mcpUrl(slotName), { headers: broker.bearer(caller), enableGetStream: false }),
            4000
        );
        clients.push(value);
        await value.connect();
        return value;
    }
    observer = await client(slot.telemetry, "reader");
    partialObserver = await client(slot.partial, "reader");
    inspector = await client("_broker", "reader");
    check((await inspector.callTool("broker_info", {})).isError !== true, "new-broker-self-introspection");
    async function tool(client, name, args) {
        const reply = await client.callTool(name, args);
        assert.notEqual(reply.isError, true, name + " must succeed");
        assert(reply.structuredContent);
        return reply.structuredContent;
    }
    const queryBase = { tenantId: tenant, sourceId: sdkSource, serviceName, from: "0", to: "18446744073709551615", limit: 100 };
    async function query(signal, extra = {}) {
        const result = await tool(observer, "otel_query_" + signal, { ...queryBase, ...extra });
        assert(!result.nextCursor);
        return result.items;
    }
    async function trace(traceId) {
        return tool(observer, "otel_get_trace", { tenantId: tenant, traceId, limit: 100 });
    }
    async function visibility(label, flush, predicate) {
        const start = performance.now();
        await flush();
        const value = await until(predicate, label, 7000);
        const elapsedMs = performance.now() - start;
        assert(elapsedMs < 7000);
        latencies.push({ phase: label, flushStartToMcpVisibilityMs: Number(elapsedMs.toFixed(3)), pollingIntervalMs: 25 });
        return value;
    }
    const propagation = new W3CTraceContextPropagator();
    const inject = (context) => {
        const carrier = {};
        propagation.inject(context, carrier, api.defaultTextMapSetter);
        return carrier.traceparent;
    };
    const resource = resourceFromAttributes(
        {
            "service.name": serviceName,
            "service.namespace": "official-sdk",
            "service.instance.id": serviceInstanceId,
            "service.version": "1.0.0",
            "tenant.id": spoofTenant,
            "source.id": spoofSource,
            "validation.fixture": "official-sdk",
            "gen_ai.prompt": sensitive.prompt,
        },
        { schemaUrl }
    );
    function traceExporter(label, token, origin = "sdk") {
        return observeExporter(
            new OTLPTraceExporter({ url: proxyAddress + "/" + origin + "/v1/traces", headers: { Authorization: "Bearer " + token }, timeoutMillis: 2000, concurrencyLimit: 1 }),
            label,
            (spans) => {
                if (label === "traces")
                    for (const span of spans)
                        expectedSpans.set(span.spanContext().spanId, {
                            traceId: span.spanContext().traceId,
                            spanId: span.spanContext().spanId,
                            parentSpanId: span.parentSpanContext?.spanId,
                            name: span.name,
                            start: nano(span.startTime),
                            end: nano(span.endTime),
                            status: span.status.code,
                        });
            }
        );
    }
    function provider(exporter) {
        const result = new TracerProvider({
            resource,
            spanProcessors: [new BatchSpanProcessor({ exporter, scheduledDelayMillis: 60000, exportTimeoutMillis: 3000, maxQueueSize: 32, maxExportBatchSize: 16 })],
        });
        ownedProviders.push(result);
        return result;
    }
    traceProvider = provider(traceExporter("traces", secret.sdk));
    const tracer = traceProvider.getTracer(scopeName, scopeVersion, { schemaUrl });
    const epochSeconds = Math.floor(Date.now() / 1000) - 1;
    const parent = tracer.startSpan("official.sdk.parent", {
        startTime: [epochSeconds, 100000123],
        attributes: { "validation.fixture": "official-sdk", "gen_ai.prompt": sensitive.prompt },
    });
    const parentContext = api.trace.setSpan(api.ROOT_CONTEXT, parent);
    const parentId = parent.spanContext().spanId;
    const traceId = parent.spanContext().traceId;
    const early = tracer.startSpan(
        "official.sdk.early-child",
        {
            startTime: [epochSeconds, 200000345],
            attributes: { "validation.fixture": "official-sdk", "mcp.arguments": sensitive.arguments, "http.request.header.authorization": sensitive.authorization },
        },
        parentContext
    );
    early.end([epochSeconds, 210000567]);

    phase = "child-before-parent";
    const partialTrace = await visibility(
        "early-child-only",
        () => traceProvider.forceFlush({ timeoutMillis: 3000 }),
        async () => {
            const result = await trace(traceId);
            return result.spans.some((record) => record.payload.spanId === early.spanContext().spanId) && result;
        }
    );
    assert.deepEqual(partialTrace.missingParentSpanIds, [parentId]);
    assert.equal(partialTrace.completeness, "partial");
    assert.equal(partialTrace.spans.length, 1);
    check(!partialTrace.spans.some((record) => record.payload.spanId === parentId), "sdk-child-visible-while-parent-still-open", {
        spans: 1,
        missingParents: 1,
        completeness: "partial",
    });

    phase = "real-two-slot-chain";
    let spanA,
        forwardedA,
        forwardedB,
        bCalls = 0;
    async function connectProvider(slotName, token, handler) {
        const transport = new DirectTransport(broker.providerUrl(slotName), { secret: token });
        transports.push(transport);
        transport.onMessage = (data) => {
            void (async () => {
                const message = JSON.parse(data);
                if (!message.method || message.id === undefined) return;
                let result = {};
                if (message.method === "initialize") result = { protocolVersion: "2025-11-25", capabilities: { tools: {} }, serverInfo: { name: slotName, version: "1" } };
                if (message.method === "tools/list")
                    result = { tools: [{ name: "work", description: "Official SDK controlled chain", inputSchema: { type: "object", properties: {} } }] };
                if (message.method === "tools/call") result = await handler(message);
                transport.send(JSON.stringify({ jsonrpc: "2.0", id: message.id, result }));
            })().catch((error) => {
                providerError = error;
            });
        };
        await new Promise((resolve, reject) => {
            transport.onOpen = resolve;
            transport.onError = reject;
            transport.connect();
        });
        await until(() => broker.tunnel.getProviderInfo(slotName)?.connected, "Provider admitted");
    }
    await connectProvider(slot.b, secret.providerB, async (message) => {
        bCalls++;
        forwardedB = message.params._meta.traceparent;
        return { isError: true, content: [{ type: "text", text: sensitive.reply }] };
    });
    clientB = await client(slot.b, "serviceA");
    await connectProvider(slot.a, secret.providerA, async (message) => {
        forwardedA = message.params._meta.traceparent;
        const extracted = propagation.extract(api.ROOT_CONTEXT, { traceparent: forwardedA }, api.defaultTextMapGetter);
        spanA = tracer.startSpan("official.sdk.slot-a", { startTime: [epochSeconds, 300000789], attributes: { "validation.fixture": "official-sdk" } }, extracted);
        const childContext = api.trace.setSpan(extracted, spanA);
        const reply = await clientB.request("tools/call", { name: "work", arguments: { private: sensitive.arguments }, _meta: { traceparent: inject(childContext) } });
        spanA.setAttribute("mcp.tool.is_error", reply.isError);
        spanA.setStatus({ code: api.SpanStatusCode.ERROR });
        spanA.end([epochSeconds, 400000987]);
        return reply;
    });
    actor = await client(slot.a, "actor");
    const reply = await actor.request("tools/call", { name: "work", arguments: {}, _meta: { traceparent: inject(parentContext) } });
    check(
        reply.isError === true && bCalls === 1 && forwardedA === inject(parentContext) && forwardedB === inject(api.trace.setSpan(parentContext, spanA)),
        "authenticated-tools-call-A-really-calls-B-with-sdk-context",
        { slots: 2, callsAtB: 1, observedToolIsError: true, providerTelemetryNotifications: 0 }
    );
    const chainTrace = await visibility(
        "two-slot-chain",
        () => traceProvider.forceFlush({ timeoutMillis: 3000 }),
        async () => {
            const result = await trace(traceId);
            return (
                result.spans.filter((record) => record.payload.name === "mcp.broker.request" && attrs(record.payload.attributes)["rpc.method"] === "tools/call").length === 2 &&
                result.spans.some((record) => record.payload.spanId === spanA.spanContext().spanId) &&
                result
            );
        }
    );
    const brokerSpans = chainTrace.spans.filter((record) => record.payload.name === "mcp.broker.request");
    const brokerA = brokerSpans.find((record) => attrs(record.payload.attributes)["mcp.broker.slot"] === slot.a);
    const brokerB = brokerSpans.find((record) => attrs(record.payload.attributes)["mcp.broker.slot"] === slot.b);
    assert(brokerA && brokerB);
    assert.equal(brokerA.payload.parentSpanId, parentId);
    assert.equal(brokerB.payload.parentSpanId, spanA.spanContext().spanId);
    for (const record of [brokerA, brokerB]) {
        assert.equal(record.payload.traceId, traceId);
        assert.equal(attrs(record.payload.attributes)["mcp.broker.tool.is_error"], true);
        assert.equal(attrs(record.payload.attributes)["mcp.broker.reply.observed"], true);
    }
    assert.deepEqual(chainTrace.missingParentSpanIds, [parentId]);
    assert.equal(chainTrace.completeness, "partial");
    check(true, "both-broker-spans-correlate-with-sdk-and-retain-missing-parent", {
        controlledTraceSpans: chainTrace.spans.length,
        brokerToolSpans: 2,
        sdkChildSpans: 2,
        missingParents: 1,
    });

    phase = "logs-and-metrics";
    const logExporter = observeExporter(
        new OTLPLogExporter({ url: proxyAddress + "/sdk/v1/logs", headers: { Authorization: "Bearer " + secret.sdk }, timeoutMillis: 2000 }),
        "logs",
        (logs) => {
            for (const log of logs)
                expectedLogs.push({ time: nano(log.hrTime), observed: nano(log.hrTimeObserved), traceId: log.spanContext?.traceId, spanId: log.spanContext?.spanId });
        }
    );
    logProvider = new LoggerProvider({
        resource,
        processors: [new BatchLogRecordProcessor({ exporter: logExporter, scheduledDelayMillis: 60000, exportTimeoutMillis: 3000, maxQueueSize: 32, maxExportBatchSize: 16 })],
    });
    ownedProviders.push(logProvider);
    const logger = logProvider.getLogger(scopeName, scopeVersion, { schemaUrl });
    logger.emit({
        eventName: "official.sdk.validation",
        severityNumber: api.SeverityNumber.ERROR,
        severityText: "ERROR",
        timestamp: [epochSeconds, 500000321],
        observedTimestamp: [epochSeconds, 500000654],
        context: parentContext,
        body: sensitive.body,
        attributes: { "validation.fixture": "official-sdk", "gen_ai.prompt": sensitive.prompt, "mcp.arguments": sensitive.arguments, authorization: sensitive.authorization },
    });
    const logs = await visibility(
        "sdk-log",
        () => logProvider.forceFlush({ timeoutMillis: 3000 }),
        async () => {
            const result = await query("logs");
            return result.length === 1 && result;
        }
    );
    const log = logs[0];
    assert.equal(log.payload.timeUnixNano, expectedLogs[0].time);
    assert.equal(log.payload.observedTimeUnixNano, expectedLogs[0].observed);
    assert.equal(log.payload.timeUnixNano, nano([epochSeconds, 500000321]));
    assert.equal(log.payload.observedTimeUnixNano, nano([epochSeconds, 500000654]));
    assert.equal(log.payload.traceId, traceId);
    assert.equal(log.payload.spanId, parentId);
    assert.equal(log.payload.eventName, "official.sdk.validation");
    assert.equal(log.payload.severityNumber, 17);
    assert.equal(log.payload.body, undefined);
    check(true, "sdk-log-exact-nanoseconds-correlation-severity-and-body-redaction", {
        eventTimeExact: true,
        observedTimeExact: true,
        traceAndSpanExact: true,
        severityNumber: 17,
        bodyStored: false,
    });
    const metricExporter = observeExporter(
        new OTLPMetricExporter({ url: proxyAddress + "/sdk/v1/metrics", headers: { Authorization: "Bearer " + secret.sdk }, timeoutMillis: 2000 }),
        "metrics",
        (batch) => {
            for (const scope of batch.scopeMetrics)
                for (const metric of scope.metrics)
                    for (const point of metric.dataPoints)
                        expectedPoints.push({
                            name: metric.descriptor.name,
                            unit: metric.descriptor.unit,
                            aggregationTemporality: metric.aggregationTemporality,
                            start: nano(point.startTime),
                            end: nano(point.endTime),
                            attributes: { ...point.attributes },
                            value: structuredClone(point.value),
                        });
        }
    );
    const reader = new PeriodicExportingMetricReader({ exporter: metricExporter, exportIntervalMillis: 60000, exportTimeoutMillis: 3000 });
    meterProvider = new MeterProvider({ resource, readers: [reader] });
    ownedProviders.push(meterProvider);
    const meter = meterProvider.getMeter(scopeName, scopeVersion, { schemaUrl });
    const counter = meter.createCounter("official.sdk.counter", { unit: "1" });
    counter.add(2, { kind: "alpha", "validation.fixture": "official-sdk", "gen_ai.prompt": sensitive.prompt });
    counter.add(3, { kind: "alpha", "validation.fixture": "official-sdk", "gen_ai.prompt": sensitive.prompt });
    counter.add(7, { kind: "beta", "validation.fixture": "official-sdk", "gen_ai.prompt": sensitive.prompt });
    const histogram = meter.createHistogram("official.sdk.histogram", { unit: "ms" });
    for (const value of [1, 10, 100]) histogram.record(value, { "validation.fixture": "official-sdk", "mcp.arguments": sensitive.arguments });
    const metrics = await visibility(
        "sdk-metric-points",
        () => meterProvider.forceFlush({ timeoutMillis: 3000 }),
        async () => {
            const result = await query("metrics");
            return result.length === 3 && result;
        }
    );
    assert.equal(expectedPoints.length, 3);
    for (const expected of expectedPoints) {
        const record = metrics.find(
            (item) => item.payload.name === expected.name && attrs((item.payload.sum ?? item.payload.histogram).dataPoints[0].attributes).kind === expected.attributes.kind
        );
        assert(record);
        const point = (record.payload.sum ?? record.payload.histogram).dataPoints[0];
        assert.equal(record.payload.unit, expected.unit);
        assert.equal((record.payload.sum ?? record.payload.histogram).aggregationTemporality, expected.aggregationTemporality + 1);
        assert.equal(point.timeUnixNano, expected.end);
        assert.equal(point.startTimeUnixNano, expected.start);
        assert.equal(record.timeUnixNano, expected.end);
        if (record.payload.sum) {
            assert.equal(Number(point.asDouble ?? point.asInt), expected.value);
            assert.equal(record.payload.sum.isMonotonic, true);
        } else {
            assert.equal(Number(point.count), 3);
            assert.equal(point.sum, 111);
            assert.equal(point.min, 1);
            assert.equal(point.max, 100);
            assert.deepEqual(point.explicitBounds, expected.value.buckets.boundaries);
            assert.deepEqual(point.bucketCounts.map(Number), expected.value.buckets.counts);
        }
    }
    check(true, "sdk-counter-and-histogram-values-buckets-and-hrtime-exact", {
        instrumentMeasurements: 6,
        exportedDataPoints: 3,
        counterSeries: 2,
        histogramCount: 3,
        histogramSum: 111,
        counterUnit: "1",
        histogramUnit: "ms",
        aggregationTemporalityMatchedSdk: true,
    });

    phase = "late-parent-and-quality";
    parent.end([epochSeconds, 900000987]);
    const finalTrace = await visibility(
        "late-sdk-parent",
        () => traceProvider.forceFlush({ timeoutMillis: 3000 }),
        async () => {
            const result = await trace(traceId);
            return result.spans.some((record) => record.payload.spanId === parentId) && result;
        }
    );
    assert.deepEqual(finalTrace.missingParentSpanIds, []);
    assert.equal(finalTrace.completeness, "unknown");
    assert.equal(finalTrace.truncated, false);
    assert.equal(finalTrace.spans.length, 5);
    const sdkTraces = await query("traces");
    assert.equal(sdkTraces.length, 3);
    assert.equal(expectedSpans.size, 3);
    assert.equal(new Set(sdkTraces.map((record) => record.payload.spanId)).size, 3);
    for (const record of sdkTraces) {
        const expected = expectedSpans.get(record.payload.spanId);
        assert(expected);
        assert.equal(record.payload.traceId, expected.traceId);
        assert.equal(record.payload.name, expected.name);
        assert.equal(record.payload.startTimeUnixNano, expected.start);
        assert.equal(record.payload.endTimeUnixNano, expected.end);
        assert.equal(record.payload.parentSpanId || undefined, expected.parentSpanId);
        assert.equal(record.payload.status?.code ?? 0, expected.status);
    }
    const earlyRecord = sdkTraces.find((record) => record.payload.spanId === early.spanContext().spanId);
    const parentRecord = sdkTraces.find((record) => record.payload.spanId === parentId);
    assert.equal(earlyRecord.payload.startTimeUnixNano, nano([epochSeconds, 200000345]));
    assert.equal(earlyRecord.payload.endTimeUnixNano, nano([epochSeconds, 210000567]));
    assert.equal(parentRecord.payload.startTimeUnixNano, nano([epochSeconds, 100000123]));
    assert.equal(parentRecord.payload.endTimeUnixNano, nano([epochSeconds, 900000987]));
    check(true, "late-parent-repairs-missing-parent-without-claiming-completeness", {
        before: "partial",
        after: "unknown",
        controlledTraceSpans: 5,
        sdkSpanIdsExact: 3,
        brokerSpanIds: 2,
        sdkSpanTimesExact: true,
    });
    for (const record of [...sdkTraces, ...logs, ...metrics]) {
        assert.equal(record.tenantId, tenant);
        assert.equal(record.sourceId, sdkSource);
        const resource = attrs(record.resource.attributes);
        assert.equal(resource["service.name"], serviceName);
        assert.equal(resource["service.instance.id"], serviceInstanceId);
        assert.equal(resource["tenant.id"], spoofTenant);
        assert.equal(resource["source.id"], spoofSource);
        assert.equal(resource["validation.fixture"], "official-sdk");
        assert.equal(record.resourceSchemaUrl, schemaUrl);
        assert.equal(record.scope.name, scopeName);
        assert.equal(record.scope.version, scopeVersion);
        assert.equal(record.scopeSchemaUrl, schemaUrl);
        const contentAttributes = record.signal === "metrics" ? (record.payload.sum ?? record.payload.histogram).dataPoints[0].attributes : record.payload.attributes;
        assert.equal(attrs(contentAttributes)["validation.fixture"], "official-sdk");
        privateAbsent(record);
    }
    assert.equal(gateway.store.status(spoofTenant).records, 0);
    const deniedTenantRead = await observer.callTool("otel_query_traces", { ...queryBase, tenantId: spoofTenant });
    assert.equal(deniedTenantRead.isError, true);
    check(true, "authenticated-reader-denied-for-ungranted-tenant", { authorizedTenantRead: true, otherTenantDenied: true });
    check(appendPrivacyChecks > 0, "privacy-checked-at-store-append-and-mcp-with-trusted-token-provenance", {
        sdkRecords: 7,
        trustedTenantAndSource: true,
        spoofAttributesPreservedButNotTrusted: true,
        spoofTenantRecords: 0,
        beforeStorageChecks: appendPrivacyChecks,
    });
    const sent = JSON.stringify(captures.filter((item) => item.origin === "sdk"));
    for (const marker of Object.values(sensitive).filter((value) => value !== sensitive.reply))
        assert(sent.includes(marker), "Privacy sentinel must genuinely originate in official SDK payload");

    phase = "bad-credentials";
    const recordsBeforeInvalid = gateway.store.status(tenant).records;
    const invalidProvider = provider(traceExporter("invalid", secret.invalid, "invalid"));
    const invalidSpan = invalidProvider.getTracer(scopeName).startSpan("official.sdk.invalid-credential");
    const invalidId = invalidSpan.spanContext().spanId;
    invalidSpan.end();
    let invalidFlushRejected = false;
    try {
        await invalidProvider.forceFlush({ timeoutMillis: 3000 });
    } catch {
        invalidFlushRejected = true;
    }
    await until(() => receipts.some((item) => item.origin === "invalid" && item.status === 401), "Invalid SDK credential rejected");
    assert(exportCallbacks.some((item) => item.label === "invalid" && item.code !== 0));
    const afterInvalid = await tool(observer, "otel_query_traces", { tenantId: tenant, from: "0", to: "18446744073709551615", limit: 100 });
    assert(!afterInvalid.nextCursor);
    assert(!afterInvalid.items.some((record) => record.payload.spanId === invalidId));
    assert.equal(gateway.store.status(tenant).records, recordsBeforeInvalid);
    assert.equal(gateway.store.status(spoofTenant).records, 0);
    check(true, "official-sdk-bad-credential-rejected-without-admission", {
        httpStatus: 401,
        exporterCallbackFailed: true,
        flushRejected: invalidFlushRejected,
        admittedRecords: 0,
    });

    phase = "sdk-partial-ack";
    const partialProvider = provider(traceExporter("partial", secret.partial, "partial"));
    const partialTracer = partialProvider.getTracer(scopeName, scopeVersion);
    const partialIds = [];
    for (const name of ["official.sdk.partial-a", "official.sdk.partial-b"]) {
        const span = partialTracer.startSpan(name);
        partialIds.push(span.spanContext().spanId);
        span.end();
    }
    await partialProvider.forceFlush({ timeoutMillis: 3000 });
    const partialReceipt = await until(() => receipts.find((item) => item.origin === "partial" && item.emittedRecords === 2), "Actual SDK batch of two observed");
    assert.equal(partialReceipt.status, 200);
    assert.equal(partialReceipt.rejectedRecords, 1);
    const partialRecords = await until(async () => {
        const result = await tool(partialObserver, "otel_query_traces", { ...queryBase, sourceId: "official-sdk-partial-source" });
        assert(!result.nextCursor);
        return result.items.length === 1 && result.items;
    }, "One partial batch span admitted");
    assert(partialIds.includes(partialRecords[0].payload.spanId));
    assert(exportCallbacks.some((item) => item.label === "partial" && item.code === 0));
    check(true, "official-sdk-batch-partial-ack-is-not-whole-batch-success", {
        emittedSpans: 2,
        httpStatus: 200,
        rejectedSpans: 1,
        exporterCallbackSuccess: true,
        mcpAdmittedIds: 1,
        missingIds: 1,
    });

    phase = "final-accounting";
    await until(() => {
        const stats = broker.tunnel.getTelemetryStats();
        assert.equal(stats.exportErrors, 0);
        assert.equal(stats.rejectedByExporter, 0);
        return stats.exported === stats.accepted && stats.queued === 0;
    }, "Broker exporter drained");
    const goodReceipts = receipts.filter((item) => item.origin === "sdk");
    const emitted = Object.fromEntries(
        ["traces", "logs", "metrics"].map((signal) => [signal, goodReceipts.filter((item) => item.signal === signal).reduce((sum, item) => sum + item.emittedRecords, 0)])
    );
    assert.deepEqual(emitted, { traces: 3, logs: 1, metrics: 3 });
    for (const label of ["traces", "logs", "metrics"]) {
        const callbacks = exportCallbacks.filter((item) => item.label === label);
        assert(callbacks.length > 0);
        assert(callbacks.every((item) => item.code === 0));
    }
    assert(goodReceipts.every((item) => item.status === 200 && item.rejectedRecords === 0 && item.credentialMatched));
    assert.equal((await query("traces")).length, emitted.traces);
    assert.equal((await query("logs")).length, emitted.logs);
    assert.equal((await query("metrics")).length, emitted.metrics);
    for (const signal of ["traces", "logs", "metrics"]) {
        const all = await tool(observer, "otel_query_" + signal, { tenantId: tenant, from: "0", to: "18446744073709551615", limit: 100 });
        assert(!all.nextCursor);
        assert.equal(all.items.filter((record) => record.sourceId === sdkSource).length, emitted[signal]);
        assert(all.items.every((record) => record.sourceId === sdkSource || record.sourceId === brokerSource));
        assert.equal(all.items.filter((record) => record.sourceId === brokerSource).length, signal === "traces" ? broker.tunnel.getTelemetryStats().exported : 0);
    }
    check(true, "official-sdk-three-signal-emitted-and-mcp-received-counts-match", {
        emitted,
        received: { traces: sdkTraces.length, logs: logs.length, metricDataPoints: metrics.length },
        losses: 0,
        duplicateSdkSpanIds: 0,
        capturedEncoding: "application/json",
        measurementFrozenBeforeCleanup: true,
    });
    report.observations = {
        quality: {
            sdkEmitted: emitted,
            sdkReceived: { traces: 3, logs: 1, metrics: 3 },
            controlledTraceSpans: 5,
            missingParentsBefore: 1,
            missingParentsAfter: 0,
            completenessAfter: "unknown",
        },
        chain: {
            slots: [slot.a, slot.b],
            trace: pseudo(traceId),
            parentSpan: pseudo(parentId),
            sdkSpanA: pseudo(spanA.spanContext().spanId),
            brokerSpanA: pseudo(brokerA.payload.spanId),
            brokerSpanB: pseudo(brokerB.payload.spanId),
            observedToolIsError: true,
        },
        latencies,
        receipts,
        sdkExporterCallbacks: exportCallbacks,
        beforeStoragePrivacyChecks: appendPrivacyChecks,
        receiver: gateway.receiver.statistics(),
        partialReceiver: partialGateway.receiver.statistics(),
        memoryStorage: gateway.store.status(tenant),
    };
    measurementOpen = false;
    report.status = "PASS";
}

try {
    await main();
} catch (error) {
    report.status = "FAIL";
    let message = error instanceof Error ? error.message : String(error);
    for (const marker of [...Object.values(secret), ...Object.values(sensitive)]) message = message.replaceAll(marker, "[redacted]");
    report.failure = { phase, reason: message.slice(0, 800), diagnostic: pseudo(error instanceof Error ? error.message : String(error)) };
    process.exitCode = 1;
} finally {
    phase = "cleanup";
    try {
        await close();
        report.cleanup = "Owned SDK providers, MCP clients, providers, gateways, broker and proxy stopped";
    } catch {
        report.status = "FAIL";
        report.cleanup = "Owned fixture cleanup failed";
        process.exitCode = 1;
    }
    report.elapsedMs = Math.round(performance.now() - begin);
    report.finishedAt = new Date().toISOString();
    report.suppressedFixtureLogs = suppressedLogs;
    await save();
    clearTimeout(watchdog);
    Object.assign(console, consoles);
    process.stdout.write(
        JSON.stringify({
            status: report.status,
            checks: report.checks.length,
            elapsedMs: report.elapsedMs,
            modelInvocations: 0,
            report: "official-sdk-results.json",
            ...(report.failure ? { failure: report.failure } : {}),
        }) + "\n"
    );
}
