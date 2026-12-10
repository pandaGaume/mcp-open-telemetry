import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import { McpBehaviorBase, McpClient, McpEventLog, McpEventsClient, McpEventsExtension, McpServerBuilder, McpToolResults } from "@cyanmycelium/mcp-core";
import { StreamableHttpTransport } from "@cyanmycelium/mcp-core/node";
import { DirectTransport } from "@cyanmycelium/mcp-broker-provider";
import { startTestBroker } from "@cyanmycelium/mcp-broker/testing";
import { TelemetryGateway, TELEMETRY_DECLARATION, createBrokerTelemetryGuard, createTelemetryBehavior, telemetryTenantId } from "../dist/index.js";
import { encodeExportRequest } from "../dist/protocol/index.js";

const EVENT = "telemetry.observations.available";
const SOURCE = "telemetry-events-proof";
const DESTINATION = "event-destination-proof";
const LIMITS = Object.freeze({ eventCapacity: 4, payloadBytes: 2048, pollEvents: 2, streamMs: 3000, simultaneousStreams: 2, pendingNotifications: 8, requestMs: 2000 });
const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const report = {
    capturedAt: new Date().toISOString(),
    provenance: "Synthetic protocol data accepted by the real gateway; this is not a native agent telemetry capture",
    extension: "io.modelcontextprotocol/events",
    extensionStage: "Beta, SEP-3415",
    protocol: "2026-07-28",
    eventName: EVENT,
    primaryDelivery: "events/stream -> notifications/events/event over authenticated broker Streamable HTTP",
    packageVersions: Object.fromEntries(
        await Promise.all(
            ["mcp-core", "mcp-broker", "mcp-broker-provider"].map(async (name) => [
                name,
                JSON.parse(await readFile(new URL(`../node_modules/@cyanmycelium/${name}/package.json`, import.meta.url), "utf8")).version,
            ])
        )
    ),
    additionalWorkstationBinary: false,
    productRuntimeChanged: false,
    nativeAgentInvocation: false,
    limits: LIMITS,
    checks: {},
    limitations: [
        "The event says accepted observations are available. It does not infer a live agent state, completion, offline status or missing lifecycle event.",
        "This bounded proof-of-concept wraps existing Core Events in the validation harness; the production gateway does not advertise an event feature yet.",
        "The event log is volatile and count bounded, without durable replay. Reconnection after process restart and backpressure under a slow consumer are not validated.",
        "Core decimal cursors are not tenant-bound or epoch-bound. Their shared head can reveal aggregate activity metadata. This proof establishes tenant payload isolation, not production metadata isolation.",
        "Within-instance push backlog catch-up is tested only for the four retained events. Disconnecting during backlog delivery, durable replay and cursor reuse after restart remain unvalidated.",
        "Every poll/stream and each delivered notification is reauthorized using the still-pending broker caller reference. Actual broker policy hot-reload/revocation is not exercised.",
    ],
};
const pass = (name, evidence) => {
    report.checks[name] = { status: "PASS", evidence };
};
const errorReply = (id, code, message) => ({ jsonrpc: "2.0", id, error: { code, message } });
const bounded = (value) => assert.ok(Buffer.byteLength(JSON.stringify(value), "utf8") <= LIMITS.payloadBytes, "Proof event exceeds payload bound");
async function until(predicate, label, timeout = LIMITS.requestMs) {
    const deadline = Date.now() + timeout;
    while (!predicate()) {
        if (Date.now() >= deadline) throw new Error(`Proof timeout: ${label}`);
        await delay(10);
    }
}
function toolData(result) {
    assert.notEqual(result.isError, true);
    return result.structuredContent ?? JSON.parse(result.content.find((item) => item.type === "text").text);
}
async function refused(operation, allowedCodes) {
    try {
        await operation();
    } catch (error) {
        assert.ok(allowedCodes.includes(error.code), "Expected a specific authorization or parameter refusal");
        return error.code;
    }
    throw new Error("An unauthorized or malformed request was accepted");
}

class DestinationBehavior extends McpBehaviorBase {
    constructor(observations) {
        super({ domain: "event-proof", namespace: "destination", name: "event destination proof" });
        this.observations = observations;
    }
    getResources() {
        return [];
    }
    getResourceTemplates() {
        return [];
    }
    getTools() {
        return [
            {
                name: "proof_last_observation",
                description: "Read the bounded synthetic observation actually received by this provider's independent MCP client.",
                inputSchema: { type: "object", properties: {}, additionalProperties: false },
            },
        ];
    }
    async executeToolAsync() {
        return McpToolResults.json({ receivedCount: this.observations.length, last: this.observations.at(-1)?.data ?? null });
    }
}

function guardedEvents(extension, guard, log, metrics) {
    const argsOf = (req) => {
        const args = req.params?.arguments;
        if (!args || typeof args !== "object" || Array.isArray(args) || Object.keys(args).length !== 1 || typeof args.tenantId !== "string")
            throw new TypeError("Exactly one tenantId is required");
        return { tenantId: telemetryTenantId(args.tenantId) };
    };
    const methods = { ...extension.methods };
    for (const method of ["events/poll", "events/stream"]) {
        methods[method] = async (req, ctx) => {
            let args;
            try {
                args = argsOf(req);
            } catch {
                return errorReply(req.id, -32602, "Invalid bounded tenant arguments");
            }
            const authorize = async () => {
                metrics.authorizationChecks++;
                await guard(args.tenantId, ctx);
            };
            try {
                await authorize();
            } catch {
                metrics.deniedRequests++;
                return errorReply(req.id, -32024, "Event access denied by tenant policy");
            }
            const cursor = req.params?.cursor;
            if (cursor != null && (typeof cursor !== "string" || !/^\d{1,15}$/.test(cursor) || !Number.isSafeInteger(Number(cursor)) || Number(cursor) > log.head))
                return errorReply(req.id, -32602, "Cursor is invalid for this volatile proof instance");
            const requested = req.params?.maxEvents ?? LIMITS.pollEvents;
            if (!Number.isInteger(requested) || requested < 1 || requested > LIMITS.pollEvents) return errorReply(req.id, -32602, "Poll/backlog result bound exceeded");
            const request = { ...req, params: { ...req.params, arguments: args, maxEvents: requested } };
            if (method === "events/poll") return extension.methods[method](request, ctx);
            if (req.params?.maxEvents !== undefined) return errorReply(req.id, -32602, "maxEvents is a poll-only parameter");
            delete request.params.maxEvents;
            if (metrics.activeStreams >= LIMITS.simultaneousStreams) return errorReply(req.id, -32025, "Bounded proof stream capacity reached");
            metrics.activeStreams++;
            metrics.maximumActiveStreams = Math.max(metrics.maximumActiveStreams, metrics.activeStreams);
            const controller = new AbortController();
            const abort = () => controller.abort();
            if (ctx.signal?.aborted) controller.abort();
            ctx.signal?.addEventListener("abort", abort, { once: true });
            const timer = setTimeout(abort, LIMITS.streamMs);
            let queued = 0;
            let queue = Promise.resolve();
            let stopped = false;
            const scoped = {
                ...ctx,
                signal: controller.signal,
                notify(methodName, params) {
                    if (stopped || controller.signal.aborted) return;
                    if (queued >= LIMITS.pendingNotifications) {
                        metrics.notificationOverflows++;
                        controller.abort();
                        return;
                    }
                    bounded(params);
                    queued++;
                    queue = queue
                        .then(async () => {
                            if (controller.signal.aborted || stopped) return;
                            try {
                                await authorize();
                            } catch {
                                metrics.deliveryRefusals++;
                                controller.abort();
                                return;
                            }
                            if (!controller.signal.aborted && !stopped) ctx.notify?.(methodName, params);
                        })
                        .catch(() => {
                            metrics.notificationFailures++;
                            controller.abort();
                        })
                        .finally(() => {
                            queued--;
                        });
                },
            };
            try {
                if (controller.signal.aborted) return errorReply(req.id, -32800, "Proof stream was cancelled before it started");
                return await extension.methods[method](request, scoped);
            } finally {
                stopped = true;
                clearTimeout(timer);
                ctx.signal?.removeEventListener("abort", abort);
                controller.abort();
                await queue;
                metrics.activeStreams--;
            }
        };
    }
    return {
        id: extension.id,
        statelessOnly: extension.statelessOnly,
        subscriptionFlags: extension.subscriptionFlags,
        settings: () => extension.settings(),
        attach: (host) => extension.attach(host),
        detach: () => extension.detach(),
        methods,
    };
}

let broker;
let gateway;
let unsubscribeStore;
const servers = [];
const transports = [];
const clients = [];
const streams = [];
let sourceBehavior;
let internal;
const sourceMetrics = {
    authorizationChecks: 0,
    deniedRequests: 0,
    activeStreams: 0,
    maximumActiveStreams: 0,
    notificationOverflows: 0,
    notificationFailures: 0,
    deliveryRefusals: 0,
    published: 0,
    maximumPayloadBytes: 0,
};
try {
    broker = await startTestBroker({
        callers: {
            auditor: {},
            destination: { service: "event-destination" },
            tenantB: { service: "tenant-b-observer" },
            brokerObserver: { service: "broker-state-observer" },
            denied: {},
        },
        providers: {
            telemetry: { subjects: ["service:telemetry-proof"], allowedResources: ["/proof/source", "/tenants/**"] },
            destination: { subjects: ["service:event-destination"] },
        },
        policy: {
            slotResources: { [SOURCE]: "/proof/source", [DESTINATION]: "/proof/destination" },
            roles: {
                auditor: { capabilities: ["broker.providers.read", "mcp.tools.call", "mcp.tools.list"] },
                eventReader: { capabilities: ["mcp.events.read", "mcp.tools.call", "mcp.tools.list"] },
                tenantReader: { capabilities: ["telemetry.read"] },
            },
            assignments: [
                { id: "audit", subject: "user:auditor", role: "auditor", resource: "/**" },
                ...["event-destination", "broker-state-observer", "tenant-b-observer"].map((name) => ({
                    id: `events-${name}`,
                    subject: `service:${name}`,
                    role: "eventReader",
                    resource: "/proof/source",
                })),
                ...["event-destination", "broker-state-observer"].map((name) => ({
                    id: `tenant-a-${name}`,
                    subject: `service:${name}`,
                    role: "tenantReader",
                    resource: "/tenants/tenant-a",
                })),
                { id: "tenant-b", subject: "service:tenant-b-observer", role: "tenantReader", resource: "/tenants/tenant-b" },
            ],
        },
    });
    const connect = async (slot, caller, protocol = "stateless") => {
        const client = new McpClient(
            { name: `event-proof-${caller}`, version: "1" },
            new StreamableHttpTransport(broker.mcpUrl(slot), { headers: broker.bearer(caller), enableGetStream: false }),
            LIMITS.requestMs,
            { protocol }
        );
        clients.push(client);
        await client.connect();
        return client;
    };
    const auditor = await connect("_broker", "auditor", "legacy");
    const inspection = {};
    for (const [tool, args] of [
        ["broker_info", {}],
        ["broker_guide", { topic: "connect-client" }],
        ["broker_diagnose", {}],
        ["providers_list", {}],
    ]) {
        const result = await auditor.callTool(tool, args);
        assert.notEqual(result.isError, true);
        inspection[tool] = { status: "PASS", returned: true };
    }
    report.brokerInspection = inspection;
    pass("runningBrokerInspectedBeforeProviderSetup", "broker_info, broker_guide(connect-client), broker_diagnose and providers_list called on the real isolated broker");

    const credentials = { "tenant-a": randomBytes(24).toString("hex"), "tenant-b": randomBytes(24).toString("hex") };
    gateway = new TelemetryGateway({
        receiver: { port: 0, sources: Object.entries(credentials).map(([tenantId, token]) => ({ sourceId: `synthetic-${tenantId}`, tenantId, token })) },
        storage: { maxRecords: 32, maxBytes: 65536 },
    });
    await gateway.start();
    const transport = new DirectTransport(broker.providerUrl(SOURCE), { secret: broker.providerSecret("telemetry"), aggregate: false });
    transports.push(transport);
    const guard = createBrokerTelemetryGuard(transport.broker);
    const log = new McpEventLog({ capacity: LIMITS.eventCapacity });
    log.define({
        name: EVENT,
        description: "New accepted telemetry observations are available, without asserting an agent lifecycle state.",
        inputSchema: { type: "object", properties: { tenantId: { type: "string" } }, required: ["tenantId"], additionalProperties: false },
        payloadSchema: { type: "object" },
        matches: (args, data) => args.tenantId === data.tenantId,
    });
    const extension = guardedEvents(new McpEventsExtension(log, { heartbeatMs: 1000, minHeartbeatMs: 1000 }), guard, log, sourceMetrics);
    sourceBehavior = createTelemetryBehavior({ store: gateway.store, guard });
    const source = new McpServerBuilder().withName("event-source-proof").withTransport(transport).register(sourceBehavior).withExtension(extension).build();
    servers.push(source);
    await source.start();
    await transport.broker.declare(TELEMETRY_DECLARATION);
    unsubscribeStore = gateway.store.onChange((change) => {
        const data = { tenantId: change.tenantId, signal: change.signal, observationsAvailable: true, agentState: "unknown", basis: "accepted-store-change", durability: "memory" };
        bounded(data);
        sourceMetrics.maximumPayloadBytes = Math.max(sourceMetrics.maximumPayloadBytes, Buffer.byteLength(JSON.stringify(data), "utf8"));
        sourceMetrics.published++;
        log.publish(EVENT, data);
    });
    const observations = [];
    const destinationTransport = new DirectTransport(broker.providerUrl(DESTINATION), { secret: broker.providerSecret("destination"), aggregate: false });
    transports.push(destinationTransport);
    const destinationServer = new McpServerBuilder()
        .withName("event-destination-proof")
        .withTransport(destinationTransport)
        .register(new DestinationBehavior(observations))
        .build();
    servers.push(destinationServer);
    await destinationServer.start();
    const subscriber = await connect(SOURCE, "destination");
    const events = new McpEventsClient(subscriber);
    assert.equal(events.supported, true);
    const descriptors = await events.list();
    assert.ok(descriptors.some((event) => event.name === EVENT));
    pass("eventsBetaDiscovery", "Modern server/discover advertises io.modelcontextprotocol/events; events/list returns the named observation type");
    const beginning = await events.poll(EVENT, { tenantId: "tenant-a" });
    assert.equal(beginning.events.length, 0);
    let active = false;
    let streamError = false;
    const stream = events.stream(
        EVENT,
        { tenantId: "tenant-a" },
        {
            onActive() {
                active = true;
            },
            onEvent(event) {
                bounded(event);
                assert.ok(observations.length < 8);
                observations.push(event);
            },
            onClosed(error) {
                if (error) streamError = true;
            },
        },
        { heartbeatMs: 1000, reconnect: false }
    );
    streams.push(stream);
    await until(() => active, "authorized source stream active");
    const ingest = async (tenantId) => {
        const payload = encodeExportRequest("logs", {
            resourceLogs: [
                {
                    resource: { attributes: [{ key: "service.name", value: { stringValue: "synthetic-event-routing-proof" } }] },
                    scopeLogs: [
                        {
                            scope: { name: "event-routing-validation" },
                            logRecords: [{ timeUnixNano: String(BigInt(Date.now()) * 1000000n), eventName: "synthetic.protocol.observation", severityNumber: 9 }],
                        },
                    ],
                },
            ],
        });
        const response = await fetch(`${gateway.receiver.address}/v1/logs`, {
            method: "POST",
            headers: { authorization: `Bearer ${credentials[tenantId]}`, "content-type": "application/x-protobuf" },
            body: payload,
            signal: AbortSignal.timeout(LIMITS.requestMs),
        });
        assert.equal(response.status, 200);
        await response.arrayBuffer();
    };
    await ingest("tenant-a");
    await until(() => observations.length === 1, "source event delivered to destination provider client");
    assert.equal(streamError, false);
    const poll = await events.poll(EVENT, { tenantId: "tenant-a" }, beginning.cursor);
    assert.equal(poll.events.length, 1);
    assert.equal(poll.events[0].eventId, observations[0].eventId);
    assert.deepEqual(poll.events[0].data, observations[0].data);
    pass(
        "acceptedStoreChangeToAuthenticatedPush",
        "Actual authenticated OTLP ingestion triggered store.onChange in the external harness and one events/stream payload arrived through the broker"
    );
    pass("pollAndPushSameOccurrence", "Secondary events/poll returned the same eventId and payload as the primary push stream");
    const destinationReader = await connect(DESTINATION, "auditor", "legacy");
    const tools = await destinationReader.listTools();
    assert.equal(tools.length, 1);
    const destinationResult = toolData(await destinationReader.callTool(tools[0].name, {}));
    assert.equal(destinationResult.receivedCount, 1);
    assert.deepEqual(destinationResult.last, observations[0].data);
    report.observedPayload = destinationResult.last;
    pass(
        "destinationSlotReadsReceivedPayload",
        "A normal MCP tool on the second provider returned the exact payload received by that provider's independent authenticated MCP client"
    );
    const query = toolData(await subscriber.callTool("otel_get_latest_logs", { tenantId: "tenant-a", limit: 2 }));
    assert.equal(query.items.length, 1);
    pass("eventConsumerCanFetchAuthorizedSnapshot", "The subscriber fetched one accepted telemetry record with the existing guarded telemetry query tool");

    const tenantB = new McpEventsClient(await connect(SOURCE, "tenantB"));
    await ingest("tenant-b");
    const ownB = await tenantB.poll(EVENT, { tenantId: "tenant-b" }, "0");
    assert.equal(ownB.events.length, 1);
    assert.equal(ownB.events[0].data.tenantId, "tenant-b");
    const isolated = await events.poll(EVENT, { tenantId: "tenant-a" }, poll.cursor);
    assert.equal(isolated.events.length, 0);
    await delay(75);
    assert.equal(observations.length, 1);
    pass("authorizedTenantIsolation", "Tenant B reads its own event; tenant A neither polls nor receives the tenant B occurrence");
    const crossCode = await refused(() => events.poll(EVENT, { tenantId: "tenant-b" }, "0"), [-32024]);
    const denied = new McpEventsClient(await connect(SOURCE, "denied"));
    const deniedCode = await refused(() => denied.poll(EVENT, { tenantId: "tenant-a" }, "0"), [-32001]);
    const malformedCode = await refused(() => events.poll(EVENT, { tenantId: "tenant-a", unexpected: true }), [-32602]);
    const excessiveCode = await refused(() => events.poll(EVENT, { tenantId: "tenant-a" }, "0", { maxEvents: 1000 }), [-32602]);
    const futureCode = await refused(() => events.poll(EVENT, { tenantId: "tenant-a" }, String(log.head + 100)), [-32602]);
    const forgedCode = await refused(
        () =>
            subscriber.request("events/poll", {
                name: EVENT,
                arguments: { tenantId: "tenant-b" },
                cursor: "0",
                _meta: { "io.cyanmycelium/caller": { ref: "forged-test-reference" } },
            }),
        [-32024]
    );
    report.refusals = {
        crossTenant: crossCode,
        missingSlotCapability: deniedCode,
        malformedArguments: malformedCode,
        excessivePoll: excessiveCode,
        futureCursor: futureCode,
        spoofedCaller: forgedCode,
    };
    pass("tenantAndSlotAuthorizationRefusals", "Cross-tenant and missing mcp.events.read calls refused; client-supplied caller reference did not grant tenant access");
    pass("boundedPollAndCursorValidation", "Extra arguments, excessive result limit and a cursor beyond this volatile instance were refused");
    const anonymous = await fetch(broker.mcpUrl(SOURCE), {
        method: "POST",
        headers: { "content-type": "application/json", accept: "application/json, text/event-stream" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "events/poll", params: { name: EVENT, arguments: { tenantId: "tenant-a" } } }),
        signal: AbortSignal.timeout(LIMITS.requestMs),
    });
    await anonymous.arrayBuffer();
    assert.equal(anonymous.status, 401);
    pass("anonymousDenied", "HTTP request with no caller token was refused with 401");
    let refusedStream;
    const streamRefused = await new Promise((resolve, reject) => {
        const timeout = setTimeout(() => {
            refusedStream?.close();
            reject(new Error("Cross-tenant stream refusal timeout"));
        }, LIMITS.requestMs);
        refusedStream = events.stream(
            EVENT,
            { tenantId: "tenant-b" },
            {
                onActive() {
                    clearTimeout(timeout);
                    reject(new Error("Unauthorized stream activated"));
                },
                onEvent() {
                    clearTimeout(timeout);
                    reject(new Error("Unauthorized event delivery"));
                },
                onClosed(error) {
                    clearTimeout(timeout);
                    resolve(error?.code);
                },
            },
            { reconnect: false }
        );
        streams.push(refusedStream);
    });
    assert.equal(streamRefused, -32024);
    pass("crossTenantPushDenied", "An unauthorized tenant stream was refused before active or event delivery");
    stream.close();
    await until(() => sourceMetrics.activeStreams === 0, "stream cancellation releases source subscription");
    const receivedBeforeClose = observations.length;
    await ingest("tenant-a");
    await delay(75);
    assert.equal(observations.length, receivedBeforeClose);
    pass("streamCancellationCleanup", "Closing the HTTP event stream released the source subscription and prevented further delivery");
    for (let index = 0; index < 5; index++) await ingest("tenant-a");
    const gap = await events.poll(EVENT, { tenantId: "tenant-a" }, "0");
    assert.equal(gap.truncated, true);
    assert.ok(gap.events.length <= LIMITS.pollEvents);
    pass("volatileRetentionGapExplicit", "A cursor older than the four-event retention ring returns truncated=true with a bounded page; state must be fetched again");

    const retainedIds = log.read(EVENT, { tenantId: "tenant-a" }, 0, { maxEvents: LIMITS.eventCapacity }).events.map(({ occurrence }) => occurrence.eventId);
    assert.equal(retainedIds.length, LIMITS.eventCapacity);
    const replayed = [];
    let replayGap = false;
    const replay = events.stream(
        EVENT,
        { tenantId: "tenant-a" },
        {
            onActive(state) {
                replayGap = state.truncated;
            },
            onEvent(event) {
                bounded(event);
                replayed.push(event.eventId);
            },
        },
        { cursor: "0", heartbeatMs: 1000, reconnect: false }
    );
    streams.push(replay);
    await until(() => replayed.length === LIMITS.eventCapacity, "complete bounded retained push backlog");
    assert.deepEqual(replayed, retainedIds);
    assert.equal(replayGap, true);
    replay.close();
    await until(() => sourceMetrics.activeStreams === 0, "backlog stream cleanup");
    report.retainedPushBacklog = { expected: retainedIds.length, received: replayed.length, truncated: replayGap };
    pass("retainedPushBacklogComplete", "Reopened stream reported the older gap and delivered every retained event exactly in order, not a poll-sized partial page");

    const hosted = new McpEventsClient(await connect(SOURCE, "brokerObserver"));
    const hostedPoll = await hosted.poll(EVENT, { tenantId: "tenant-a" }, "0");
    assert.ok(hostedPoll.events.length > 0);
    pass(
        "brokerHostedAuthenticatedConsumer",
        "The process hosting the broker consumed the source events as its own ordinary authenticated MCP client, using an explicit service identity"
    );
    internal = broker.tunnel.openInternalClient(SOURCE);
    const internalProbe = await new Promise((resolve, reject) => {
        const timeout = setTimeout(() => reject(new Error("Internal discovery probe timeout")), LIMITS.requestMs);
        internal.onMessage = (data) => {
            const response = JSON.parse(data);
            if (response.id === 77) {
                clearTimeout(timeout);
                resolve(response);
            }
        };
        internal.send(
            JSON.stringify({
                jsonrpc: "2.0",
                id: 77,
                method: "server/discover",
                params: { _meta: { "io.modelcontextprotocol/protocolVersion": "2026-07-28", "io.modelcontextprotocol/clientCapabilities": {} } },
            })
        );
    });
    report.brokerInternalClient = {
        status: internalProbe.error?.code === -32601 ? "NOT SUPPORTED" : "PARTIAL",
        discoveryErrorCode: internalProbe.error?.code ?? null,
        limitation:
            "The legacy internal handle is not used to bypass modern Events negotiation or authenticated tenant guards. Broker-hosted consumption above uses supported Streamable HTTP instead.",
    };
    internal.close();
    internal = undefined;
    pass(
        "brokerIsRouterNotReservedStateSink",
        "Broker introspection and authenticated broker-hosted client consumption are separate roles; no application state was pushed into reserved _broker"
    );
    const legacy = await connect(SOURCE, "destination", "legacy");
    assert.equal(new McpEventsClient(legacy).supported, false);
    await refused(() => legacy.request("events/list", {}), [-32601]);
    pass("legacyCompatibilityBoundary", "Legacy initialize does not advertise Events and events/list returns -32601; no invented fallback method is used");
    assert.equal(sourceMetrics.notificationOverflows, 0);
    assert.equal(sourceMetrics.notificationFailures, 0);
    assert.equal(sourceMetrics.deliveryRefusals, 0);
    assert.equal(sourceMetrics.activeStreams, 0);
    assert.ok(sourceMetrics.authorizationChecks >= sourceMetrics.published);
    const statistics = gateway.receiver.statistics();
    assert.equal(statistics.accepted.logs, 8);
    assert.equal(statistics.rejected.logs, 0);
    assert.equal(statistics.indeterminate.logs, 0);
    report.receiver = { acceptedLogs: statistics.accepted.logs, rejectedLogs: statistics.rejected.logs, indeterminateLogs: statistics.indeterminate.logs };
    report.eventHarness = sourceMetrics;
    report.checks.deliveryRevocation = {
        status: "NOT TESTED",
        evidence: "Authorization was rechecked before each actual notification, but no real policy revocation/hot reload was performed",
    };
    report.checks.slowConsumerBackpressure = {
        status: "NOT TESTED",
        evidence: "Notification count, payload size and stream lifetime were bounded; a stalled network consumer was not exercised",
    };
    report.status = "PARTIAL";
    report.routingStatus = "PASS";
    report.productionReadiness = "NOT ESTABLISHED";
} catch (error) {
    report.status = "FAIL";
    report.routingStatus = "FAIL";
    report.failure = { name: error.name, category: "event-routing-proof-failed" };
    console.error(JSON.stringify({ event: "event-routing-proof-failed", name: error.name, message: error.message }));
    process.exitCode = 1;
} finally {
    for (const stream of streams) stream.close();
    internal?.close();
    unsubscribeStore?.();
    for (const client of clients) client.disconnect();
    for (const server of servers.reverse()) await server.stop().catch(() => {});
    for (const transport of transports) transport.close();
    sourceBehavior?.dispose();
    await gateway?.stop();
    await broker?.stop();
    await writeFile(new URL("../docs/integrations/event-routing-results.json", import.meta.url), JSON.stringify(report, null, 2) + "\n");
    console.log(
        JSON.stringify({ event: "event-routing-validation-complete", status: report.status, routingStatus: report.routingStatus, checks: Object.keys(report.checks).length })
    );
}
