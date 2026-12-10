import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { McpBehaviorBase, McpClient, McpEventsClient, McpServerBuilder, McpToolResults } from "@cyanmycelium/mcp-core";
import { StreamableHttpTransport } from "@cyanmycelium/mcp-core/node";
import { DirectTransport } from "@cyanmycelium/mcp-broker-provider";
import { TelemetryGateway, TELEMETRY_OBSERVATIONS_AVAILABLE_EVENT as EVENT } from "../dist/index.js";
import { binaries, native, identity, pseudonym, sanitize, attributeEntries, coverage, recordsFor, claudeEnvironment, codexArguments } from "./live-validation.mjs";

const ROOT = new URL("../", import.meta.url);
const REPORT_PATH = new URL("docs/integrations/native-events-results.json", ROOT);
const MARKER = "NATIVE_EVENTS_OK";
const NO_TOOLS_SCOPE = "This scenario requests no native tool calls. Catalog attributes do not establish tool execution; tool activity is not tested.";
const SIGNALS = ["logs", "metrics", "traces"];
const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const progress = (event, details = {}) => console.log(JSON.stringify({ event, ...details }));
const nativeTask = `This is a harmless native OpenTelemetry Events validation. Reply with exactly ${MARKER}. Do not call tools, read or write files, create subagents, install anything, use network tools or MCP tools, read credentials, or change settings, authentication or model selection.`;
const valueOf = (value) => value?.stringValue ?? value?.intValue ?? value?.doubleValue ?? value?.boolValue;
const attributes = (record) => Object.fromEntries(attributeEntries(record).map((entry) => [entry.key, valueOf(entry.value)]));
const eventName = (record) => record.payload?.eventName || attributes(record)["event.name"] || record.payload?.name || "";
const toolData = (result) => {
    assert.notEqual(result.isError, true, "MCP tool returned an error");
    return result.structuredContent ?? JSON.parse(result.content.find((item) => item.type === "text").text);
};
async function until(predicate, label, timeoutMs = 10_000) {
    const deadline = Date.now() + timeoutMs;
    while (!predicate()) {
        if (Date.now() >= deadline) throw new Error(`Native Events validation timeout: ${label}`);
        await delay(20);
    }
}
function serviceOf(record) {
    const attrs = Object.fromEntries((record.resource?.attributes ?? []).map((entry) => [entry.key, valueOf(entry.value)]));
    return { name: attrs["service.name"], version: attrs["service.version"] };
}
function isActivity(record) {
    return /(?:^|\.)(?:user_prompt|api_request|assistant_response|turn_profile)$|claude_code\.(?:interaction|llm_request)|session_task\.turn|run_turn|codex\.exec|token[._]usage|token\.usage/i.test(
        eventName(record)
    );
}
function isExpectedService(name, record, version) {
    const service = serviceOf(record);
    return service.name === (name === "claude" ? "claude-code" : "Codex Desktop") && service.version === version;
}
function witness(record) {
    const service = serviceOf(record);
    return {
        id: record.id,
        signal: record.signal,
        tenantId: record.tenantId,
        sourceId: record.sourceId,
        serviceName: service.name,
        serviceVersion: service.version,
        observationName:
            typeof eventName(record) === "string" && /^[A-Za-z0-9_.:/ -]{1,160}$/.test(eventName(record)) && !/@|[\\]|:\//.test(eventName(record))
                ? eventName(record)
                : "[redacted-native-label]",
        timeUnixNano: record.timeUnixNano,
        receivedAt: record.receivedAt,
    };
}
function savedWitness(value) {
    return value ? { ...value, id: `id-${pseudonym(value.id)}` } : null;
}
function safeEnvironment(base, secrets) {
    const result = { ...base };
    for (const [key, value] of Object.entries(process.env))
        if (key.startsWith("MCP_NATIVE_EVENTS_") || secrets.some((secret) => value === secret || value === `Bearer ${secret}`)) result[key] = undefined;
    return result;
}
function proofOfNativeTask(name, output) {
    let answer;
    let tools = 0;
    for (const line of output.split(/\r?\n/)) {
        let event;
        try {
            event = JSON.parse(line);
        } catch {
            continue;
        }
        if (name === "claude") {
            if (event.type === "result") answer = event.subtype === "success" && event.is_error !== true ? event.result : undefined;
            if (event.type === "assistant") tools += (event.message?.content ?? []).filter((block) => block.type === "tool_use").length;
        } else if (event.type === "item.completed") {
            if (event.item?.type === "agent_message") answer = event.item.text;
            else if (!["reasoning", "plan"].includes(event.item?.type)) tools++;
        }
    }
    return { exactReply: typeof answer === "string" && answer.trim() === MARKER, nativeToolCalls: tools };
}
function representative(records) {
    return Object.fromEntries(
        Object.entries(records).map(([signal, entries]) => [
            signal,
            entries
                .map((record, index) => ({ record, index, priority: isActivity(record) ? 0 : 1 }))
                .sort((a, b) => a.priority - b.priority || a.index - b.index)
                .slice(0, 30)
                .sort((a, b) => a.index - b.index)
                .map((item) => item.record),
        ])
    );
}
function availability(event, tenantId) {
    assert.equal(event.name, EVENT);
    assert.equal(event.data?.tenantId, tenantId);
    assert.ok(SIGNALS.includes(event.data?.signal));
    assert.deepEqual(Object.keys(event.data).sort(), ["agentState", "basis", "durability", "observationsAvailable", "signal", "tenantId"]);
    assert.equal(event.data.observationsAvailable, true);
    assert.equal(event.data.agentState, "unknown");
    assert.equal(event.data.basis, "accepted-store-change");
    assert.equal(event.data.durability, "memory");
    return { tenantId, signal: event.data.signal, observationsAvailable: true, agentState: "unknown", basis: "accepted-store-change", durability: "memory" };
}
function engineState(name) {
    return {
        name,
        tenantId: `native-e2e-${name}`,
        sourceId: name,
        activeCount: 0,
        eventCounts: { logs: 0, metrics: 0, traces: 0 },
        observedSignals: new Set(),
        received: [],
        seen: new Set(),
        pending: new Set(),
        pumping: false,
        pendingQueries: Promise.resolve(),
        queryErrors: 0,
        protocolErrors: 0,
        lastPayload: null,
        lastWitness: null,
        witnessTrigger: null,
        triggers: {},
        frozen: false,
        expectedVersion: null,
        firstActiveAt: null,
        firstEventAt: null,
        producerStartedAt: null,
        closedErrors: 0,
    };
}
class NativeEventsObserver extends McpBehaviorBase {
    constructor(client, states) {
        super({ domain: "native-events-proof", namespace: "observer", name: "native Events observer" });
        this.client = client;
        this.states = states;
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
                name: "native_events_last_observation",
                description: "Return the actual availability event and a bounded record witness read through this provider's independent authenticated MCP client.",
                inputSchema: { type: "object", properties: { agent: { enum: ["claude", "codex"] } }, required: ["agent"], additionalProperties: false },
            },
        ];
    }
    async executeToolAsync(_uri, _tool, args) {
        if (Object.keys(args).length !== 1 || typeof args.agent !== "string" || !Object.hasOwn(this.states, args.agent))
            return McpToolResults.error("Unknown native validation agent");
        const state = this.states[args.agent];
        return McpToolResults.json({
            agent: state.name,
            payload: state.witnessTrigger?.data ?? state.lastPayload,
            recordWitness: state.lastWitness,
            eventCount: Object.values(state.eventCounts).reduce((a, b) => a + b, 0),
        });
    }
    observe(state, event) {
        if (state.frozen) return;
        try {
            const data = availability(event, state.tenantId);
            const key = `${state.tenantId}/${event.name}/${event.eventId}`;
            if (state.seen.has(key)) return;
            if (state.seen.size >= 256) state.seen.delete(state.seen.values().next().value);
            state.seen.add(key);
            state.lastPayload = data;
            state.eventCounts[data.signal]++;
            state.observedSignals.add(data.signal);
            const now = new Date().toISOString();
            state.firstEventAt ??= now;
            state.triggers[data.signal] = { eventId: `id-${pseudonym(event.eventId)}`, eventReceivedAt: now, data };
            if (state.received.length < 12) state.received.push({ eventId: `id-${pseudonym(event.eventId)}`, name: event.name, timestamp: event.timestamp, receivedAt: now, data });
            state.pending.add(data.signal);
            if (!state.pumping) state.pendingQueries = this.refresh(state);
        } catch {
            state.protocolErrors++;
        }
    }
    async refresh(state) {
        state.pumping = true;
        try {
            while (state.pending.size) {
                const signal = state.pending.values().next().value;
                state.pending.delete(signal);
                const trigger = state.triggers[signal];
                const queryStartedAt = new Date().toISOString();
                try {
                    const page = toolData(
                        await this.client.callTool(`otel_query_${signal}`, {
                            tenantId: state.tenantId,
                            sourceId: state.sourceId,
                            from: "0",
                            to: "18446744073709551615",
                            limit: 50,
                            order: "desc",
                        })
                    );
                    const found = page.items.find(
                        (record) =>
                            record.tenantId === state.tenantId &&
                            record.sourceId === state.sourceId &&
                            isExpectedService(state.name, record, state.expectedVersion) &&
                            isActivity(record)
                    );
                    if (found) {
                        state.lastWitness = witness(found);
                        state.witnessTrigger = {
                            ...trigger,
                            queryStartedAt,
                            queryCompletedAt: new Date().toISOString(),
                            queryMethod: `otel_query_${signal}`,
                            sourceId: state.sourceId,
                        };
                    }
                } catch {
                    state.queryErrors++;
                }
            }
        } finally {
            state.pumping = false;
        }
    }
}

/** Uses a supplied real broker. It never creates a test authority or changes broker/client settings. */
export async function runNativeEventsValidation(options) {
    const origin = new URL(options.brokerOrigin);
    assert.ok(
        ["http:", "https:"].includes(origin.protocol) && !origin.username && !origin.password && origin.pathname === "/" && !origin.search && !origin.hash,
        "A broker HTTP origin without credentials or path is required"
    );
    assert.ok(["127.0.0.1", "localhost", "[::1]"].includes(origin.hostname), "Native validation requires an explicitly supplied local broker");
    const sourceSlot = options.sourceSlot ?? "opentelemetry-native-validation";
    const destinationSlot = options.destinationSlot ?? "native-events-observer";
    assert.ok(
        sourceSlot !== destinationSlot && [sourceSlot, destinationSlot].every((slot) => /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(slot) && !["_all", "_broker"].includes(slot)),
        "Distinct ordinary provider slots are required"
    );
    assert.ok(
        options.sourceProviderSecret && options.destinationProviderSecret && options.observerHeaders && Object.keys(options.observerHeaders).length,
        "Explicit provider credentials and observer headers are required"
    );
    assert.ok(["configured-broker", "isolated-config-replay"].includes(options.brokerMode), "Broker provenance must be explicit");
    const brokerContext = { mode: options.brokerMode, origin: origin.origin, sourceSlot, destinationSlot };
    const names = options.agents ?? ["claude", "codex"];
    assert.ok(names.length && names.every((name) => ["claude", "codex"].includes(name)));
    const mcpUrl = (slot) => new URL(`/${encodeURIComponent(slot)}/mcp`, origin).toString();
    const wsOrigin = new URL(origin);
    wsOrigin.protocol = origin.protocol === "https:" ? "wss:" : "ws:";
    const states = Object.fromEntries(names.map((name) => [name, engineState(name)]));
    const credentials = Object.fromEntries(names.map((name) => [name, randomBytes(24).toString("hex")]));
    const secretValues = [
        options.sourceProviderSecret,
        options.destinationProviderSecret,
        ...Object.values(options.observerHeaders),
        ...Object.values(options.auditHeaders ?? {}),
    ].flatMap((value) => [String(value), String(value).replace(/^Bearer\s+/i, "")]);
    let previousAgents = {};
    try {
        previousAgents = JSON.parse(await readFile(REPORT_PATH, "utf8")).agents ?? {};
    } catch {
        /* First native Events capture. */
    }
    const report = {
        capturedAt: new Date().toISOString(),
        milestone: "M2 native Events runtime end to end",
        servicePackage: "@cyanmycelium/mcp-open-telemetry",
        provenance:
            "Actual installed native CLI exporters, permanent TelemetryGateway Events implementation, supplied broker and separate published provider acting as authenticated MCP client",
        broker: { ...brokerContext, startedByRunner: false, globalConfigurationChangedByRunner: false },
        configuration: {
            syntheticIngestion: false,
            customEventPublisher: false,
            persistentNativeSettingsWritten: false,
            authFilesReadByRunner: false,
            originalAuthenticationPreserved: true,
            modelOverride: false,
            additionalWorkstationBinary: false,
            inferenceByGateway: false,
            eventLeaseMs: 2000,
            secretsPersisted: false,
        },
        extension: "io.modelcontextprotocol/events",
        eventName: EVENT,
        agents: previousAgents,
        limitations: [
            "Events announce accepted observations, not an inferred live agent state.",
            "The bounded observation journal is volatile; this does not establish durable replay or broker TCP backpressure detection.",
            "An isolated-config-replay broker uses an explicitly labelled local test identity authority, not the user's production authentication.",
        ],
    };
    const clients = [];
    let gateway;
    let destinationServer;
    let destinationTransport;
    const streams = [];
    let currentAgent;
    const connect = async (slot, headers, protocol = "stateless") => {
        const client = new McpClient({ name: "native-events-validation", version: "1" }, new StreamableHttpTransport(mcpUrl(slot), { headers, enableGetStream: false }), 5000, {
            protocol,
        });
        clients.push(client);
        await client.connect();
        return client;
    };
    try {
        const audit = await connect("_broker", options.auditHeaders ?? options.observerHeaders, "legacy");
        report.broker.inspection = {};
        for (const [tool, args] of [
            ["broker_info", {}],
            ["broker_guide", { topic: "connect-client" }],
            ["broker_diagnose", {}],
            ["providers_list", {}],
        ]) {
            const result = await audit.callTool(tool, args);
            assert.notEqual(result.isError, true, `Broker inspection failed: ${tool}`);
            report.broker.inspection[tool] = "PASS";
        }
        gateway = new TelemetryGateway({
            receiver: {
                port: 0,
                sources: names.map((name) => ({ sourceId: name, tenantId: states[name].tenantId, token: credentials[name] })),
                maxRequestsPerSourcePerMinute: 6000,
            },
            storage: { maxRecords: 80000, maxBytes: 128 * 1024 * 1024 },
            broker: { url: wsOrigin.toString(), slotName: sourceSlot, secret: options.sourceProviderSecret, reconnectDelayMs: 100 },
            events: { streamLeaseMs: 2000, coalesceMs: 100 },
        });
        await gateway.start();
        await until(() => ["declared", "serving"].includes(gateway.brokerStatus().state), "gateway provider declaration");
        const subscriber = await connect(sourceSlot, options.observerHeaders);
        const events = new McpEventsClient(subscriber);
        assert.equal(events.supported, true, "Permanent gateway did not advertise Events Beta");
        assert.ok((await events.list()).some((descriptor) => descriptor.name === EVENT));
        const observer = new NativeEventsObserver(subscriber, states);
        destinationTransport = new DirectTransport(new URL(`/provider/${encodeURIComponent(destinationSlot)}`, wsOrigin).toString(), {
            secret: options.destinationProviderSecret,
            aggregate: false,
        });
        destinationServer = new McpServerBuilder().withName("native-events-observer").withTransport(destinationTransport).register(observer).build();
        await destinationServer.start();
        const destinationReader = await connect(destinationSlot, options.observerHeaders, "legacy");
        let destinationTools = [];
        const toolsDeadline = Date.now() + 5000;
        do {
            destinationTools = await destinationReader.listTools();
            if (destinationTools.length) break;
            await delay(50);
        } while (Date.now() < toolsDeadline);
        assert.equal(destinationTools.length, 1, "Destination provider tool unavailable");
        for (const name of names) {
            currentAgent = name;
            const state = states[name];
            report.agents[name] = {
                capturedAt: new Date().toISOString(),
                status: "NOT TESTED",
                stage: "preparing-native-source",
                sourceId: name,
                tenantId: state.tenantId,
                broker: { ...brokerContext },
            };
            const directory = fileURLToPath(new URL(`.local/native-events/${name}/`, ROOT));
            await mkdir(directory, { recursive: true });
            const versionRun = await native(binaries[name], ["--version"], { timeoutMs: 15000 });
            const version = versionRun.output.match(/\d+\.\d+\.\d+(?:[-+][A-Za-z0-9.-]+)?/)?.[0];
            assert.ok(version, "Native version unavailable");
            state.expectedVersion = version;
            const before = await identity(name);
            assert.equal(before.loggedIn, true, "Native installation is not signed in");
            const beforeStats = gateway.receiver.statistics();
            const beforeEvents = gateway.eventsStatus();
            const stream = events.stream(
                EVENT,
                { tenantId: state.tenantId },
                {
                    onActive() {
                        state.activeCount++;
                        state.firstActiveAt ??= new Date().toISOString();
                    },
                    onEvent(event) {
                        observer.observe(state, event);
                    },
                    onClosed(error) {
                        if (error) state.closedErrors++;
                    },
                },
                { heartbeatMs: 1000, reconnect: true }
            );
            streams.push(stream);
            await until(() => state.activeCount > 0, `${name} stream active before producer`);
            state.producerStartedAt = new Date().toISOString();
            progress("native-events-producer-start", { agent: name, version, authentication: before.method, subscribed: true });
            const env = safeEnvironment(name === "claude" ? claudeEnvironment(gateway.receiver.address, credentials[name]) : { OTEL_METRIC_EXPORT_INTERVAL: "1000" }, [
                ...secretValues,
                credentials[name],
            ]);
            let args;
            if (name === "claude")
                args = [
                    "--print",
                    nativeTask,
                    "--output-format",
                    "stream-json",
                    "--verbose",
                    "--no-session-persistence",
                    "--tools",
                    "",
                    "--strict-mcp-config",
                    "--mcp-config",
                    JSON.stringify({ mcpServers: {} }),
                ];
            else {
                const defaults = codexArguments(directory, gateway.receiver.address, credentials[name]);
                args = [...defaults.slice(0, -1), nativeTask];
            }
            const run = await native(binaries[name], args, { cwd: directory, env, timeoutMs: 180000 });
            const task = proofOfNativeTask(name, run.output);
            run.output = "";
            report.agents[name] = {
                ...report.agents[name],
                stage: "native-finished-awaiting-events",
                nativeExecution: {
                    exitCode: run.exitCode,
                    timedOut: run.timedOut,
                    durationMs: run.durationMs,
                    outputTruncated: Boolean(run.outputTruncated),
                    outputPersisted: false,
                    ...task,
                },
                events: { counts: state.eventCounts },
            };
            progress("native-events-producer-finished", { agent: name, exitCode: run.exitCode, durationMs: run.durationMs, exactReply: task.exactReply });
            await until(
                () => state.observedSignals.size > 0 && state.lastWitness !== null && state.activeCount >= 2,
                `${name} actual event, authorized witness and lease renewal`,
                15_000
            );
            await delay(2000);
            stream.close();
            state.frozen = true;
            await state.pendingQueries;
            const records = await recordsFor(subscriber, name, { expanded: true, tenantId: state.tenantId });
            const all = Object.values(records).flat();
            assert.ok(all.length > 0 && all.every((record) => record.sourceId === name && record.tenantId === state.tenantId), "MCP records were not bound to the native producer");
            const nativeRecords = all.filter((record) => isExpectedService(name, record, version));
            assert.ok(nativeRecords.length > 0, "Native service identity/version missing");
            const queriedWitness = state.lastWitness;
            const activity = nativeRecords.find((record) => record.id === queriedWitness?.id && isActivity(record));
            assert.ok(activity && state.witnessTrigger, "No actual event-driven model-activity record witness was observed");
            assert.ok(Date.parse(state.witnessTrigger.queryStartedAt) >= Date.parse(state.witnessTrigger.eventReceivedAt), "Witness query preceded its triggering event");
            const readback = toolData(await destinationReader.callTool(destinationTools[0].name, { agent: name }));
            assert.deepEqual(readback.payload, state.witnessTrigger.data);
            assert.deepEqual(readback.recordWitness, queriedWitness);
            const after = await identity(name);
            const afterStats = gateway.receiver.statistics();
            const afterEvents = gateway.eventsStatus();
            const nativeClean = run.exitCode === 0 && !run.timedOut && !run.outputTruncated && !run.dialogueFailure && task.exactReply && task.nativeToolCalls === 0;
            const ingestionClean =
                ["authenticationFailures", "parsingFailures", "overloads", "timeouts", "storageFailures"].every((key) => afterStats[key] === beforeStats[key]) &&
                ["rejected", "indeterminate"].every((key) => SIGNALS.every((signal) => afterStats[key][signal] === beforeStats[key][signal]));
            const authUnchanged = JSON.stringify(before) === JSON.stringify(after);
            const allSignals = SIGNALS.every((signal) => records[signal].length > 0 && state.eventCounts[signal] > 0);
            const leaseRenewed = state.activeCount >= 2 && afterEvents.streams.completedLeases > beforeEvents.streams.completedLeases;
            const startOrdered = Date.parse(state.firstActiveAt) <= Date.parse(state.producerStartedAt) && Date.parse(state.firstEventAt) >= Date.parse(state.producerStartedAt);
            const passed =
                nativeClean &&
                ingestionClean &&
                authUnchanged &&
                allSignals &&
                leaseRenewed &&
                startOrdered &&
                state.queryErrors === 0 &&
                state.protocolErrors === 0 &&
                state.closedErrors === 0;
            const observedCoverage = coverage(records, run, task.exactReply);
            observedCoverage.capabilities.toolActivity = "NOT TESTED";
            observedCoverage.toolActivityScope = NO_TOOLS_SCOPE;
            const result = {
                capturedAt: new Date().toISOString(),
                status: passed ? "PASS" : "PARTIAL",
                installedVersion: version,
                sourceId: name,
                tenantId: state.tenantId,
                broker: { ...brokerContext },
                nativeExecution: {
                    exitCode: run.exitCode,
                    timedOut: run.timedOut,
                    durationMs: run.durationMs,
                    outputBytes: run.outputBytes,
                    outputTruncated: Boolean(run.outputTruncated),
                    dialogueFailure: Boolean(run.dialogueFailure),
                    outputPersisted: false,
                    ...task,
                    ...(name === "codex" && process.platform === "win32" ? { selectedWindowsSandbox: "mxc" } : {}),
                },
                authenticationBefore: before,
                authenticationAfter: after,
                authenticationUnchanged: authUnchanged ? "PASS" : "FAIL",
                counts: Object.fromEntries(Object.entries(records).map(([signal, entries]) => [signal, entries.length])),
                coverage: observedCoverage,
                events: {
                    counts: state.eventCounts,
                    activeNotifications: state.activeCount,
                    leaseRenewed,
                    firstActiveAt: state.firstActiveAt,
                    producerStartedAt: state.producerStartedAt,
                    firstEventAt: state.firstEventAt,
                    activeBeforeProducer: startOrdered,
                    queryErrors: state.queryErrors,
                    protocolErrors: state.protocolErrors,
                    closedErrors: state.closedErrors,
                    sample: state.received,
                },
                serviceIdentity: {
                    names: [...new Set(nativeRecords.map((record) => serviceOf(record).name))],
                    versions: [...new Set(nativeRecords.map((record) => serviceOf(record).version))],
                },
                destination: {
                    toolReadbackMatchesActualMcpRecord: true,
                    eventPayload: readback.payload,
                    recordWitness: savedWitness(queriedWitness),
                    queryTrigger: state.witnessTrigger,
                },
                integrity: { nativeClean, ingestionClean, authUnchanged, allSignals, leaseRenewed, sourceAndTenantBound: true, actualModelActivity: true },
                limitations: [
                    "One harmless no-tools native turn validates this path; native lifecycle coverage is recorded separately.",
                    "The event payload carries tenant and signal, not sourceId. This run maps exactly one authenticated native source to each unique tenant.",
                ],
            };
            report.agents[name] = result;
            const fixtureDirectory = new URL(`fixtures/${name}/`, ROOT);
            await mkdir(fixtureDirectory, { recursive: true });
            await writeFile(
                new URL("native-events.sanitized.json", fixtureDirectory),
                JSON.stringify(
                    {
                        provenance: "Actual native exporter records read through the authenticated MCP interface after a permanent gateway Events notification",
                        capturedAt: result.capturedAt,
                        totalObservedCounts: result.counts,
                        sampling: "At most 30 representative records per signal, preferring actual task/model observations",
                        nativeService: result.serviceIdentity,
                        events: state.received,
                        destinationWitness: result.destination.recordWitness,
                        records: sanitize(representative(records)),
                    },
                    null,
                    2
                ) + "\n"
            );
            stream.close();
            await state.pendingQueries;
            progress("native-events-agent-complete", { agent: name, status: result.status, counts: result.counts, eventCounts: state.eventCounts, leaseRenewed });
            await writeFile(REPORT_PATH, JSON.stringify(report, null, 2) + "\n");
        }
        report.status = names.every((name) => report.agents[name]?.status === "PASS") ? "PASS" : "PARTIAL";
        report.receiver = gateway.receiver.statistics();
        report.runtimeEvents = gateway.eventsStatus();
        return report;
    } catch (error) {
        report.status = "BLOCKED";
        report.failure = { category: "native-events-validation-incomplete", errorName: error.name };
        if (currentAgent)
            report.agents[currentAgent] = {
                ...report.agents[currentAgent],
                status: "BLOCKED",
                failure: { category: "native-events-validation-incomplete", errorName: error.name },
            };
        progress("native-events-validation-blocked", { errorName: error.name, message: error.message });
        throw error;
    } finally {
        const cleanupErrors = [];
        for (const stream of streams) {
            try {
                stream.close();
            } catch {
                cleanupErrors.push("event-stream-close");
            }
        }
        for (const state of Object.values(states)) state.frozen = true;
        await Promise.all(Object.values(states).map((state) => state.pendingQueries));
        for (const client of clients) {
            try {
                client.disconnect();
            } catch {
                cleanupErrors.push("mcp-client-close");
            }
        }
        try {
            await destinationServer?.stop();
        } catch {
            cleanupErrors.push("destination-server-stop");
        }
        destinationTransport?.close();
        try {
            await gateway?.stop();
        } catch {
            cleanupErrors.push("gateway-stop");
        }
        const closedEvents = gateway?.eventsStatus();
        const closedReceiver = gateway?.receiver.statistics();
        const zeroPending =
            !closedEvents?.streams || ["activeStreams", "activeAuthorizations", "pendingNotifications", "pendingBytes"].every((key) => closedEvents.streams[key] === 0);
        report.cleanup = {
            complete: cleanupErrors.length === 0 && zeroPending && (closedReceiver?.activeRequests ?? 0) === 0,
            errors: cleanupErrors,
            eventsAfterGatewayStop: closedEvents ?? null,
            activeReceiverRequests: closedReceiver?.activeRequests ?? 0,
        };
        if (!report.cleanup.complete && report.status === "PASS") report.status = "PARTIAL";
        await writeFile(REPORT_PATH, JSON.stringify(report, null, 2) + "\n");
    }
}

async function main() {
    const env = process.env;
    const token = (value) => {
        assert.ok(value, "Native Events observer token is required");
        return { authorization: /^Bearer\s/i.test(value) ? value : `Bearer ${value}` };
    };
    const selector = process.argv[2];
    assert.ok(selector === undefined || ["claude", "codex"].includes(selector), "Use a positional claude or codex selector, or omit it for both");
    const result = await runNativeEventsValidation({
        brokerOrigin: env.MCP_NATIVE_EVENTS_BROKER_ORIGIN,
        sourceSlot: env.MCP_NATIVE_EVENTS_SOURCE_SLOT,
        destinationSlot: env.MCP_NATIVE_EVENTS_DESTINATION_SLOT,
        sourceProviderSecret: env.MCP_NATIVE_EVENTS_SOURCE_PROVIDER_SECRET,
        destinationProviderSecret: env.MCP_NATIVE_EVENTS_DESTINATION_PROVIDER_SECRET,
        observerHeaders: token(env.MCP_NATIVE_EVENTS_OBSERVER_TOKEN),
        ...(env.MCP_NATIVE_EVENTS_AUDIT_TOKEN ? { auditHeaders: token(env.MCP_NATIVE_EVENTS_AUDIT_TOKEN) } : {}),
        brokerMode: env.MCP_NATIVE_EVENTS_BROKER_MODE,
        ...(selector ? { agents: [selector] } : {}),
    });
    if (result.status !== "PASS") process.exitCode = 1;
}
const directPath = process.argv[1] ? resolve(process.argv[1]) : "";
const modulePath = fileURLToPath(import.meta.url);
if (process.platform === "win32" ? directPath.toLowerCase() === modulePath.toLowerCase() : directPath === modulePath) await main();
