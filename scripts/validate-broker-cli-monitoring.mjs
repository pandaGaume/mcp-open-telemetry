import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { spawn } from "node:child_process";
import { access, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { createConnection, createServer } from "node:net";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

// Run from the gateway repository after both existing builds are ready.
// This invokes the real broker CLI, never a native agent or model service.
const gatewayRoot = resolve(process.env.MCP_OTEL_GATEWAY_ROOT ?? process.env.CLI_SMOKE_GATEWAY_ROOT ?? process.cwd());
const brokerRoot = resolve(process.env.MCP_OTEL_BROKER_ROOT ?? process.env.CLI_SMOKE_BROKER_ROOT ?? join(gatewayRoot, "..", "mcp-broker"));
// Supply MCP_OTEL_VALIDATION_DIR for a delivered script; ephemeral token-bearing
// profiles are always removed, while only sanitized reports remain in this folder.
const directory = resolve(process.env.MCP_OTEL_VALIDATION_DIR ?? dirname(fileURLToPath(import.meta.url)));
const runDirectory = join(directory, "cli-smoke-" + Date.now());
const reportPath = join(directory, "cli-monitoring-results.json");
const gatewayDist = join(gatewayRoot, "dist", "index.js");
const brokerBin = join(brokerRoot, "node", "packages", "broker", "dist", "bin.js");
const tokens = Object.fromEntries(["traces", "metrics", "caller", "telemetryProvider", "workProvider"].map((key) => [key, randomBytes(24).toString("base64url")]));
const tenantId = "cli-smoke";
const workSlot = "cli-smoke-work";
const sleep = (ms) => new Promise((settle) => setTimeout(settle, ms));
const unrefDelay = (ms, value) => new Promise((settle) => setTimeout(() => settle(value), ms).unref());
const report = {
    schemaVersion: 1,
    startedAt: new Date().toISOString(),
    scope: "real-cli-config-wiring",
    status: "NOT TESTED",
    nativeAgentsInvoked: false,
    installationsPerformed: false,
    existingBrokersContacted: false,
    checks: {},
};
let gateway, child, childClosed, admin, observer, workerClient, provider;
let nativeOutput = "";
let processResult = null;
let brokerPort;
let configPath, securityPath;

function safeDiagnostic(text) {
    let result = String(text).replace(/\u001b\[[\d;]*m/g, "");
    for (const token of Object.values(tokens)) result = result.replaceAll(token, "[redacted]");
    for (const home of [process.env.USERPROFILE, process.env.HOME].filter(Boolean)) result = result.replaceAll(home, "[user]");
    result = result.replace(/(Authorization[:=]\s*Bearer\s+)\S+/gi, "$1[redacted]");
    return result.split(/\r?\n/).filter(Boolean).slice(-12).join("\n").slice(0, 2400);
}

async function waitFor(check, timeout = 10000) {
    const deadline = Date.now() + timeout;
    while (Date.now() < deadline) {
        if (processResult) throw new Error("CLI exited before validation completed");
        if (await check()) return;
        await sleep(100);
    }
    throw new Error("CLI smoke readiness deadline exceeded");
}

async function freePort() {
    const server = createServer();
    await new Promise((settle, reject) => {
        server.once("error", reject);
        server.listen(0, "127.0.0.1", settle);
    });
    const port = server.address().port;
    await new Promise((settle, reject) => server.close((error) => (error ? reject(error) : settle())));
    assert(![3000, 3001].includes(port));
    return port;
}

async function portIsOpen(port) {
    return new Promise((settle) => {
        const socket = createConnection({ port, host: "127.0.0.1" });
        const done = (value) => {
            socket.destroy();
            settle(value);
        };
        socket.once("connect", () => done(true));
        socket.once("error", () => done(false));
        socket.setTimeout(300, () => done(false));
    });
}

async function page(client, tool, args) {
    const result = await client.callTool(tool, args);
    if (result.isError) throw new Error("Authorized smoke MCP query failed");
    return result.structuredContent ?? JSON.parse(result.content.find((item) => item.type === "text")?.text ?? "{}");
}

async function records(client, signal, sourceId) {
    const values = [];
    let cursor;
    do {
        const result = await page(client, "otel_query_" + signal, {
            tenantId,
            sourceId,
            from: "0",
            to: "18446744073709551615",
            limit: 100,
            ...(cursor ? { cursor } : {}),
        });
        values.push(...result.items);
        cursor = result.nextCursor;
        if (values.length > 5000) throw new Error("CLI smoke query budget exceeded");
    } while (cursor);
    return values;
}

async function stopChild() {
    if (!child || processResult) return;
    // Node's Windows child.kill uses process termination, not a graceful POSIX signal.
    report.shutdown = {
        requested: "SIGTERM",
        gracefulSignalSupported: process.platform !== "win32",
        forcedFallback: false,
    };
    child.kill("SIGTERM");
    const closed = await Promise.race([childClosed.then(() => true), unrefDelay(5000, false)]);
    if (!closed) {
        report.shutdown.forcedFallback = true;
        child.kill("SIGKILL");
        await Promise.race([
            childClosed,
            unrefDelay(3000).then(() => {
                throw new Error("Owned CLI process did not close");
            }),
        ]);
    }
}

async function main() {
    await Promise.all([access(gatewayDist), access(brokerBin)]);
    const gatewayRequire = createRequire(join(gatewayRoot, "package.json"));
    const brokerRequire = createRequire(join(brokerRoot, "node", "packages", "broker", "package.json"));
    const { TelemetryGateway } = await import(pathToFileURL(gatewayDist));
    const { McpClient } = await import(pathToFileURL(gatewayRequire.resolve("@cyanmycelium/mcp-core")));
    const { StreamableHttpTransport } = await import(pathToFileURL(gatewayRequire.resolve("@cyanmycelium/mcp-core/node")));
    const { default: WebSocket } = await import(pathToFileURL(brokerRequire.resolve("ws")));
    const client = (name, slot) =>
        new McpClient(
            { name, version: "1" },
            new StreamableHttpTransport("http://127.0.0.1:" + brokerPort + "/" + slot + "/mcp", {
                headers: { Authorization: "Bearer " + tokens.caller },
                enableGetStream: false,
            }),
            2000
        );
    brokerPort = await freePort();
    await mkdir(runDirectory, { recursive: true });
    gateway = new TelemetryGateway({
        receiver: {
            host: "127.0.0.1",
            port: 0,
            sources: [
                { sourceId: "broker-traces", tenantId, token: tokens.traces },
                { sourceId: "broker-metrics", tenantId, token: tokens.metrics },
            ],
            maxRequestsPerSourcePerMinute: 6000,
        },
        storage: { maxRecords: 20000, maxBytes: 16 * 1024 * 1024 },
        broker: {
            url: "ws://127.0.0.1:" + brokerPort,
            slotName: "opentelemetry",
            secret: tokens.telemetryProvider,
            reconnectDelayMs: 100,
        },
        events: { enabled: false },
    });
    await gateway.start();
    const receiver = gateway.receiver.address;
    configPath = join(runDirectory, "config.json");
    securityPath = join(runDirectory, "security.json");
    const config = {
        host: "127.0.0.1",
        port: brokerPort,
        protocol: "http",
        securityFile: "security.json",
        telemetry: {
            otlpHttpEndpoint: receiver + "/v1/traces",
            headers: { Authorization: "Bearer " + tokens.traces },
            timeoutMs: 1000,
            brokerRequests: {
                serviceName: "cli-smoke-broker",
                serviceInstanceId: "cli-smoke-instance",
            },
            runtimeMetrics: {
                endpoint: receiver + "/v1/metrics",
                headers: { Authorization: "Bearer " + tokens.metrics },
                intervalMs: 100,
                timeoutMs: 1000,
                serviceName: "cli-smoke-broker",
                serviceInstanceId: "cli-smoke-instance",
            },
        },
    };
    const resources = ["/_system/broker", "/opentelemetry", "/" + workSlot, "/tenants/" + tenantId, "/tenants"];
    const security = {
        auth: {
            enabled: false,
            dev: {
                callers: [
                    {
                        id: "observer",
                        tokenEnv: "CLI_SMOKE_CALLER",
                        user: "cli-smoke-observer",
                    },
                ],
            },
            roles: {
                observer: {
                    capabilities: [
                        "mcp.tools.list",
                        "mcp.tools.call",
                        "mcp.resources.read",
                        "mcp.prompts.read",
                        "broker.providers.read",
                        "telemetry.read",
                        "telemetry.operations.read",
                    ],
                },
            },
            assignments: resources.map((resource, index) => ({
                id: "smoke-" + index,
                subject: "user:cli-smoke-observer",
                role: "observer",
                resource,
            })),
        },
        providers: [
            {
                id: "telemetry",
                secretEnv: "CLI_SMOKE_TELEMETRY_PROVIDER",
                subjects: ["service:cli-smoke-telemetry"],
                allowedResources: ["/opentelemetry", "/tenants/**"],
            },
            {
                id: "work",
                secretEnv: "CLI_SMOKE_WORK_PROVIDER",
                subjects: ["service:cli-smoke-work"],
                allowedResources: ["/" + workSlot],
            },
        ],
    };
    await writeFile(configPath, JSON.stringify(config, null, 2));
    await writeFile(securityPath, JSON.stringify(security, null, 2));
    const childEnvironment = Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith("MCP_BROKER_") && !name.startsWith("OTEL_")));
    Object.assign(childEnvironment, {
        MCP_BROKER_CONFIG: configPath,
        CLI_SMOKE_CALLER: tokens.caller,
        CLI_SMOKE_TELEMETRY_PROVIDER: tokens.telemetryProvider,
        CLI_SMOKE_WORK_PROVIDER: tokens.workProvider,
    });
    child = spawn(process.execPath, [brokerBin], {
        cwd: runDirectory,
        env: childEnvironment,
        windowsHide: true,
        stdio: ["ignore", "pipe", "pipe"],
    });
    childClosed = new Promise((settle, reject) => {
        child.once("error", (error) => {
            processResult = { code: null, signal: null, spawnError: true };
            reject(error);
        });
        child.once("close", (code, signal) => {
            processResult = { code, signal };
            settle();
        });
    });
    void childClosed.catch(() => {});
    for (const stream of [child.stdout, child.stderr])
        stream.on("data", (chunk) => {
            if (nativeOutput.length < 65536) nativeOutput += chunk.toString("utf8").slice(0, 65536 - nativeOutput.length);
        });
    await waitFor(() => portIsOpen(brokerPort));
    admin = client("cli-smoke-introspection", "_broker");
    await admin.connect();
    const info = await page(admin, "broker_info", {});
    for (const [tool, args] of [
        ["broker_guide", { topic: "host-config" }],
        ["broker_diagnose", {}],
        ["providers_list", {}],
    ]) {
        const result = await admin.callTool(tool, args);
        assert(!result.isError);
    }
    await waitFor(() => ["declared", "serving"].includes(gateway.brokerStatus().state));
    observer = client("cli-smoke-observer", "opentelemetry");
    await observer.connect();
    const capabilities = await page(observer, "otel_get_capabilities", {});
    report.checks.actualGatewayCapabilitiesRead = typeof capabilities === "object";
    provider = new WebSocket("ws://127.0.0.1:" + brokerPort + "/provider/" + workSlot, { headers: { "X-Provider-Token": tokens.workProvider } });
    provider.on("message", (bytes) => {
        let request;
        try {
            request = JSON.parse(bytes.toString());
        } catch {
            return;
        }
        if (request.id === undefined) return;
        let result;
        if (request.method === "initialize")
            result = {
                protocolVersion: request.params?.protocolVersion ?? "2025-11-25",
                capabilities: { tools: {} },
                serverInfo: { name: "cli-smoke-work", version: "1" },
            };
        else if (request.method === "tools/list")
            result = {
                tools: [
                    {
                        name: "smoke_ping",
                        description: "Fixed CLI smoke witness",
                        inputSchema: {
                            type: "object",
                            properties: {},
                            additionalProperties: false,
                        },
                    },
                ],
            };
        else if (request.method === "tools/call" && request.params?.name === "smoke_ping")
            result = {
                content: [
                    {
                        type: "text",
                        text: JSON.stringify({ ok: true, witness: "cli-smoke" }),
                    },
                ],
                structuredContent: { ok: true, witness: "cli-smoke" },
            };
        else if (request.method === "ping") result = {};
        provider.send(
            JSON.stringify(
                result === undefined
                    ? {
                          jsonrpc: "2.0",
                          id: request.id,
                          error: { code: -32601, message: "Method not found" },
                      }
                    : { jsonrpc: "2.0", id: request.id, result }
            )
        );
    });
    await new Promise((settle, reject) => {
        provider.once("open", settle);
        provider.once("error", reject);
    });
    workerClient = client("cli-smoke-work-caller", workSlot);
    await workerClient.connect();
    const witness = await page(workerClient, "smoke_ping", {});
    assert.equal(witness.ok, true);
    report.checks.realMcpCallSucceeded = true;
    let metricRecords = [],
        traceRecords = [];
    await waitFor(async () => {
        metricRecords = await records(observer, "metrics", "broker-metrics");
        traceRecords = await records(observer, "traces", "broker-traces");
        return (
            metricRecords.some((record) => record.payload.name === "process.memory.usage") &&
            metricRecords.some((record) => record.payload.name === "nodejs.event_loop.delay.mean") &&
            metricRecords.some((record) => record.payload.name === "nodejs.event_loop.delay.max") &&
            metricRecords.some((record) => record.payload.name.startsWith("mcp.broker.")) &&
            traceRecords.some((record) => record.payload.name === "mcp.broker.request")
        );
    });
    const wrongMetricSource = await records(observer, "metrics", "broker-traces");
    const wrongTraceSource = await records(observer, "traces", "broker-metrics");
    assert.equal(wrongMetricSource.length, 0);
    assert.equal(wrongTraceSource.length, 0);
    const names = [...new Set(metricRecords.map((record) => record.payload.name))].sort();
    for (const expected of [
        "process.memory.usage",
        "process.cpu.user.time",
        "process.cpu.system.time",
        "process.uptime",
        "nodejs.event_loop.delay.mean",
        "nodejs.event_loop.delay.max",
    ])
        assert(names.includes(expected));
    for (const signal of ["metrics", "traces"]) {
        const invalid = await fetch(receiver + "/v1/" + signal, {
            method: "POST",
            headers: {
                "content-type": "application/json",
                Authorization: "Bearer invalid-smoke-token",
            },
            body: "{}",
        });
        assert.equal(invalid.status, 401);
        await invalid.arrayBuffer();
    }
    const crossTenant = await observer.callTool("otel_query_metrics", {
        tenantId: "other-tenant",
        from: "0",
        to: "18446744073709551615",
        limit: 1,
    });
    assert.equal(crossTenant.isError, true);
    Object.assign(report.checks, {
        cliConfigurationLoaded: true,
        runtimeMetricsThroughMcp: true,
        brokerRequestTraceThroughMcp: true,
        independentTraceAndMetricsHeaders: true,
        wrongSourceMetricCount: 0,
        wrongSourceTraceCount: 0,
        invalidSourceCredentialRejected: true,
        crossTenantReadDenied: true,
    });
    report.observations = {
        metricRecords: metricRecords.length,
        traceRecords: traceRecords.length,
        metricNames: names,
    };
    report.provenance = {
        brokerVersionObserved: info.version ?? info.broker?.version ?? null,
        brokerBinSha256: createHash("sha256")
            .update(await readFile(brokerBin))
            .digest("hex"),
        gatewayDistSha256: createHash("sha256")
            .update(await readFile(gatewayDist))
            .digest("hex"),
        configMechanism: "MCP_BROKER_CONFIG",
        authority: "isolated-loopback-auth.dev-profile",
        sourceTokensDistinct: tokens.metrics !== tokens.traces,
        runnerSha256: createHash("sha256")
            .update(await readFile(fileURLToPath(import.meta.url)))
            .digest("hex"),
    };
    workerClient.disconnect();
    workerClient = null;
    provider.terminate();
    provider = null;
    observer.disconnect();
    observer = null;
    admin.disconnect();
    admin = null;
    await stopChild();
    const closedDeadline = Date.now() + 3000;
    while (await portIsOpen(brokerPort)) {
        if (Date.now() > closedDeadline) throw new Error("Owned CLI listener remains open");
        await sleep(100);
    }
    report.checks.cliPortClosedAfterExit = true;
    const health = await fetch(receiver + "/health", {
        signal: AbortSignal.timeout(1000),
    });
    assert.equal(health.status, 200);
    await health.arrayBuffer();
    report.checks.gatewayReceiverSurvivedBrokerExit = true;
    report.checks.mcpThroughStoppedBrokerUnavailable = !(await portIsOpen(brokerPort));
    report.status = "PASS";
}

try {
    await mkdir(directory, { recursive: true });
    await main();
} catch (error) {
    report.status = "FAIL";
    report.failure = {
        category: "cli-monitoring-validation",
        message: safeDiagnostic(error instanceof Error ? error.message : error),
    };
    if (nativeOutput) report.failure.cliDiagnostic = safeDiagnostic(nativeOutput);
    process.exitCode = 1;
} finally {
    for (const client of [workerClient, observer, admin]) {
        try {
            client?.disconnect();
        } catch {}
    }
    try {
        provider?.terminate();
    } catch {}
    try {
        await stopChild();
    } catch {
        report.cleanupFailed = true;
        process.exitCode = 1;
    }
    try {
        await gateway?.stop();
        report.gatewayStopped = true;
    } catch {
        report.cleanupFailed = true;
        process.exitCode = 1;
    }
    if (brokerPort) {
        report.checks.cliPortClosedAfterExit = !(await portIsOpen(brokerPort));
        if (!report.checks.cliPortClosedAfterExit) {
            report.cleanupFailed = true;
            process.exitCode = 1;
        }
    }
    let credentialsRemoved = true;
    for (const path of [configPath, securityPath].filter(Boolean)) {
        try {
            await rm(path);
        } catch {
            credentialsRemoved = false;
            report.cleanupFailed = true;
            process.exitCode = 1;
        }
    }
    report.temporaryCredentialFilesRemoved = credentialsRemoved;
    report.childExit = processResult;
    report.finishedAt = new Date().toISOString();
    await writeFile(reportPath, JSON.stringify(report, null, 2) + "\n");
    console.log(
        JSON.stringify({
            status: report.status,
            reportPath,
            checks: report.checks,
            cleanupFailed: report.cleanupFailed ?? false,
        })
    );
}
