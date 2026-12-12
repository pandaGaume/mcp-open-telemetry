import { strict as assert } from "node:assert";
import { randomBytes, createHash, createHmac } from "node:crypto";
import { readFile, writeFile, mkdir } from "node:fs/promises";
import { createServer } from "node:net";
import { createRequire } from "node:module";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const outputDirectory = resolve(process.env.MCP_OTEL_VALIDATION_DIR ?? dirname(fileURLToPath(import.meta.url)));
const gatewayDirectory = resolve(process.env.MCP_OTEL_GATEWAY_ROOT ?? process.cwd());
const brokerRoot = resolve(process.env.MCP_OTEL_BROKER_ROOT ?? join(gatewayDirectory, "..", "mcp-broker"));
const brokerDirectory = join(brokerRoot, "node", "packages", "broker");
const requireGateway = createRequire(join(gatewayDirectory, "package.json"));
const salt = randomBytes(32);
const pseudonym = (value) => createHmac("sha256", salt).update(String(value)).digest("hex").slice(0, 20);
const reportPath = join(outputDirectory, "self-monitoring-results.json");
const TENANT = "self-monitoring-validation";
const SOURCE = "self-monitoring-broker";
const TELEMETRY_SLOT = "self-monitoring-telemetry";
const TOOL_SLOT = "self-monitoring-fixture";
const RESOURCE = "/validation/self-monitoring";
const serviceName = "mcp-broker-self-monitoring-proof";
const credentials = {
    ingestion: randomBytes(32).toString("hex"),
    telemetry: randomBytes(32).toString("hex"),
    fixture: randomBytes(32).toString("hex"),
};
const report = {
    schemaVersion: 1,
    startedAt: new Date().toISOString(),
    status: "RUNNING",
    fixtureKind: "controlled synthetic MCP tool results; real broker instrumentation and real OTLP/HTTP exports",
    modelInvocations: 0,
    deployment: "isolated authenticated loopback broker and gateway; no external services",
    versions: {},
    artifactHashes: {},
    checks: [],
    phases: {},
    observations: {},
    limitations: [
        "Working-tree broker dist, not proof that the published npm 1.16 artifact contains these features.",
        "Runtime process measurements include the embedded broker, gateway and validation harness in the same Node process.",
        "HTTP OTLP acknowledgement is telemetry admission only; tool replies are separate and do not attest a business outcome.",
        "Broker restart is within one host; gateway and memory store stay alive. This does not establish durable gateway restart recovery.",
        "No agent model, conventional OpenTelemetry SDK, production identity authority or third-party system is exercised.",
        "Only explicit isError false/true tool results are exercised. Core normalizes a missing isError field to false, so unknown outcome is not tested here.",
        "The Authority-validated provider-reported audit-result path is not exercised by this script; observed MCP tool isError fields are a separate layer.",
    ],
};
let phase = "loading";
let broker;
let gateway;
let fixture;
let inspector;
let observer;
let actor;
let traceExporter;
let receiverAddress;
let receiverPort;
let brokerPort;
let receiverStopped = false;
let receiverOutageExercised = false;
let gatewayStopped = false;
const receipts = [];
const instances = ["self-proof-instance-one", "self-proof-instance-two"];
let generation = 0;
const serviceIdsByGeneration = new Map();

function check(condition, name, evidence = {}) {
    if (!condition) {
        const error = new Error(name);
        error.proofCheck = name;
        throw error;
    }
    report.checks.push({ phase, name, status: "PASS", ...evidence });
}
async function until(predicate, label, timeout = 10000) {
    const end = Date.now() + timeout;
    while (Date.now() < end) {
        const value = await predicate();
        if (value) return value;
        await new Promise((resolve) => setTimeout(resolve, 40));
    }
    check(false, label);
}
async function unusedPort() {
    const server = createServer();
    await new Promise((resolve, reject) => {
        server.once("error", reject);
        server.listen(0, "127.0.0.1", resolve);
    });
    const port = server.address().port;
    await new Promise((resolve, reject) => server.close((error) => (error ? reject(error) : resolve())));
    assert(![3000, 3001].includes(port));
    return port;
}
const attribute = (values = []) =>
    Object.fromEntries(values.map((item) => [item.key, item.value?.stringValue ?? item.value?.boolValue ?? item.value?.intValue ?? item.value?.doubleValue]));
const query = {
    tenantId: TENANT,
    sourceId: SOURCE,
    from: "0",
    to: "18446744073709551615",
    limit: 200,
};
const requestStats = () => broker.tunnel.getBrokerRequestTelemetryStats();
const runtimeStats = () => (typeof broker.tunnel.getBrokerRuntimeTelemetryStats === "function" ? broker.tunnel.getBrokerRuntimeTelemetryStats() : null);

let McpClient, McpServerBuilder, McpBehaviorBase, StreamableHttpTransport, DirectTransport, startTestBroker, OtlpHttpTraceExporter, TelemetryGateway;
async function load() {
    const brokerModule = await import(pathToFileURL(join(brokerDirectory, "dist/index.js")).href);
    const testing = await import(pathToFileURL(join(brokerDirectory, "dist/testing/index.js")).href);
    const gatewayModule = await import(pathToFileURL(join(gatewayDirectory, "dist/index.js")).href);
    const core = await import(pathToFileURL(requireGateway.resolve("@cyanmycelium/mcp-core")).href);
    const node = await import(pathToFileURL(requireGateway.resolve("@cyanmycelium/mcp-core/node")).href);
    const provider = await import(pathToFileURL(requireGateway.resolve("@cyanmycelium/mcp-broker-provider")).href);
    ({ McpClient, McpServerBuilder, McpBehaviorBase } = core);
    ({ StreamableHttpTransport } = node);
    ({ DirectTransport } = provider);
    ({ OtlpHttpTraceExporter } = brokerModule);
    ({ startTestBroker } = testing);
    ({ TelemetryGateway } = gatewayModule);
    for (const [label, directory] of [
        ["broker", brokerDirectory],
        ["gateway", gatewayDirectory],
    ]) {
        const pkg = JSON.parse(await readFile(join(directory, "package.json"), "utf8"));
        report.versions[label] = pkg.version;
        const paths = label === "broker" ? ["dist/index.js", "dist/testing/index.js"] : ["dist/index.js"];
        for (const path of paths)
            report.artifactHashes[label + "/" + path] = createHash("sha256")
                .update(await readFile(join(directory, path)))
                .digest("hex");
    }
    report.versions.node = process.version;
    report.artifactHashes["validatorScript"] = createHash("sha256")
        .update(await readFile(fileURLToPath(import.meta.url)))
        .digest("hex");
    for (const name of ["@cyanmycelium/mcp-core", "@cyanmycelium/mcp-broker-provider"]) {
        const packagePath = join(gatewayDirectory, "node_modules", ...name.split("/"), "package.json");
        report.versions[name] = JSON.parse(await readFile(packagePath, "utf8")).version;
    }
}
async function client(slot, caller) {
    const value = new McpClient(
        { name: "self-monitoring-controlled-proof", version: "1" },
        new StreamableHttpTransport(broker.mcpUrl(slot), {
            headers: broker.bearer(caller),
            enableGetStream: false,
        }),
        4000
    );
    await value.connect();
    return value;
}
async function data(tool, args) {
    const reply = await observer.callTool(tool, args);
    assert(reply.isError !== true, tool + " failed");
    const result = reply.structuredContent;
    assert(result && typeof result === "object", tool + " lacks structured result");
    return result;
}
async function inspect() {
    inspector = await client("_broker", "inspector");
    const observations = {};
    for (const [name, args] of [
        ["broker_info", {}],
        ["broker_guide", { topic: "index" }],
        ["broker_diagnose", {}],
        ["providers_list", {}],
    ]) {
        const reply = await inspector.callTool(name, args);
        assert(reply.isError !== true, name + " refused");
        observations[name] = true;
    }
    return observations;
}
async function startBroker(port = 0) {
    generation++;
    const instance = instances[generation - 1];
    assert(instance, "Unexpected broker generation");
    broker = await startTestBroker({
        callers: { reader: {}, actor: {}, inspector: {} },
        providers: {
            telemetry: { allowedResources: [RESOURCE, "/tenants/**"] },
            fixture: {},
        },
        policy: {
            roles: {
                readerTransport: { capabilities: ["mcp.tools.list", "mcp.tools.call"] },
                tenant: { capabilities: ["telemetry.read"] },
                actorTransport: { capabilities: ["mcp.tools.list", "mcp.tools.call"] },
                inspection: {
                    capabilities: ["broker.providers.read", "mcp.tools.list", "mcp.tools.call"],
                },
            },
            assignments: [
                { subject: "user:reader", role: "readerTransport", resource: RESOURCE },
                {
                    subject: "user:reader",
                    role: "tenant",
                    resource: "/tenants/" + TENANT,
                },
                {
                    subject: "user:actor",
                    role: "actorTransport",
                    resource: "/validation/fixture",
                },
                { subject: "user:inspector", role: "inspection", resource: "/**" },
            ],
            slotResources: {
                [TELEMETRY_SLOT]: RESOURCE,
                [TOOL_SLOT]: "/validation/fixture",
            },
        },
        configure(builder) {
            builder
                .withPort(port)
                .withProviderPrincipals([
                    {
                        id: "telemetry",
                        secret: credentials.telemetry,
                        allowedResources: [RESOURCE, "/tenants/**"],
                    },
                    { id: "fixture", secret: credentials.fixture },
                ])
                .withTelemetry({
                    exporter: {
                        export: (records) => {
                            assert(traceExporter, "Trace exporter not initialized");
                            return traceExporter.export(records);
                        },
                    },
                    brokerRequests: {
                        serviceName,
                        serviceInstanceId: instance,
                        excludedSlots: [TELEMETRY_SLOT],
                    },
                    queueCapacity: 32,
                    batchSize: 8,
                })
                .withBrokerRuntimeTelemetry({
                    endpoint: receiverAddress + "/v1/metrics",
                    headers: { authorization: "Bearer " + credentials.ingestion },
                    serviceName,
                    serviceInstanceId: instance,
                    intervalMs: 200,
                    timeoutMs: 500,
                });
        },
    });
    const currentPort = Number(new URL(broker.url).port);
    assert(![3000, 3001].includes(currentPort));
    assert.notEqual(currentPort, receiverPort, "Dedicated broker and receiver ports must differ");
    if (port) assert.equal(currentPort, port);
    brokerPort = currentPort;
    assert.equal(typeof broker.tunnel.getBrokerRequestTelemetryStats, "function", "Broker dist lacks request telemetry API");
    assert.equal(typeof broker.tunnel.getBrokerRuntimeTelemetryStats, "function", "Broker dist lacks runtime telemetry API");
    assert.equal(runtimeStats().enabled, true);
    return {
        generation,
        instance: pseudonym(instance),
        introspection: await inspect(),
    };
}
async function publishFixture() {
    class ControlledBehavior extends McpBehaviorBase {
        constructor() {
            super({ domain: "controlled-proof", namespace: "fixture" });
        }
        getTools() {
            return ["fixture_success", "fixture_error"].map((name) => ({
                name,
                description: "Controlled no-model protocol fixture",
                inputSchema: {
                    type: "object",
                    properties: {},
                    additionalProperties: false,
                },
            }));
        }
        getResources() {
            return [];
        }
        getResourceTemplates() {
            return [];
        }
        async executeToolAsync(_uri, name) {
            if (name === "fixture_success")
                return {
                    content: [{ type: "text", text: "controlled success" }],
                    isError: false,
                };
            if (name === "fixture_error")
                return {
                    content: [{ type: "text", text: "controlled tool error" }],
                    isError: true,
                };
            throw new Error("Unrecognized controlled fixture tool");
        }
    }
    const transport = new DirectTransport(broker.providerUrl(TOOL_SLOT), {
        secret: credentials.fixture,
    });
    const server = new McpServerBuilder().withName(TOOL_SLOT).withTransport(transport).register(new ControlledBehavior()).build();
    await server.start();
    fixture = { transport, server };
    await until(() => broker.tunnel.getProviderInfo(TOOL_SLOT)?.connected, "fixture-provider-accepted");
    actor = await client(TOOL_SLOT, "actor");
}
async function health() {
    const response = await fetch(receiverAddress + "/health", {
        signal: AbortSignal.timeout(2000),
    });
    return response.ok;
}
async function call(name) {
    const traceId = randomBytes(16).toString("hex");
    const parentSpanId = randomBytes(8).toString("hex");
    const started = Date.now();
    const reply = await actor.request("tools/call", {
        name,
        arguments: {},
        _meta: { traceparent: "00-" + traceId + "-" + parentSpanId + "-01" },
    });
    return { traceId, parentSpanId, reply, elapsedMs: Date.now() - started };
}
async function selfSpan(result) {
    return until(async () => {
        const trace = await data("otel_get_trace", {
            tenantId: TENANT,
            traceId: result.traceId,
            limit: 20,
        });
        return trace.spans?.find((record) => record.payload?.name === "mcp.broker.request");
    }, "self-span-received");
}
function witness(record) {
    const a = attribute(record.payload.attributes);
    const resource = attribute(record.resource.attributes);
    return {
        record: pseudonym(record.id),
        trace: pseudonym(record.payload.traceId),
        span: pseudonym(record.payload.spanId),
        parent: pseudonym(record.payload.parentSpanId),
        tenant: record.tenantId,
        source: record.sourceId,
        service: pseudonym(record.serviceId),
        name: record.payload.name,
        serviceName: resource["service.name"],
        serviceInstance: pseudonym(resource["service.instance.id"]),
        method: a["rpc.method"],
        transport: a["mcp.broker.transport"],
        kind: record.payload.kind,
        scope: record.scope?.name,
        serviceNamespace: resource["service.namespace"],
        outcome: a["mcp.broker.outcome"],
        responseObserved: a["mcp.broker.reply.observed"],
        jsonRpcError: a["mcp.broker.jsonrpc.error"],
        toolIsError: a["mcp.broker.tool.is_error"] ?? "unknown",
        spanStatusCode: record.payload.status?.code,
        startTimeUnixNano: record.payload.startTimeUnixNano,
        endTimeUnixNano: record.payload.endTimeUnixNano,
    };
}
async function verifyCall(name, expected) {
    const result = await call(name);
    assert.equal(result.reply.isError, expected);
    const record = await selfSpan(result);
    const a = attribute(record.payload.attributes);
    assert.equal(record.payload.traceId, result.traceId);
    assert.equal(record.payload.parentSpanId, result.parentSpanId);
    assert.equal(a["rpc.method"], "tools/call");
    assert.equal(a["rpc.system"], "jsonrpc");
    assert(["http-session", "http-exchange"].includes(a["mcp.broker.transport"]));
    assert.equal(record.payload.kind, 2);
    assert.equal(record.scope?.name, "@cyanmycelium/mcp-broker.requests");
    assert.equal(attribute(record.resource.attributes)["service.namespace"], "mcp-broker");
    assert.equal(a["mcp.broker.outcome"], "response");
    assert.equal(a["mcp.broker.reply.observed"], true);
    assert.equal(a["mcp.broker.jsonrpc.error"], false);
    assert.equal(a["mcp.broker.tool.is_error"], expected);
    assert.equal(attribute(record.resource.attributes)["service.name"], serviceName);
    assert.equal(attribute(record.resource.attributes)["service.instance.id"], instances[generation - 1]);
    assert.equal(attribute(record.resource.attributes)["service.version"], report.versions.broker);
    if (serviceIdsByGeneration.has(generation)) {
        assert.equal(record.serviceId, serviceIdsByGeneration.get(generation));
    } else {
        serviceIdsByGeneration.set(generation, record.serviceId);
    }
    assert.equal(record.sourceId, SOURCE);
    assert.equal(record.tenantId, TENANT);
    assert(BigInt(record.payload.endTimeUnixNano) >= BigInt(record.payload.startTimeUnixNano));
    assert.equal(record.payload.status?.code, expected === true ? 2 : 1);
    check(true, name + "-response-and-self-span", {
        witness: witness(record),
        toolReply: { jsonRpcResult: true, isError: result.reply.isError },
        elapsedMs: result.elapsedMs,
    });
    return { result, record };
}
async function metricEvidence() {
    const expectedServiceId = serviceIdsByGeneration.get(generation);
    assert(expectedServiceId, "A received self-span must establish service identity first");
    const required = [
        "process.memory.usage",
        "nodejs.memory.heap.used",
        "process.cpu.user.time",
        "process.cpu.system.time",
        "nodejs.event_loop.delay.mean",
        "mcp.broker.requests.finished",
    ];
    const afterUnixNano = (BigInt(Date.now()) * 1_000_000n).toString();
    const values = {};
    await until(async () => {
        for (const name of required) {
            const page = await data("otel_query_metrics", {
                ...query,
                from: afterUnixNano,
                metricName: name,
                serviceName,
                serviceInstanceId: instances[generation - 1],
                limit: 5,
                order: "desc",
            });
            const record = page.items?.[0];
            if (record) {
                const resource = attribute(record.resource.attributes);
                assert.equal(record.serviceId, expectedServiceId);
                assert.equal(resource["service.name"], serviceName);
                assert.equal(resource["service.namespace"], "mcp-broker");
                assert.equal(resource["service.instance.id"], instances[generation - 1]);
                assert.equal(resource["service.version"], report.versions.broker);
                const point = record.payload.gauge?.dataPoints?.[0] ?? record.payload.sum?.dataPoints?.[0];
                assert(BigInt(point.timeUnixNano) >= BigInt(afterUnixNano));
                const value = point?.asDouble ?? point?.asInt;
                assert(Number.isFinite(Number(value)) && Number(value) >= 0);
                values[name] = {
                    record: pseudonym(record.id),
                    service: pseudonym(record.serviceId),
                    value,
                    unit: record.payload.unit,
                    timeUnixNano: point.timeUnixNano,
                };
            }
        }
        return required.every((name) => values[name]);
    }, "runtime-metrics-visible-through-mcp");
    check(true, "runtime-metrics-consultable-generation-" + generation, {
        afterUnixNano,
        metrics: values,
    });
    return values;
}
async function stopClientsAndFixture() {
    for (const value of [actor, observer, inspector]) if (value) await value.disconnect();
    actor = observer = inspector = undefined;
    if (fixture) {
        await fixture.server.stop();
        fixture.transport.close();
        fixture = undefined;
    }
}
async function main() {
    await load();
    phase = "initializing-receiver";
    receiverPort = await unusedPort();
    receiverAddress = "http://127.0.0.1:" + receiverPort;
    traceExporter = new OtlpHttpTraceExporter({
        endpoint: receiverAddress + "/v1/traces",
        headers: { authorization: "Bearer " + credentials.ingestion },
        timeoutMs: 500,
        fetch: async (input, init) => {
            const response = await fetch(input, init);
            const body = await response.clone().json();
            if (receipts.length < 100)
                receipts.push({
                    status: response.status,
                    rejectedSpans: body.partialSuccess?.rejectedSpans ?? "0",
                });
            return response;
        },
    });
    report.phases.firstBroker = await startBroker();
    gateway = new TelemetryGateway({
        receiver: {
            port: receiverPort,
            sources: [{ sourceId: SOURCE, tenantId: TENANT, token: credentials.ingestion }],
        },
        storage: { maxRecords: 25000, maxBytes: 64 * 1024 * 1024 },
        broker: {
            url: broker.wsUrl,
            slotName: TELEMETRY_SLOT,
            secret: credentials.telemetry,
            reconnectDelayMs: 50,
            maxReconnectDelayMs: 200,
        },
        events: { enabled: false },
    });
    await gateway.start();
    await until(() => ["declared", "serving"].includes(gateway.brokerStatus().state), "gateway-declared");
    observer = await client(TELEMETRY_SLOT, "reader");
    await publishFixture();

    phase = "responses-and-metrics";
    const success = await verifyCall("fixture_success", false);
    await verifyCall("fixture_error", true);
    await metricEvidence();
    check(
        receipts.some((receipt) => receipt.status === 200 && receipt.rejectedSpans === "0"),
        "telemetry-http-ack-distinct-from-tool-result"
    );
    report.phases.beforeOutage = {
        requests: requestStats(),
        exporter: broker.tunnel.getTelemetryStats(),
        runtime: runtimeStats(),
    };

    phase = "receiver-outage";
    const beforeErrors = broker.tunnel.getTelemetryStats().exportErrors;
    await gateway.receiver.stop();
    receiverStopped = true;
    receiverOutageExercised = true;
    const during = await call("fixture_success");
    check(during.reply.isError === false, "tool-response-survives-real-receiver-outage", { elapsedMs: during.elapsedMs });
    await until(() => broker.tunnel.getTelemetryStats().exportErrors > beforeErrors, "outage-export-failure-visible");
    const lost = await data("otel_get_trace", {
        tenantId: TENANT,
        traceId: during.traceId,
        limit: 20,
    });
    check(lost.spans.length === 0, "no-invented-observation-for-lost-outage-span");
    report.phases.receiverOutage = {
        requests: requestStats(),
        exporter: broker.tunnel.getTelemetryStats(),
        runtime: runtimeStats(),
    };
    await gateway.receiver.start();
    receiverStopped = false;
    check(await health(), "receiver-healthy-after-restart");
    await verifyCall("fixture_success", false);
    await metricEvidence();
    const noReplay = await data("otel_get_trace", {
        tenantId: TENANT,
        traceId: during.traceId,
        limit: 20,
    });
    check(noReplay.spans.length === 0, "outage-loss-not-misrepresented-as-replayed");

    phase = "broker-restart";
    const originalStore = gateway.store;
    const attemptsBefore = gateway.brokerStatus().attempts;
    const originalRecordId = success.record.id;
    await stopClientsAndFixture();
    await broker.stop();
    broker = undefined;
    check(await health(), "receiver-healthy-while-broker-is-stopped");
    const localTrace = await originalStore.getTrace(TENANT, success.result.traceId, 20);
    check(
        localTrace.spans.some((record) => record.id === originalRecordId),
        "gateway-memory-retains-observation-during-broker-outage"
    );
    report.phases.secondBroker = await startBroker(brokerPort);
    await until(
        () => gateway.brokerStatus().attempts > attemptsBefore && ["declared", "serving"].includes(gateway.brokerStatus().state),
        "gateway-republished-after-broker-restart"
    );
    observer = await client(TELEMETRY_SLOT, "reader");
    await publishFixture();
    const retained = await data("otel_get_trace", {
        tenantId: TENANT,
        traceId: success.result.traceId,
        limit: 20,
    });
    check(retained.spans.some((record) => record.id === originalRecordId) && gateway.store === originalStore, "same-original-record-readable-through-restarted-broker", {
        originalRecord: pseudonym(originalRecordId),
        sameGatewayStore: true,
    });
    await verifyCall("fixture_success", false);
    await metricEvidence();
    report.phases.afterBrokerRestart = {
        requests: requestStats(),
        exporter: broker.tunnel.getTelemetryStats(),
        runtime: runtimeStats(),
    };
    report.observations.httpTraceReceipts = receipts;
    report.observations.receiver = gateway.receiver.statistics();
    report.observations.store = {
        ...gateway.store.status(TENANT),
        acknowledgement: gateway.store.status(TENANT).acknowledgement,
    };
    report.status = "PASS";
}
try {
    await main();
} catch (error) {
    report.status = "FAIL";
    report.failure = {
        phase,
        category: typeof error?.name === "string" ? error.name : "UnknownError",
        check: typeof error?.proofCheck === "string" ? error.proofCheck : "unclassified-validation-failure",
    };
    process.exitCode = 1;
} finally {
    const cleanupFailures = [];
    try {
        await stopClientsAndFixture();
    } catch {
        cleanupFailures.push("clients-or-provider");
    }
    if (broker) {
        try {
            await broker.stop();
            report.cleanupBrokerRequestStats = requestStats();
            report.cleanupRuntimeStats = runtimeStats();
            check(
                report.cleanupBrokerRequestStats.active === 0 &&
                    report.cleanupBrokerRequestStats.activeStreams === 0 &&
                    report.cleanupRuntimeStats.inFlight === false &&
                    broker.tunnel.getTelemetryStats().queued === 0,
                "broker-request-handles-cleaned-up"
            );
        } catch {
            cleanupFailures.push("broker");
        }
    }
    if (gateway) {
        try {
            await gateway.stop();
            gatewayStopped = true;
            receiverStopped = true;
        } catch {
            cleanupFailures.push("gateway");
        }
        report.cleanup = {
            gatewayStopped,
            receiverActiveRequests: gateway.receiver.statistics().activeRequests,
            pendingNotifications: gateway.eventsStatus().streams?.pendingNotifications ?? 0,
            receiverOutageExercised,
            receiverStopped,
        };
        if (!gatewayStopped || report.cleanup.receiverActiveRequests !== 0 || report.cleanup.pendingNotifications !== 0) {
            cleanupFailures.push("gateway-pending-work");
        }
    }
    if (cleanupFailures.length) {
        report.status = "FAIL";
        report.cleanupFailures = cleanupFailures;
        process.exitCode = 1;
    }
    report.completedAt = new Date().toISOString();
    await mkdir(outputDirectory, { recursive: true });
    const serialized = JSON.stringify(report, null, 2);
    assert(!serialized.includes(credentials.ingestion) && !serialized.includes(credentials.telemetry) && !serialized.includes(credentials.fixture));
    await writeFile(reportPath, serialized + "\n", "utf8");
    console.log(
        JSON.stringify({
            status: report.status,
            checks: report.checks.length,
            reportPath,
            ...(report.failure ? { failure: report.failure } : {}),
        })
    );
}
