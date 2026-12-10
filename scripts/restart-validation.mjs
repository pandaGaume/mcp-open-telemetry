import { mkdir, readFile, writeFile } from "node:fs/promises";
import { randomBytes } from "node:crypto";
import { fileURLToPath } from "node:url";
import { McpClient } from "@cyanmycelium/mcp-core";
import { StreamableHttpTransport } from "@cyanmycelium/mcp-core/node";
import { startTestBroker } from "@cyanmycelium/mcp-broker/testing";
import { TelemetryGateway } from "../dist/index.js";
import { binaries, native, identity, pseudonym, sanitize, attributeEntries, coverage, recordsFor, claudeEnvironment, codexArguments } from "./live-validation.mjs";

const root = new URL("../", import.meta.url);
const selected = process.argv[2];
if (selected && !["claude", "codex"].includes(selected)) throw new Error("Use positional claude or codex, or omit to validate both");
const names = selected ? [selected] : ["claude", "codex"];
const progress = (event, details) => console.log(JSON.stringify({ event, ...details }));
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const reportPath = new URL("docs/integrations/restart-results.json", root);
let previousAgents = {};
try {
    previousAgents = JSON.parse(await readFile(reportPath, "utf8")).agents ?? {};
} catch {
    /* First restart validation. */
}
const report = {
    capturedAt: new Date().toISOString(),
    milestone: "M2",
    scenario: "native-client-process-restart-and-persisted-session-resume",
    scope: "Two distinct sequential native client processes. This does not reboot Windows or restart the volatile telemetry gateway.",
    configuration: {
        persistentAgentSettingsWritten: false,
        authFilesReadByValidationScript: false,
        additionalWorkstationBinary: false,
        providerModelOverride: false,
        inferenceByGateway: false,
        nativeHistory: "Harmless challenge sessions intentionally use the clients' normal native history to support restart and resume.",
        outputRetention: "Validation script discards raw CLI output, challenge values and raw session identifiers. Normal native client history remains separate.",
        telemetryQueries: "Authenticated MCP slot on a real test broker",
    },
    agents: previousAgents,
};
const broker = await startTestBroker({ callers: { observer: {} }, providers: { telemetry: { allowedResources: ["/opentelemetry", "/tenants/**"] } } });
const credentials = Object.fromEntries(names.map((name) => [name, randomBytes(24).toString("hex")]));
const gateway = new TelemetryGateway({
    receiver: { port: 0, sources: names.map((name) => ({ sourceId: name, tenantId: "live-validation", token: credentials[name] })), maxRequestsPerSourcePerMinute: 6000 },
    storage: { maxRecords: 80000, maxBytes: 128 * 1024 * 1024 },
    broker: { url: broker.wsUrl, secret: broker.providerSecret("telemetry"), reconnectDelayMs: 100 },
});
let client;
try {
    await gateway.start();
    const deadline = Date.now() + 8000;
    while (!["declared", "serving"].includes(gateway.brokerStatus().state)) {
        if (Date.now() > deadline) throw new Error("Telemetry provider did not declare");
        await sleep(50);
    }
    client = new McpClient(
        { name: "native-restart-validation", version: "1" },
        new StreamableHttpTransport(broker.mcpUrl("opentelemetry"), { headers: broker.bearer("observer"), enableGetStream: false }),
        5000
    );
    await client.connect();
    for (const name of names) {
        const adapter = await import(`./restart/${name}.mjs`);
        const directoryUrl = new URL(`.local/restart-validation/${name}/`, root);
        await mkdir(directoryUrl, { recursive: true });
        const directory = fileURLToPath(directoryUrl);
        const versionRun = await native(binaries[name], ["--version"], { timeoutMs: 15000 });
        const version = versionRun.output.trim().split("\n")[0]?.slice(0, 100) ?? "unavailable";
        const before = await identity(name);
        const receiverBefore = gateway.receiver.statistics();
        progress("restart-native-start", { agent: name, version, loggedIn: before.loggedIn, authentication: before.method });
        const evidence = await adapter.restart({
            native,
            binary: binaries[name],
            directory,
            defaultArgs: name === "codex" ? codexArguments(directory, gateway.receiver.address, credentials[name]) : [],
            environment: name === "claude" ? claudeEnvironment(gateway.receiver.address, credentials[name]) : { OTEL_METRIC_EXPORT_INTERVAL: "1000" },
            pseudonym,
        });
        progress("restart-native-finished", { agent: name, checks: evidence.checks });
        await sleep(3000);
        const after = await identity(name);
        const records = await recordsFor(client, name, { expanded: true });
        const receiverAfter = gateway.receiver.statistics();
        const ingestionClean =
            ["authenticationFailures", "parsingFailures", "overloads", "timeouts", "storageFailures"].every((key) => receiverAfter[key] === receiverBefore[key]) &&
            ["rejected", "indeterminate"].every((key) => ["logs", "metrics", "traces"].every((signal) => receiverAfter[key][signal] === receiverBefore[key][signal]));
        const authUnchanged = JSON.stringify(before) === JSON.stringify(after);
        const sessionRecords = Object.values(records)
            .flat()
            .filter((record) =>
                attributeEntries(record).some(
                    (entry) =>
                        /(?:session|conversation|thread)[._](?:id|uuid)$|^thread_id$/i.test(entry.key) &&
                        typeof entry.value?.stringValue === "string" &&
                        `id-${pseudonym(entry.value.stringValue)}` === evidence.sessionId
                )
            );
        const secondStarted = evidence.phases?.[1]?.startedAt ?? evidence.phases?.[1]?.nativeExecution?.startedAt;
        const split = secondStarted ? BigInt(Date.parse(secondStarted)) * 1000000n : null;
        const perPhase =
            split === null
                ? { beforeRestart: 0, afterRestart: 0 }
                : {
                      beforeRestart: sessionRecords.filter((record) => BigInt(record.timeUnixNano) < split).length,
                      afterRestart: sessionRecords.filter((record) => BigInt(record.timeUnixNano) >= split).length,
                  };
        const nativePassed = ["restart", "persistedSessionResume", "memoryPreserved"].every((check) => evidence.checks?.[check]?.status === "PASS");
        const observed = coverage(records, { exitCode: nativePassed ? 0 : 1, output: "" }, nativePassed);
        const result = {
            capturedAt: new Date().toISOString(),
            version,
            authenticationBefore: before,
            authenticationAfter: after,
            authenticationUnchanged: authUnchanged ? "PASS" : "FAIL",
            native: evidence,
            counts: observed.counts,
            eventNames: observed.eventNames,
            metricNames: observed.metricNames,
            spanNames: observed.spanNames,
            eventToIngestionLatencyMs: observed.eventToIngestionLatencyMs,
            telemetryCorrelation: {
                status: perPhase.beforeRestart > 0 && perPhase.afterRestart > 0 ? "PASS" : "PARTIAL",
                sameSessionRecordCounts: perPhase,
                method: "Equality of pseudonymized native session IDs and received OTLP identifiers, split by source timestamps at second process launch; no restart event is inferred.",
            },
            ingestion: { clean: ingestionClean, before: receiverBefore, after: receiverAfter },
            status:
                nativePassed && before.loggedIn && after.loggedIn && authUnchanged && ingestionClean && perPhase.beforeRestart > 0 && perPhase.afterRestart > 0
                    ? "PASS"
                    : "PARTIAL",
        };
        report.agents[name] = result;
        const fixture = {
            provenance: "Actual native exporter data retrieved through authenticated MCP during a two-process restart test",
            capturedAt: result.capturedAt,
            totalObservedCounts: result.counts,
            sanitization:
                "Bodies and arbitrary strings removed; identity and trace fields pseudonymized using an unsaved per-run HMAC salt. Native challenge values are not retained.",
            sampling: "First and last 40 records per signal, deduplicated; at most 80 per signal",
            records: sanitize(Object.fromEntries(Object.entries(records).map(([signal, entries]) => [signal, [...new Set([...entries.slice(0, 40), ...entries.slice(-40)])]]))),
        };
        const fixtureDir = new URL(`fixtures/${name}/`, root);
        await mkdir(fixtureDir, { recursive: true });
        await writeFile(new URL("restart.sanitized.json", fixtureDir), JSON.stringify(fixture, null, 2) + "\n");
        await mkdir(new URL(".", reportPath), { recursive: true });
        await writeFile(reportPath, JSON.stringify(report, null, 2) + "\n");
        progress("restart-observations", { agent: name, status: result.status, counts: result.counts, telemetryCorrelation: result.telemetryCorrelation.status });
    }
} finally {
    client?.disconnect();
    await gateway.stop();
    await broker.stop();
}
