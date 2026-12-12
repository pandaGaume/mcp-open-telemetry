import assert from "node:assert/strict";
import { randomBytes, createHash, createHmac } from "node:crypto";
import { readFile, writeFile, mkdir } from "node:fs/promises";
import { createRequire } from "node:module";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

// Built local packages only. No package installation, native agent or model call.
const gatewayRoot = resolve(process.env.MCP_OTEL_GATEWAY_ROOT ?? process.cwd());
const brokerRoot = resolve(process.env.MCP_OTEL_BROKER_ROOT ?? join(gatewayRoot, "..", "mcp-broker"));
const brokerPackage = join(brokerRoot, "node", "packages", "broker");
const outputDirectory = resolve(process.env.MCP_OTEL_VALIDATION_DIR ?? dirname(fileURLToPath(import.meta.url)));
const reportPath = join(outputDirectory, "audit-result-results.json");
const requireGateway = createRequire(join(gatewayRoot, "package.json"));
const salt = randomBytes(32);
const pseudonym = (value) => createHmac("sha256", salt).update(String(value)).digest("hex").slice(0, 20);
const random = () => randomBytes(24).toString("hex");
const secrets = { ingestion: random(), telemetry: random(), owner: random(), impostor: random() };
const markers = {
    actor: "actor-" + random(),
    reader: "reader-" + random(),
    subject: "service:private-" + random(),
    arguments: "private-arguments-" + random(),
    reply: "private-reply-" + random(),
    nativeStatus: "private-status-" + random(),
    errorCode: "private-error-" + random(),
};
const tenant = "audit-result-proof";
const source = "audit-result-broker";
const slots = { telemetry: "audit-result-telemetry", owner: "audit-result-owner", impostor: "audit-result-impostor" };
const resource = "/audit-result";
const serviceName = "mcp-broker-audit-result-proof";
const serviceInstanceId = "audit-result-isolated-instance";
const traceId = randomBytes(16).toString("hex");
const parentSpanId = randomBytes(8).toString("hex");
const correlationId = "audit-result-correlation-" + random();
const started = performance.now();
const report = {
    schemaVersion: 1,
    startedAt: new Date().toISOString(),
    status: "RUNNING",
    fixtureKind: "one synthetic MCP call and validated provider-reported result; real broker, OTLP/HTTP JSON receiver and authorized MCP reads",
    modelInvocations: 0,
    deadlineMs: 45000,
    versions: {},
    artifactHashes: {},
    checks: [],
    observations: {},
    limitations: [
        "Uses current local built working-tree packages, not published npm artifacts.",
        "Provider-reported failure is authenticated and decision-matched, not independent verification of the business operation.",
        "HTTP 200 and exporter accepted counts establish telemetry admission only. A successful MCP reply is separate from the reported business outcome.",
        "Synthetic fixture only; no native agent, model, external system, restart, durability or process-metric claim.",
    ],
};
let broker, gateway, actor, observer, inspector, exporter;
let decision, providerError;
const transports = [];
const receiptHistory = [];
const rawExports = [];
const originalConsole = Object.fromEntries(["log", "info", "warn", "error"].map((name) => [name, console[name]]));
const suppressedLogs = { log: 0, info: 0, warn: 0, error: 0 };
// Authority audit logs can contain the private sentinels deliberately supplied below.
for (const name of Object.keys(originalConsole)) console[name] = () => suppressedLogs[name]++;
let phase = "loading";
let finished = false;
const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
function check(condition, name, evidence = {}) {
    assert(condition, name);
    report.checks.push({ name, phase, status: "PASS", ...evidence });
}
async function until(predicate, label, timeoutMs = 6000) {
    const end = performance.now() + timeoutMs;
    while (performance.now() < end) {
        if (providerError) throw new Error("Controlled provider failed");
        const value = await predicate();
        if (value) return value;
        await pause(30);
    }
    throw new Error(label);
}
const attributes = (values = []) => Object.fromEntries(values.map(({ key, value }) => [key, value?.stringValue ?? value?.boolValue ?? value?.intValue ?? value?.doubleValue]));
async function close() {
    for (const client of [actor, observer, inspector]) client?.disconnect();
    for (const transport of transports) transport.close();
    await gateway?.stop();
    await broker?.stop();
}
async function save() {
    await mkdir(outputDirectory, { recursive: true });
    await writeFile(reportPath, JSON.stringify(report, null, 2) + "\n", "utf8");
}
const watchdog = setTimeout(async () => {
    if (finished) return;
    report.status = "FAIL";
    report.failure = { phase, reason: "Global 45 s deadline exceeded" };
    report.elapsedMs = Math.round(performance.now() - started);
    try {
        await save();
    } finally {
        process.exit(1);
    }
}, report.deadlineMs);

async function main() {
    const brokerModule = await import(pathToFileURL(join(brokerPackage, "dist/index.js")).href);
    const { startTestBroker } = await import(pathToFileURL(join(brokerPackage, "dist/testing/index.js")).href);
    const { TelemetryGateway } = await import(pathToFileURL(join(gatewayRoot, "dist/index.js")).href);
    const { McpClient } = await import(pathToFileURL(requireGateway.resolve("@cyanmycelium/mcp-core")).href);
    const { StreamableHttpTransport } = await import(pathToFileURL(requireGateway.resolve("@cyanmycelium/mcp-core/node")).href);
    const { DirectTransport } = await import(pathToFileURL(requireGateway.resolve("@cyanmycelium/mcp-broker-provider")).href);
    for (const [label, directory, entrypoints] of [
        ["broker", brokerPackage, ["dist/index.js", "dist/testing/index.js"]],
        ["gateway", gatewayRoot, ["dist/index.js"]],
    ]) {
        report.versions[label] = JSON.parse(await readFile(join(directory, "package.json"), "utf8")).version;
        for (const path of entrypoints)
            report.artifactHashes[label + "/" + path] = createHash("sha256")
                .update(await readFile(join(directory, path)))
                .digest("hex");
    }
    report.versions.node = process.version;
    report.artifactHashes.validatorScript = createHash("sha256")
        .update(await readFile(fileURLToPath(import.meta.url)))
        .digest("hex");

    phase = "isolated-setup";
    broker = await startTestBroker({
        callers: { [markers.actor]: {}, [markers.reader]: {} },
        providers: {
            owner: { subjects: [markers.subject], allowedResources: [resource + "/**"] },
            impostor: { allowedResources: ["/other/**"] },
            telemetry: { allowedResources: ["/tenants/**"] },
        },
        policy: {
            roles: {
                call: { capabilities: ["mcp.tools.list", "mcp.tools.call", "device.observe"] },
                read: { capabilities: ["mcp.tools.list", "mcp.tools.call", "telemetry.read", "broker.providers.read"] },
            },
            assignments: [
                { subject: "user:" + markers.actor, role: "call", resource: "/**" },
                { subject: "user:" + markers.reader, role: "read", resource: "/**" },
            ],
            slotResources: { [slots.owner]: resource + "/provider", [slots.telemetry]: "/tenants", [slots.impostor]: "/other/provider" },
        },
        configure(builder) {
            builder
                .withProviderPrincipals([
                    { id: "owner", secret: secrets.owner, subjects: [markers.subject], allowedResources: [resource + "/**"] },
                    { id: "impostor", secret: secrets.impostor, allowedResources: ["/other/**"] },
                    { id: "telemetry", secret: secrets.telemetry, allowedResources: ["/tenants/**"] },
                ])
                .withTelemetry({
                    brokerRequests: { serviceName, serviceInstanceId, excludedSlots: [slots.telemetry] },
                    queueCapacity: 32,
                    batchSize: 8,
                    exporter: {
                        export: (records) => {
                            assert(exporter, "Exporter must exist before observed requests");
                            return exporter.export(records);
                        },
                    },
                });
        },
    });
    check(![3000, 3001].includes(Number(new URL(broker.url).port)), "broker-uses-dedicated-ephemeral-loopback-port");
    gateway = new TelemetryGateway({
        receiver: { host: "127.0.0.1", port: 0, sources: [{ sourceId: source, tenantId: tenant, token: secrets.ingestion }] },
        storage: { maxRecords: 1000, maxBytes: 2 * 1024 * 1024 },
        broker: { url: broker.wsUrl, slotName: slots.telemetry, secret: secrets.telemetry, reconnectDelayMs: 50, maxReconnectDelayMs: 100 },
        events: { enabled: false },
    });
    await gateway.start();
    assert(gateway.receiver.address, "Receiver must be listening");
    const receiverPort = Number(new URL(gateway.receiver.address).port);
    check(![3000, 3001, Number(new URL(broker.url).port)].includes(receiverPort), "receiver-uses-distinct-ephemeral-loopback-port");
    exporter = new brokerModule.OtlpHttpTraceExporter({
        endpoint: "http://127.0.0.1:" + receiverPort + "/v1/traces",
        headers: { authorization: "Bearer " + secrets.ingestion },
        timeoutMs: 1000,
        fetch: async (input, init) => {
            assert.equal(new Headers(init.headers).get("content-type"), "application/json");
            assert.equal(typeof init.body, "string");
            assert(rawExports.length < 20, "Bounded proof export capture");
            rawExports.push(init.body);
            const request = JSON.parse(init.body);
            const count = request.resourceSpans.reduce(
                (sum, resourceSpan) => sum + resourceSpan.scopeSpans.reduce((subtotal, scopeSpan) => subtotal + scopeSpan.spans.length, 0),
                0
            );
            const response = await fetch(input, init);
            const body = await response.clone().text();
            const acknowledgement = body ? JSON.parse(body) : {};
            receiptHistory.push({ status: response.status, records: count, rejectedSpans: Number(acknowledgement.partialSuccess?.rejectedSpans ?? 0) });
            return response;
        },
    });
    await until(() => ["declared", "serving"].includes(gateway.brokerStatus().state), "Gateway declaration ready");
    async function client(slot, caller, extraHeaders = {}) {
        const value = new McpClient(
            { name: "audit-result-controlled-proof", version: "1" },
            new StreamableHttpTransport(broker.mcpUrl(slot), { headers: { ...broker.bearer(caller), ...extraHeaders }, enableGetStream: false }),
            3000
        );
        await value.connect();
        return value;
    }
    observer = await client(slots.telemetry, markers.reader);
    inspector = await client("_broker", markers.reader);
    const info = await inspector.callTool("broker_info", {});
    check(info.isError !== true, "new-broker-self-introspection-accessible");
    async function queryTrace() {
        const reply = await observer.callTool("otel_get_trace", { tenantId: tenant, traceId, limit: 20 });
        assert.notEqual(reply.isError, true);
        assert(reply.structuredContent && Array.isArray(reply.structuredContent.spans), "Structured MCP trace response");
        return reply.structuredContent.spans;
    }
    async function queryAllSpans() {
        const reply = await observer.callTool("otel_query_traces", {
            tenantId: tenant,
            sourceId: source,
            serviceName,
            serviceInstanceId,
            from: "0",
            to: "18446744073709551615",
            limit: 100,
        });
        assert.notEqual(reply.isError, true);
        assert(Array.isArray(reply.structuredContent?.items), "Structured MCP trace query response");
        assert(!reply.structuredContent.nextCursor, "Whole isolated proof fits in a single bounded page");
        return reply.structuredContent.items;
    }
    async function drainExporter() {
        await until(() => {
            const stats = broker.tunnel.getTelemetryStats();
            assert.equal(stats.exportErrors, 0);
            assert.equal(stats.rejectedByExporter, 0);
            return stats.queued === 0 && stats.exported === stats.accepted;
        }, "All queued and in-flight telemetry acknowledged");
    }
    async function connectProvider(slot, identity) {
        const transport = new DirectTransport(broker.providerUrl(slot), { secret: secrets[identity], brokerRequestTimeoutMs: 2000 });
        transports.push(transport);
        transport.onMessage = (data) => {
            void (async () => {
                const message = JSON.parse(data);
                if (!message.method || message.id === undefined) return;
                let result = {};
                if (message.method === "initialize")
                    result = { protocolVersion: "2025-11-25", capabilities: { tools: {} }, serverInfo: { name: "audit-result-fixture", version: "1" } };
                if (message.method === "tools/list")
                    result = { tools: [{ name: "observe", description: "Synthetic result proof", inputSchema: { type: "object", properties: {} } }] };
                if (message.method === "tools/call") {
                    const caller = message.params?._meta?.["io.cyanmycelium/caller"];
                    assert(caller?.ref, "Declared provider receives caller reference");
                    const answer = await transport.broker.authorize({
                        principal: { type: "caller-ref", ref: caller.ref },
                        checks: [{ capability: "device.observe", resource: "device:" + resource + "/item", resourcePath: resource + "/item" }],
                    });
                    decision = answer.decisions[0];
                    assert.equal(decision?.allowed, true);
                    result = { isError: false, content: [{ type: "text", text: markers.reply }] };
                }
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
        await until(() => broker.tunnel.getProviderInfo(slot)?.connected, "Provider admitted");
        return transport;
    }
    const owner = await connectProvider(slots.owner, "owner");
    const impostor = await connectProvider(slots.impostor, "impostor");
    await owner.broker.declare({ version: "1", domain: "device", namespace: { resource }, capabilities: ["device.observe"], resultsRequired: ["device.observe"] });
    actor = await client(slots.owner, markers.actor, { "x-correlation-id": correlationId });

    phase = "reply-and-telemetry-ack-before-report";
    const reply = await actor.request("tools/call", {
        name: "observe",
        arguments: { private: markers.arguments },
        _meta: { traceparent: "00-" + traceId + "-" + parentSpanId + "-01" },
    });
    check(reply.isError === false && reply.content?.[0]?.text === markers.reply && decision?.allowed, "successful-mcp-reply-and-allow-decision-observed");
    let records = await until(async () => {
        const result = await queryTrace();
        return result.some((item) => item.payload?.name === "mcp.broker.request") && result;
    }, "Reply span readable through MCP");
    const request = records.find((item) => item.payload.name === "mcp.broker.request");
    assert.equal(attributes(request.payload.attributes)["mcp.broker.tool.is_error"], false);
    assert.equal(attributes(request.payload.attributes)["mcp.broker.reply.observed"], true);
    assert.equal(request.payload.parentSpanId, parentSpanId);
    assert.equal(records.filter((item) => item.payload.name === "mcp.broker.audit.result").length, 0);
    await until(() => receiptHistory.some((item) => item.status === 200 && item.rejectedSpans === 0), "Successful telemetry ACK observed");
    check(broker.tunnel.getAuthorityInfo().results.reported === 0, "reply-and-http-ack-do-not-create-declared-business-result", {
        replyIsError: false,
        resultSpans: 0,
        reportedResults: 0,
    });

    phase = "wrong-provider";
    const before = broker.tunnel.getAuthorityInfo().results;
    impostor.broker.reportResult({ decisionId: decision.decisionId, result: "success", nativeStatus: markers.nativeStatus, errorCode: markers.errorCode });
    await until(() => broker.tunnel.getAuthorityInfo().results.unmatched === before.unmatched + 1, "Wrong provider report rejected");
    await drainExporter();
    records = await queryAllSpans();
    check(
        records.filter((item) => item.payload.name === "mcp.broker.audit.result").length === 0 && broker.tunnel.getAuthorityInfo().results.reported === 0,
        "authenticated-wrong-provider-cannot-create-result-span",
        { unmatchedDelta: 1, resultSpans: 0 }
    );

    phase = "validated-owner-result";
    owner.broker.reportResult({ decisionId: decision.decisionId, result: "failure", nativeStatus: markers.nativeStatus, errorCode: markers.errorCode });
    records = await until(async () => {
        const result = await queryTrace();
        return result.some((item) => item.payload.name === "mcp.broker.audit.result") && result;
    }, "Validated result span readable through MCP");
    const results = records.filter((item) => item.payload.name === "mcp.broker.audit.result");
    assert.equal(results.length, 1);
    const result = results[0];
    const values = attributes(result.payload.attributes);
    assert.equal(values["mcp.broker.report.outcome"], "failure");
    assert.equal(values["mcp.broker.report.evidence"], "provider-reported");
    assert.equal(values["mcp.broker.decision_id"], decision.decisionId);
    assert.equal(values["mcp.broker.correlation_id"], correlationId);
    assert.equal(values["mcp.broker.slot"], slots.owner);
    assert.equal(result.payload.traceId, traceId);
    assert(!result.payload.parentSpanId, "Audit result must not fabricate a parent");
    assert.equal(result.payload.kind, 1);
    assert.equal(result.payload.status?.code ?? 0, 0);
    assert.equal(result.payload.startTimeUnixNano, result.payload.endTimeUnixNano);
    assert.equal(result.serviceId, request.serviceId);
    assert.equal(result.tenantId, tenant);
    assert.equal(result.sourceId, source);
    assert.equal(result.scope.name, "@cyanmycelium/mcp-broker.requests");
    const identity = attributes(result.resource.attributes);
    assert.equal(identity["service.name"], serviceName);
    assert.equal(identity["service.instance.id"], serviceInstanceId);
    assert.equal(identity["service.namespace"], "mcp-broker");
    assert.equal(identity["service.version"], report.versions.broker);
    check(true, "validated-provider-failure-is-distinct-from-successful-mcp-reply", {
        toolReplyIsError: false,
        declaredOutcome: values["mcp.broker.report.outcome"],
        evidence: values["mcp.broker.report.evidence"],
        spanStatusCode: result.payload.status?.code ?? 0,
        resultSpanCount: 1,
        sharedTrace: true,
        sharedService: true,
        fabricatedParent: false,
    });

    phase = "duplicate";
    owner.broker.reportResult({ decisionId: decision.decisionId, result: "success" });
    await until(() => broker.tunnel.getAuthorityInfo().results.unmatched === before.unmatched + 2, "Duplicate result rejected");
    // A normal request behind the duplicate is a public FIFO processing barrier.
    await owner.broker.declare({ version: "1", domain: "device", namespace: { resource }, capabilities: ["device.observe"], resultsRequired: ["device.observe"] });
    await drainExporter();
    records = await queryAllSpans();
    const finalResults = records.filter((item) => item.payload.name === "mcp.broker.audit.result");
    check(
        finalResults.length === 1 && finalResults[0].id === result.id && broker.tunnel.getAuthorityInfo().results.reported === 1,
        "duplicate-does-not-rewrite-or-add-result-span",
        { unmatchedDelta: 2, reportedResults: 1, resultSpans: 1 }
    );

    phase = "privacy-and-ack";
    const captured = rawExports.join("\n") + JSON.stringify(records);
    for (const forbidden of [...Object.values(secrets), ...Object.values(markers), "subjectIds", "nativeStatus", "errorCode"])
        assert(!captured.includes(forbidden), "Private sentinel or field leaked into telemetry");
    const allowed = ["mcp.broker.slot", "mcp.broker.decision_id", "mcp.broker.report.outcome", "mcp.broker.report.evidence", "mcp.broker.correlation_id"];
    assert.deepEqual(Object.keys(values).sort(), allowed.sort());
    check(true, "result-attribute-allowlist-and-private-content-exclusion", {
        argumentReplySubjectAndCredentialSentinelsAbsent: true,
        nativeStatusAndErrorCodeAbsent: true,
        resultAttributeCount: Object.keys(values).length,
    });
    await drainExporter();
    const stats = broker.tunnel.getTelemetryStats();
    assert.equal(stats.exported, records.length);
    assert.equal(stats.rejectedByExporter, 0);
    assert.equal(stats.exportErrors, 0);
    for (const key of ["droppedInvalid", "droppedOversize", "droppedQueueFull", "droppedExporter"]) assert.equal(stats[key], 0);
    assert(receiptHistory.every((item) => item.status === 200 && item.rejectedSpans === 0));
    check(true, "real-otlp-json-admission-accounted-separately", {
        batches: receiptHistory.length,
        httpStatus: 200,
        rejectedSpans: 0,
        exportedSpans: stats.exported,
        declaredResults: broker.tunnel.getAuthorityInfo().results.reported,
    });
    report.observations = {
        authority: broker.tunnel.getAuthorityInfo().results,
        telemetry: stats,
        trace: pseudonym(traceId),
        requestSpan: pseudonym(request.payload.spanId),
        resultSpan: pseudonym(result.payload.spanId),
        decision: pseudonym(decision.decisionId),
        correlation: pseudonym(correlationId),
        otlpReceipts: receiptHistory,
        receiver: gateway.receiver.statistics(),
        storage: gateway.store.status(tenant),
    };
    check(request.payload.spanId !== result.payload.spanId, "request-and-report-remain-separate-span-records");
    report.status = "PASS";
}

try {
    await main();
} catch (error) {
    report.status = "FAIL";
    let message = error instanceof Error ? error.message : String(error);
    for (const value of [...Object.values(secrets), ...Object.values(markers), traceId, parentSpanId, correlationId, decision?.decisionId].filter(Boolean))
        message = message.replaceAll(value, "[redacted]");
    report.failure = {
        phase,
        reason: error instanceof assert.AssertionError ? "Assertion failed: " + (error.operator ?? "check") : "Controlled validation step failed",
        message: message.slice(0, 600),
        diagnostic: pseudonym(error instanceof Error ? error.message : String(error)),
    };
    process.exitCode = 1;
} finally {
    phase = "cleanup";
    try {
        await close();
    } catch {
        report.status = "FAIL";
        report.cleanup = "Owned fixture cleanup failed";
        process.exitCode = 1;
    }
    report.finishedAt = new Date().toISOString();
    report.suppressedFixtureLogs = suppressedLogs;
    report.elapsedMs = Math.round(performance.now() - started);
    await save();
    finished = true;
    clearTimeout(watchdog);
    Object.assign(console, originalConsole);
    process.stdout.write(
        JSON.stringify({
            status: report.status,
            checks: report.checks.length,
            elapsedMs: report.elapsedMs,
            modelInvocations: 0,
            report: "audit-result-results.json",
            ...(report.failure ? { failure: report.failure } : {}),
        }) + "\n"
    );
}
