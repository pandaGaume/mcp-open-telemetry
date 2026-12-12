import assert from "node:assert/strict";
import { randomBytes, createHash, createHmac } from "node:crypto";
import { spawn } from "node:child_process";
import { createServer } from "node:net";
import { readFile, writeFile, mkdir, mkdtemp, readdir } from "node:fs/promises";
import { createRequire } from "node:module";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const gatewayRoot = resolve(process.env.MCP_OTEL_GATEWAY_ROOT ?? process.cwd());
const brokerRoot = resolve(process.env.MCP_OTEL_BROKER_ROOT ?? join(gatewayRoot, "..", "mcp-broker"));
const cacheRoot = resolve(process.env.MCP_OTEL_CACHE_ROOT ?? join(gatewayRoot, "..", "mcp-cache"));
assert(process.env.MCP_OTEL_PERSISTENCE_ROOT, "MCP_OTEL_PERSISTENCE_ROOT must name the built M3 persistence worktree");
const persistenceRoot = resolve(process.env.MCP_OTEL_PERSISTENCE_ROOT);
const output = resolve(process.env.MCP_OTEL_VALIDATION_DIR ?? join(gatewayRoot, ".local", "m3-validation"));
const cacheWorkerScript = resolve(process.env.MCP_OTEL_CACHE_WORKER ?? join(here, "cache-worker.mjs"));
const requireGateway = createRequire(join(gatewayRoot, "package.json"));
const random = () => randomBytes(24).toString("hex");
const credentials = { blue: random(), red: random(), gateway: random(), persistence: random(), cache: random(), brokerExport: random(), business: random() };
const privateSentinels = { body: "private-body-" + random(), prompt: "private-prompt-" + random(), arguments: "private-arguments-" + random() };
const salt = randomBytes(32);
const pseudo = (value) => createHmac("sha256", salt).update(String(value)).digest("hex").slice(0, 20);
const ROOT = "/root/m3/persistence";
const CACHE = "/opentelemetry/records";
const slots = { persistence: "persistence", cache: "m3-cache", gateway: "m3-telemetry" };
const businessSlot = "m3-controlled-business";
const tenants = ["blue-team", "red-team"];
const sourceFor = { "blue-team": "m3-blue-source", "red-team": "m3-red-source" };
const serviceName = "m3-controlled-operation";
const precise = 1797076800000000001n;
const started = performance.now();
const report = {
    schemaVersion: 1,
    startedAt: new Date().toISOString(),
    status: "RUNNING",
    modelInvocations: 0,
    fixtureKind: "Synthetic official OTLP/JSON; separate real Gateway CLI, Persistence SQLite CLI and cache.v1 MemoryCacheStore processes; authenticated broker MCP",
    versions: {},
    artifactHashes: {},
    checks: [],
    phases: {},
    limitations: [
        "SIGKILL means forced child-process termination. Windows file-sync mode does not establish power-loss or host-failure durability.",
        "The broker stays alive. No database or package is installed, and no existing service or native agent is used.",
        "Privacy checks cover the fixture sentinels in returned records, logical SQLite payloads and available SQLite/WAL bytes. They do not establish encryption or complete PII detection.",
        "MCP Events replay is not made durable. An old gateway query cursor is intentionally invalid after gateway process restart.",
        "Measured retention and recovery are controlled functional checks, not throughput, stress or production acceptance.",
    ],
};
let phase = "loading",
    broker,
    profile,
    active,
    workRoot,
    configPath,
    McpClient,
    StreamableHttpTransport,
    McpServerBuilder,
    McpBehaviorBase,
    DirectTransport,
    OtlpHttpTraceExporter,
    telemetryExporter,
    business;
const expectedInputs = new Map(),
    emissions = [];
const children = [],
    clients = [],
    childSnapshots = [],
    usedPorts = new Set([3000, 3001]);
const originalConsole = Object.fromEntries(["log", "info", "warn", "error"].map((name) => [name, console[name]]));
const suppressed = { log: 0, info: 0, warn: 0, error: 0 };
for (const name of Object.keys(originalConsole)) console[name] = () => suppressed[name]++;
const delay = (ms) => new Promise((done) => setTimeout(done, ms));
function check(condition, name, evidence = {}) {
    assert(condition, name);
    report.checks.push({ name, phase, status: "PASS", ...evidence });
}
function canonical(value) {
    if (value === null || typeof value !== "object") return JSON.stringify(value);
    if (Array.isArray(value)) return "[" + value.map(canonical).join(",") + "]";
    return (
        "{" +
        Object.keys(value)
            .sort()
            .map((key) => JSON.stringify(key) + ":" + canonical(value[key]))
            .join(",") +
        "}"
    );
}
const hash = (value) =>
    createHash("sha256")
        .update(typeof value === "string" ? value : canonical(value))
        .digest("hex");
function privateAbsent(value) {
    const text = typeof value === "string" ? value : JSON.stringify(value);
    for (const sentinel of [...Object.values(privateSentinels), ...Object.values(credentials)]) assert(!text.includes(sentinel), "Fixture private content was retained");
}
function safeDiagnostic(value) {
    let text = String(value);
    for (const sentinel of [...Object.values(privateSentinels), ...Object.values(credentials)]) text = text.replaceAll(sentinel, "[redacted]");
    for (const path of [workRoot, gatewayRoot, persistenceRoot, cacheRoot, brokerRoot].filter(Boolean)) text = text.replaceAll(path, "[fixture-path]");
    return text.slice(-800);
}
async function until(predicate, label, timeout = 10000) {
    const end = performance.now() + timeout;
    while (performance.now() < end) {
        const result = await predicate();
        if (result) return result;
        await delay(40);
    }
    throw new Error(label);
}
async function port() {
    while (true) {
        const server = createServer();
        await new Promise((done, reject) => {
            server.once("error", reject);
            server.listen(0, "127.0.0.1", done);
        });
        const candidate = server.address().port;
        await new Promise((done, reject) => server.close((error) => (error ? reject(error) : done())));
        if (!usedPorts.has(candidate)) {
            usedPorts.add(candidate);
            return candidate;
        }
    }
}
function childEnvironment(extra) {
    const environment = {};
    for (const key of ["PATH", "SystemRoot", "SYSTEMROOT", "WINDIR", "TEMP", "TMP", "USERPROFILE", "APPDATA", "LOCALAPPDATA"])
        if (process.env[key] !== undefined) environment[key] = process.env[key];
    return { ...environment, ...extra };
}
function launch(label, file, args, environment, cwd, ipc = false) {
    const child = spawn(process.execPath, [file, ...args], {
        cwd,
        env: childEnvironment(environment),
        windowsHide: true,
        stdio: ["ignore", "pipe", "pipe", ...(ipc ? ["ipc"] : [])],
    });
    const handle = { label, child, pid: child.pid, exited: false, code: null, signal: null, outputBytes: 0, outputTruncated: false, lines: [], ready: false };
    const capture = (chunk) => {
        handle.outputBytes += chunk.length;
        if (handle.outputBytes <= 65536) handle.lines.push(chunk.toString("utf8"));
        else handle.outputTruncated = true;
    };
    child.stdout.on("data", capture);
    child.stderr.on("data", capture);
    child.once("error", () => {
        handle.launchFailed = true;
    });
    handle.exit = new Promise((done) =>
        child.once("exit", (code, signal) => {
            handle.exited = true;
            handle.code = code;
            handle.signal = signal;
            done();
        })
    );
    child.on("message", (message) => {
        if (message?.type === "failed") {
            handle.failure = message.reason;
            handle.lines.push(String(message.reason));
        }
        if (message?.type === "ready") {
            handle.ready = true;
            handle.freshMemoryStore = message.freshMemoryStore === true;
        }
    });
    children.push(handle);
    return handle;
}
async function terminate(handle) {
    if (!handle || handle.exited) return;
    handle.child.kill("SIGKILL");
    await Promise.race([
        handle.exit,
        delay(5000).then(() => {
            throw new Error("Owned child did not terminate");
        }),
    ]);
    childSnapshots.push({ role: handle.label, process: pseudo(handle.pid), forced: true, exitObserved: handle.exited });
}
async function stopActive() {
    if (!active) return;
    for (const client of active.clients) client.disconnect();
    await Promise.all([terminate(active.gateway), terminate(active.persistence), terminate(active.cache)]);
    active = undefined;
    await until(() => [slots.gateway, slots.persistence, slots.cache].every((slot) => !broker.tunnel.getProviderInfo(slot)?.connected), "Old providers disconnected");
}
async function connect(slot, caller) {
    const client = new McpClient(
        { name: "m3-process-validation", version: "1" },
        new StreamableHttpTransport(broker.mcpUrl(slot), { headers: broker.bearer(caller), enableGetStream: false }),
        6000
    );
    clients.push(client);
    active?.clients.push(client);
    await client.connect();
    return client;
}
async function tool(client, name, args) {
    const reply = await client.callTool(name, args);
    assert(reply.isError !== true, "Authorized MCP tool refused: " + name);
    assert(reply.structuredContent && typeof reply.structuredContent === "object", "Structured MCP result required");
    return reply.structuredContent;
}
async function all(signal, tenant, extra = {}, client = active.operator) {
    let cursor;
    const records = [];
    for (let pageNumber = 0; pageNumber < 40; pageNumber++) {
        const page = await tool(client, "otel_query_" + signal, { tenantId: tenant, from: "0", to: "18446744073709551615", limit: 2, ...extra, ...(cursor ? { cursor } : {}) });
        assert(Array.isArray(page.items) && page.items.length <= 2);
        records.push(...page.items);
        assert(records.length <= 80, "Bounded query fixture");
        if (!page.nextCursor) {
            assert(new Set(records.map((record) => record.id)).size === records.length);
            privateAbsent(records);
            return records;
        }
        cursor = page.nextCursor;
    }
    throw new Error("Bounded pagination did not end");
}
async function allSignals(tenant, extra = {}) {
    const records = [];
    for (const signal of ["logs", "metrics", "traces"]) records.push(...(await all(signal, tenant, extra)));
    return records;
}
async function storage() {
    return tool(active.operator, "otel_get_storage_status", { tenantId: tenants[0] });
}
function fixture(signal, tenant, cohort, serial) {
    const time = precise + BigInt(serial * 100);
    const attributes = [
        { key: "cohort", value: { stringValue: cohort } },
        { key: "gen_ai.prompt", value: { stringValue: privateSentinels.prompt } },
    ];
    const resource = {
        attributes: [
            { key: "service.name", value: { stringValue: serviceName } },
            { key: "service.instance.id", value: { stringValue: tenant } },
            { key: "tenant.id", value: { stringValue: "spoofed-tenant" } },
            { key: "mcp.arguments", value: { stringValue: privateSentinels.arguments } },
        ],
    };
    const scope = { name: "m3.validation", version: "1" };
    if (signal === "logs")
        return {
            count: 2,
            payload: {
                resourceLogs: [
                    {
                        resource,
                        scopeLogs: [
                            {
                                scope,
                                logRecords: [0, 1].map((offset) => ({
                                    timeUnixNano: (time + BigInt(offset)).toString(),
                                    eventName: "m3." + cohort + "." + offset,
                                    severityNumber: 9,
                                    attributes,
                                    body: { stringValue: privateSentinels.body },
                                })),
                            },
                        ],
                    },
                ],
            },
        };
    if (signal === "metrics")
        return {
            count: 1,
            payload: {
                resourceMetrics: [
                    {
                        resource,
                        scopeMetrics: [
                            {
                                scope,
                                metrics: [
                                    {
                                        name: "m3.counter",
                                        unit: "1",
                                        sum: {
                                            aggregationTemporality: 2,
                                            isMonotonic: true,
                                            dataPoints: [{ timeUnixNano: time.toString(), asInt: "9007199254740993", attributes }],
                                        },
                                    },
                                ],
                            },
                        ],
                    },
                ],
            },
        };
    return {
        count: 1,
        payload: {
            resourceSpans: [
                {
                    resource,
                    scopeSpans: [
                        {
                            scope,
                            spans: [
                                {
                                    traceId: randomBytes(16).toString("hex"),
                                    spanId: randomBytes(8).toString("hex"),
                                    name: "m3.controlled.span",
                                    kind: 2,
                                    startTimeUnixNano: time.toString(),
                                    endTimeUnixNano: (time + 7n).toString(),
                                    attributes,
                                    status: { code: 2 },
                                },
                            ],
                        },
                    ],
                },
            ],
        },
    };
}
async function emitCohort(tenant, cohort, serial) {
    const acknowledgements = [];
    for (const [index, signal] of ["logs", "metrics", "traces"].entries()) {
        const value = fixture(signal, tenant, cohort, serial + index);
        const values =
            signal === "logs"
                ? value.payload.resourceLogs[0].scopeLogs[0].logRecords
                : signal === "metrics"
                  ? value.payload.resourceMetrics[0].scopeMetrics[0].metrics
                  : value.payload.resourceSpans[0].scopeSpans[0].spans;
        for (const payload of values)
            expectedInputs.set(inputKey(signal, tenant, payload), {
                time: signal === "traces" ? payload.startTimeUnixNano : signal === "metrics" ? payload.sum.dataPoints[0].timeUnixNano : payload.timeUnixNano,
                end: payload.endTimeUnixNano,
            });
        const response = await fetch(active.address + "/v1/" + signal, {
            method: "POST",
            headers: { "content-type": "application/json", authorization: "Bearer " + credentials[tenant === tenants[0] ? "blue" : "red"] },
            body: JSON.stringify(value.payload),
            signal: AbortSignal.timeout(6000),
        });
        assert.equal(response.status, 200);
        assert.equal(response.headers.get("content-type")?.split(";")[0], "application/json");
        const body = await response.json();
        const field = signal === "logs" ? "rejectedLogRecords" : signal === "metrics" ? "rejectedDataPoints" : "rejectedSpans";
        assert.equal(Number(body.partialSuccess?.[field] ?? 0), 0);
        acknowledgements.push({ signal, accepted: value.count, status: response.status });
    }
    const receipt = { tenant, cohort, acknowledgements, completedAtMs: Date.now() };
    emissions.push(receipt);
    return receipt;
}
function inputKey(signal, tenant, payload) {
    const cohort = (payload.sum?.dataPoints[0]?.attributes ?? []).find((item) => item.key === "cohort")?.value?.stringValue;
    return JSON.stringify([tenant, signal, signal === "logs" ? payload.eventName : signal === "metrics" ? [payload.name, cohort] : [payload.traceId, payload.spanId]]);
}
function verify(records, tenant, count) {
    assert.equal(records.length, count);
    for (const record of records) {
        assert.equal(record.tenantId, tenant);
        assert.equal(record.sourceId, sourceFor[tenant]);
        assert(BigInt(record.timeUnixNano) > 2n ** 53n);
        const expected = expectedInputs.get(inputKey(record.signal, tenant, record.payload));
        assert(expected, "Record must match an emitted source identity");
        assert.equal(record.timeUnixNano, expected.time);
        assert.equal(
            record.signal === "traces"
                ? record.payload.startTimeUnixNano
                : record.signal === "metrics"
                  ? record.payload.sum.dataPoints[0].timeUnixNano
                  : record.payload.timeUnixNano,
            expected.time
        );
        if (record.signal === "traces") assert.equal(record.payload.endTimeUnixNano, expected.end);
        if (record.signal === "logs") assert.equal(record.payload.body, undefined);
        if (record.signal === "metrics") assert.equal(record.payload.sum.dataPoints[0].asInt, "9007199254740993");
        if (record.signal === "traces") assert.equal(BigInt(record.payload.endTimeUnixNano) - BigInt(record.payload.startTimeUnixNano), 7n);
    }
    privateAbsent(records);
}
async function startProfile(name, retentionMs = null) {
    const directory = join(workRoot, name);
    await mkdir(directory, { recursive: true });
    const transferPort = await port(),
        receiverPort = await port();
    profile = { name, directory, transferPort, receiverPort, retentionMs, namespace: "m3-proof" };
    const configuration = {
        receiver: { host: "127.0.0.1", port: receiverPort, requestTimeoutMs: 5000 },
        sources: [
            { sourceId: sourceFor[tenants[0]], tenantId: tenants[0], tokenEnv: "M3_BLUE_TOKEN" },
            { sourceId: sourceFor[tenants[1]], tenantId: tenants[1], tokenEnv: "M3_RED_TOKEN" },
            ...(name === "broker-loop" ? [{ sourceId: "m3-broker-source", tenantId: tenants[0], tokenEnv: "M3_BROKER_TOKEN" }] : []),
        ],
        storage: {
            backend: "persistence",
            namespacePrefix: profile.namespace,
            maxQueryResults: 100,
            ...(retentionMs === null ? {} : { retentionMs }),
            persistence: { url: broker.mcpUrl(slots.persistence), tokenEnv: "M3_GATEWAY_CALLER", timeoutMs: 1000 },
            cache: { url: broker.mcpUrl(slots.cache), tokenEnv: "M3_GATEWAY_CALLER", timeoutMs: 500, ttlMs: 30000, maxBatch: 32, maxConcurrent: 2, maxValueBytes: 131072 },
        },
        broker: { url: broker.wsUrl, slotName: slots.gateway, secretEnv: "M3_PROVIDER_SECRET", reconnectDelayMs: 50, maxReconnectDelayMs: 100 },
        events: { enabled: false },
    };
    configPath = join(directory, "gateway.config.json");
    await writeFile(configPath, JSON.stringify(configuration, null, 2) + "\n", "utf8");
    await startProcesses();
}
async function startProcesses() {
    active = { clients: [], address: "http://127.0.0.1:" + profile.receiverPort };
    active.persistence = launch(
        "persistence",
        join(persistenceRoot, "dist/provider/main.js"),
        [],
        {
            MCP_PERSISTENCE_BROKER_URL: broker.url,
            MCP_PERSISTENCE_PROVIDER_SECRET: credentials.persistence,
            MCP_PERSISTENCE_RESOURCE_ROOT: ROOT,
            MCP_PERSISTENCE_DATA: profile.directory,
            MCP_PERSISTENCE_ALLOW_FILE_SYNC_ONLY: "1",
            MCP_PERSISTENCE_TRANSFER_PORT: String(profile.transferPort),
            MCP_PERSISTENCE_COLLECTIONS_ENABLED: "1",
            MCP_PERSISTENCE_COLLECTIONS_RETENTION_MS: profile.retentionMs === null ? "null" : String(profile.retentionMs),
            MCP_PERSISTENCE_COLLECTIONS_LIMITS: JSON.stringify({ maxCollectionEntries: 1000, maxCollectionBytes: 16777216 }),
            MCP_PERSISTENCE_COLLECTIONS_CARDINALITY_LIMITS: JSON.stringify({ serviceId: 100, sourceKey: 100 }),
        },
        persistenceRoot
    );
    active.cache = launch("cache", cacheWorkerScript, [], {}, cacheRoot, true);
    active.cache.child.send({ type: "start", cacheRoot, providerUrl: broker.providerUrl(slots.cache), secret: credentials.cache });
    await until(() => {
        if (active.cache.failure) throw new Error("Cache worker initialization failed");
        return active.cache.ready && broker.tunnel.getProviderInfo(slots.persistence)?.connected;
    }, "Persistence and cache processes published");
    const backendClient = await connect(slots.persistence, "operator");
    active.backendClient = backendClient;
    await until(async () => {
        const result = await tool(backendClient, "persistence.capabilities", {});
        return result.collections?.supported === true;
    }, "Indexed collections available");
    active.gateway = launch(
        "gateway",
        join(gatewayRoot, "dist/cli.js"),
        ["--config", configPath],
        {
            M3_BLUE_TOKEN: credentials.blue,
            M3_RED_TOKEN: credentials.red,
            M3_GATEWAY_CALLER: "gateway",
            M3_PROVIDER_SECRET: credentials.gateway,
            M3_BROKER_TOKEN: credentials.brokerExport,
        },
        gatewayRoot
    );
    await until(async () => {
        if (active.gateway.exited || active.persistence.exited || active.cache.exited) throw new Error("Owned fixture exited before readiness");
        try {
            const health = await fetch(active.address + "/health", { signal: AbortSignal.timeout(500) });
            return health.ok && broker.tunnel.getProviderInfo(slots.gateway)?.connected;
        } catch {
            return false;
        }
    }, "Gateway CLI receiver and provider ready");
    active.operator = await connect(slots.gateway, "operator");
    active.blue = await connect(slots.gateway, "blue");
    active.red = await connect(slots.gateway, "red");
    const status = await storage();
    check(status.durability === "local-disk" && status.store === "persistence", "actual-durable-backend-ready", { profile: profile.name, durability: status.durability });
    assert(active.cache.freshMemoryStore);
    return active;
}
async function diskPrivacy(directory) {
    const files = (await readdir(directory)).filter((file) => file === "store.sqlite" || file === "store.sqlite-wal");
    assert(files.includes("store.sqlite"));
    let inspectedBytes = 0;
    for (const file of files) {
        const data = await readFile(join(directory, file));
        assert(data.length <= 67108864);
        inspectedBytes += data.length;
        for (const sentinel of [...Object.values(privateSentinels), ...Object.values(credentials)])
            assert(!data.includes(Buffer.from(sentinel)), "Private sentinel in SQLite or WAL");
    }
    const { DatabaseSync } = await import("node:sqlite");
    const db = new DatabaseSync(join(directory, "store.sqlite"), { readOnly: true });
    try {
        const rows = db.prepare("SELECT payload FROM collection_entries LIMIT 1001").all();
        assert(rows.length <= 1000);
        rows.forEach((row) => privateAbsent(row.payload));
        return { files: files.length, inspectedBytes, logicalPayloads: rows.length, fixtureSentinelsAbsent: true };
    } finally {
        db.close();
    }
}
async function main() {
    await mkdir(output, { recursive: true });
    workRoot = await mkdtemp(join(output, "isolated-"));
    const { startTestBroker } = await import(pathToFileURL(join(brokerRoot, "node/packages/broker/dist/testing/index.js")).href);
    ({ McpClient, McpServerBuilder, McpBehaviorBase } = await import(pathToFileURL(requireGateway.resolve("@cyanmycelium/mcp-core")).href));
    ({ StreamableHttpTransport } = await import(pathToFileURL(requireGateway.resolve("@cyanmycelium/mcp-core/node")).href));
    ({ DirectTransport } = await import(pathToFileURL(requireGateway.resolve("@cyanmycelium/mcp-broker-provider")).href));
    ({ OtlpHttpTraceExporter } = await import(pathToFileURL(join(brokerRoot, "node/packages/broker/dist/index.js")).href));
    for (const [label, root, paths] of [
        ["gateway", gatewayRoot, ["dist/index.js", "dist/cli.js"]],
        [
            "persistence",
            persistenceRoot,
            [
                "dist/index.js",
                "dist/provider/main.js",
                "dist/sqlite/sqlite.indexed.collections.js",
                "dist/sqlite/sqlite.persistence.store.js",
                "dist/contract/validation.js",
                "dist/server/persistence.behavior.js",
                "dist/server/declaration.js",
            ],
        ],
        ["cache", cacheRoot, ["packages/mcp-cache/dist/index.js"]],
        ["broker", join(brokerRoot, "node/packages/broker"), ["dist/testing/index.js"]],
    ]) {
        report.versions[label] = JSON.parse(await readFile(join(root, "package.json"), "utf8")).version;
        for (const file of paths) report.artifactHashes[label + "/" + file] = hash(await readFile(join(root, file), "utf8"));
    }
    report.artifactHashes.validatorScript = hash(await readFile(fileURLToPath(import.meta.url), "utf8"));
    report.artifactHashes.cacheWorkerScript = hash(await readFile(cacheWorkerScript, "utf8"));
    for (const name of ["@cyanmycelium/mcp-core", "@cyanmycelium/mcp-broker-provider", "@cyanmycelium/mcp-uns"]) {
        const packageDirectory = join(cacheRoot, "node_modules", ...name.split("/"));
        report.versions["cache-worker/" + name] = JSON.parse(await readFile(join(packageDirectory, "package.json"), "utf8")).version;
        report.artifactHashes["cache-worker/" + name] = hash(await readFile(join(packageDirectory, "dist/index.js"), "utf8"));
    }
    report.versions.node = process.version;
    broker = await startTestBroker({
        callers: { gateway: { service: "m3-gateway" }, blue: {}, red: {}, operator: {} },
        providers: {
            telemetry: { allowedResources: ["/tenants/**"] },
            persistence: { allowedResources: [ROOT + "/**"] },
            cache: { allowedResources: [CACHE + "/**"] },
            business: {},
        },
        policy: {
            roles: {
                transport: { capabilities: ["mcp.tools.list", "mcp.tools.call"] },
                telemetry: { capabilities: ["telemetry.read"] },
                operations: { capabilities: ["telemetry.read", "telemetry.operations.read", "broker.providers.read", "persistence.read", "persistence.admin"] },
                primary: { capabilities: ["persistence.read", "persistence.write"] },
                cache: { capabilities: ["cache.read", "cache.write"] },
            },
            assignments: [
                ...["user:blue", "user:red", "user:operator", "service:m3-gateway"].map((subject) => ({ subject, role: "transport", resource: "/**" })),
                { subject: "user:blue", role: "telemetry", resource: "/tenants/" + tenants[0] },
                { subject: "user:red", role: "telemetry", resource: "/tenants/" + tenants[1] },
                { subject: "user:operator", role: "operations", resource: "/**" },
                { subject: "service:m3-gateway", role: "primary", resource: ROOT + "/**" },
                { subject: "service:m3-gateway", role: "cache", resource: CACHE + "/**" },
            ],
            slotResources: { [slots.persistence]: ROOT + "/slot", [slots.cache]: CACHE + "/slot", [slots.gateway]: "/tenants", [businessSlot]: "/m3/business" },
        },
        configure(builder) {
            builder.withProviderPrincipals([
                { id: "telemetry", secret: credentials.gateway, allowedResources: ["/tenants/**"] },
                { id: "persistence", secret: credentials.persistence, allowedResources: [ROOT + "/**"] },
                { id: "cache", secret: credentials.cache, allowedResources: [CACHE + "/**"] },
                { id: "business", secret: credentials.business },
            ]);
            builder.withTelemetry({
                brokerRequests: { serviceName: "m3-broker-loop-proof", serviceInstanceId: "m3-broker-instance", excludedSlots: [slots.persistence, slots.cache, slots.gateway] },
                queueCapacity: 32,
                batchSize: 8,
                exporter: {
                    export: (records) => {
                        assert(telemetryExporter, "No eligible requests before broker-loop profile");
                        return telemetryExporter.export(records);
                    },
                },
            });
        },
    });
    usedPorts.add(Number(new URL(broker.url).port));
    assert(![3000, 3001].includes(Number(new URL(broker.url).port)));
    const inspector = await connect("_broker", "operator");
    for (const [name, args] of [
        ["broker_info", {}],
        ["broker_guide", { topic: "index" }],
        ["broker_diagnose", {}],
        ["providers_list", {}],
    ])
        assert((await inspector.callTool(name, args)).isError !== true);

    phase = "ack-and-cache";
    await startProfile("durable");
    const acknowledgements = [];
    for (const [index, tenant] of tenants.entries()) acknowledgements.push(await emitCohort(tenant, "durable", index * 10));
    const originals = new Map();
    for (const tenant of tenants) {
        const values = await allSignals(tenant);
        verify(values, tenant, 4);
        originals.set(tenant, values);
    }
    const beforeHit = (await storage()).cache.statistics.hits;
    await allSignals(tenants[0]);
    const afterHit = (await storage()).cache.statistics.hits;
    check(afterHit > beforeHit, "real-cache-hit-observed-through-storage-status", { hitDelta: afterHit - beforeHit });
    await allSignals(tenants[1]);
    const denied = await active.blue.callTool("otel_query_logs", { tenantId: tenants[1], from: "0", to: "18446744073709551615", limit: 2 });
    check(denied.isError === true && denied.structuredContent === undefined, "blue-cannot-read-red-even-with-warm-cache");
    const firstPage = await tool(active.operator, "otel_query_logs", { tenantId: tenants[0], from: "0", to: "18446744073709551615", limit: 1 });
    assert(firstPage.nextCursor);
    const oldCursor = firstPage.nextCursor;
    const oldSecondPage = await tool(active.operator, "otel_query_logs", { tenantId: tenants[0], from: "0", to: "18446744073709551615", limit: 1, cursor: oldCursor });
    check(
        firstPage.items.length === 1 && oldSecondPage.items.length === 1 && firstPage.items[0].id !== oldSecondPage.items[0].id && !oldSecondPage.nextCursor,
        "issued-cursor-works-before-process-restart",
        { distinctPages: 2, records: 2 }
    );
    const firstProcesses = [active.gateway.pid, active.persistence.pid, active.cache.pid];
    await stopActive();
    report.phases.forcedStopPrivacy = await diskPrivacy(profile.directory);
    await startProcesses();
    const restartedProcesses = [active.gateway.pid, active.persistence.pid, active.cache.pid];
    check(
        firstProcesses.every((pid, index) => pid !== restartedProcesses[index]),
        "all-three-workers-really-restarted-with-cold-cache",
        { distinctProcesses: 3, cacheFresh: true }
    );
    const coldBefore = (await storage()).cache.statistics;
    for (const tenant of tenants) {
        const restored = await allSignals(tenant);
        verify(restored, tenant, 4);
        assert.deepEqual(
            restored.map((record) => [record.id, hash(record)]).sort(),
            originals
                .get(tenant)
                .map((record) => [record.id, hash(record)])
                .sort()
        );
    }
    const coldAfter = (await storage()).cache.statistics;
    check(coldAfter.misses > coldBefore.misses, "cold-cache-reloads-identical-records-from-same-sqlite", { restoredRecords: 8, missDelta: coldAfter.misses - coldBefore.misses });
    const cursorReply = await active.operator.callTool("otel_query_logs", { tenantId: tenants[0], from: "0", to: "18446744073709551615", limit: 1, cursor: oldCursor });
    check(cursorReply.isError === true, "previous-gateway-cursor-is-invalid-after-process-restart");
    report.phases.durability = {
        acknowledgements,
        retainedIds: [...originals.values()].flat().map((record) => pseudo(record.id)),
        exactNanoseconds: true,
        payloadHashesUnchanged: true,
    };

    phase = "cache-unavailable";
    const cacheErrorsBefore = (await storage()).cache.statistics.errors;
    await terminate(active.cache);
    await until(() => !broker.tunnel.getProviderInfo(slots.cache)?.connected, "Cache process disconnected");
    await emitCohort(tenants[0], "cache-offline", 40);
    const offline = await allSignals(tenants[0], { attributes: { cohort: "cache-offline" } });
    verify(offline, tenants[0], 4);
    check((await storage()).cache.statistics.errors > cacheErrorsBefore, "cache-failure-is-visible-with-durable-ingestion-and-reads", { acceptedRecords: 4 });

    phase = "primary-unavailable";
    await terminate(active.persistence);
    await until(() => !broker.tunnel.getProviderInfo(slots.persistence)?.connected, "Primary process disconnected");
    const unavailable = fixture("logs", tenants[0], "primary-offline-not-acknowledged", 60);
    const failure = await fetch(active.address + "/v1/logs", {
        method: "POST",
        headers: { "content-type": "application/json", authorization: "Bearer " + credentials.blue },
        body: JSON.stringify(unavailable.payload),
        signal: AbortSignal.timeout(6000),
    });
    check(failure.status !== 200 && [503, 504].includes(failure.status), "unavailable-primary-never-receives-optimistic-http-200", {
        httpStatus: failure.status,
        deliveryClaim: "not acknowledged; no exactly-once claim",
    });
    await stopActive();
    await startProcesses();
    check(
        (await all("logs", tenants[0], { attributes: { cohort: "primary-offline-not-acknowledged" } })).length === 0,
        "controlled-disconnected-primary-attempt-is-not-present-after-recovery"
    );
    await stopActive();

    phase = "retention-during-downtime";
    await startProfile("retention", 20000);
    await emitCohort(tenants[0], "old", 80);
    const old = await allSignals(tenants[0], { attributes: { cohort: "old" } });
    verify(old, tenants[0], 4);
    const oldMetadata = await tool(active.backendClient, "persistence.collections.query", {
        namespace: profile.namespace,
        collection: "telemetry",
        ids: old.map((record) => record.id),
        projection: "ids",
        limit: 10,
        filters: [{ index: "tenantId", op: "eq", value: tenants[0] }],
    });
    assert(!oldMetadata.nextCursor && oldMetadata.items.length === 4);
    const oldLatestStored = Math.max(...oldMetadata.items.map((entry) => entry.storedAtMs));
    await delay(6000);
    const freshAck = await emitCohort(tenants[0], "fresh", 90);
    const fresh = await allSignals(tenants[0], { attributes: { cohort: "fresh" } });
    verify(fresh, tenants[0], 4);
    await stopActive();
    await startProcesses();
    const oldRecovered = await allSignals(tenants[0], { attributes: { cohort: "old" } });
    assert.deepEqual(oldRecovered.map((item) => item.id).sort(), old.map((item) => item.id).sort());
    const expireAfter = oldLatestStored + 20000 + 250;
    if (Date.now() < expireAfter) await delay(expireAfter - Date.now());
    assert(Date.now() < freshAck.completedAtMs + 20000 - 500, "Fresh retention cohort still has a valid observation window");
    check((await allSignals(tenants[0], { attributes: { cohort: "old" } })).length === 0, "retention-prunes-old-records-across-process-downtime");
    const retainedFresh = await allSignals(tenants[0], { attributes: { cohort: "fresh" } });
    verify(retainedFresh, tenants[0], 4);
    assert.deepEqual(retainedFresh.map((item) => item.id).sort(), fresh.map((item) => item.id).sort());
    const prune = await tool(active.backendClient, "persistence.collections.prune", {
        namespace: profile.namespace,
        collection: "telemetry",
        beforeStoredAtMs: Date.now(),
        limit: 100,
        idempotencyKey: random(),
    });
    assert.equal(prune.deleted, 4);
    assert.equal(prune.hasMore, false);
    await allSignals(tenants[0]);
    const retainedStatus = await storage();
    const globalRetention = await tool(active.backendClient, "persistence.collections.status", { namespace: profile.namespace, collection: "telemetry" });
    check(retainedStatus.records === 4 && globalRetention.expired >= 4, "retention-metadata-and-fresh-records-agree", {
        retained: retainedStatus.records,
        expiredGlobal: globalRetention.expired,
        physicallyDeletedRows: prune.deleted,
    });
    await stopActive();
    report.phases.retention = {
        retentionMs: 20000,
        cohortDelayMs: 6000,
        oldRestoredBeforeExpiry: oldRecovered.length,
        oldAfterExpiry: 0,
        freshRetained: 4,
        diskPrivacy: await diskPrivacy(profile.directory),
    };
    phase = "persistent-broker-feedback-exclusions";
    assert.equal(broker.tunnel.getTelemetryStats().accepted, 0, "All earlier backend and monitoring calls must be excluded");
    await startProfile("broker-loop");
    telemetryExporter = new OtlpHttpTraceExporter({ endpoint: active.address + "/v1/traces", headers: { authorization: "Bearer " + credentials.brokerExport }, timeoutMs: 2000 });
    class BusinessBehavior extends McpBehaviorBase {
        constructor() {
            super({ namespace: "m3-business" });
        }
        getResources() {
            return [];
        }
        getResourceTemplates() {
            return [];
        }
        getTools() {
            return [{ name: "controlled_business", description: "Synthetic local no-model operation", inputSchema: { type: "object", properties: {} } }];
        }
        async executeToolAsync() {
            return { isError: false, content: [{ type: "text", text: "synthetic controlled reply" }] };
        }
    }
    const businessTransport = new DirectTransport(broker.providerUrl(businessSlot), { secret: credentials.business });
    const businessServer = new McpServerBuilder().withName(businessSlot).withTransport(businessTransport).register(new BusinessBehavior()).build();
    business = { server: businessServer, transport: businessTransport };
    await businessServer.start();
    await until(() => broker.tunnel.getProviderInfo(businessSlot)?.connected, "Controlled business provider accepted");
    const businessClient = await connect(businessSlot, "operator");
    await until(() => {
        const stats = broker.tunnel.getTelemetryStats();
        return stats.accepted === stats.exported && stats.queued === 0;
    }, "Business handshake telemetry drained");
    const baseline = broker.tunnel.getTelemetryStats().accepted;
    const loopTrace = randomBytes(16).toString("hex"),
        loopParent = randomBytes(8).toString("hex");
    const businessReply = await businessClient.request("tools/call", {
        name: "controlled_business",
        arguments: {},
        _meta: { traceparent: "00-" + loopTrace + "-" + loopParent + "-01" },
    });
    assert.equal(businessReply.isError, false);
    const loopRecord = await until(async () => {
        const trace = await tool(active.operator, "otel_get_trace", { tenantId: tenants[0], traceId: loopTrace, limit: 10 });
        return trace.spans.find((item) => item.payload.name === "mcp.broker.request");
    }, "Real broker self-span readable from persistent gateway");
    const loopAttrs = Object.fromEntries(loopRecord.payload.attributes.map((item) => [item.key, item.value.stringValue ?? item.value.boolValue]));
    assert.equal(loopRecord.payload.parentSpanId, loopParent);
    assert.equal(loopRecord.sourceId, "m3-broker-source");
    assert.equal(loopAttrs["mcp.broker.slot"], businessSlot);
    assert.equal(loopAttrs["rpc.method"], "tools/call");
    assert.equal(loopAttrs["mcp.broker.reply.observed"], true);
    await until(() => {
        const stats = broker.tunnel.getTelemetryStats();
        return stats.accepted === stats.exported && stats.queued === 0;
    }, "Persistent broker telemetry drained");
    const stable = broker.tunnel.getTelemetryStats().accepted;
    assert.equal(stable - baseline, 1);
    await delay(300);
    const loopRows = await all("traces", tenants[0]);
    assert.equal(loopRows.length, stable);
    assert(loopRows.every((record) => record.payload.attributes.find((item) => item.key === "mcp.broker.slot")?.value.stringValue === businessSlot));
    const afterWindow = broker.tunnel.getTelemetryStats();
    check(afterWindow.accepted === stable && afterWindow.queued === 0 && afterWindow.exportErrors === 0, "persistent-monitoring-backend-and-query-slots-do-not-recurse", {
        excludedSlots: [slots.persistence, slots.cache, slots.gateway],
        handshakeSpans: baseline,
        businessToolSpans: stable - baseline,
        observationWindowMs: 300,
        acceptedStable: stable,
        exported: afterWindow.exported,
        queued: afterWindow.queued,
        backendOrQuerySpans: 0,
    });
    await businessServer.stop();
    businessTransport.close();
    business = undefined;
    await stopActive();
    report.emissions = emissions;
    report.status = "PASS";
}
const watchdog = setTimeout(() => {
    report.status = "FAIL";
    report.failure = { phase, reason: "Global 120 s deadline exceeded" };
    for (const handle of children) if (!handle.exited) handle.child.kill("SIGKILL");
    void writeFile(join(output, "m3-results.json"), JSON.stringify(report, null, 2) + "\n", "utf8").finally(() => process.exit(1));
}, 120000);
try {
    await main();
} catch (error) {
    report.status = "FAIL";
    report.failure = {
        phase,
        category: error?.name ?? "Unknown",
        reason: error instanceof assert.AssertionError ? "Strict assertion failed" : "Controlled fixture step failed",
        diagnostic: pseudo(error?.message ?? error),
    };
    report.childDiagnostics = children.map((handle) => ({
        role: handle.label,
        exited: handle.exited,
        code: handle.code,
        outputBytes: handle.outputBytes,
        outputTruncated: handle.outputTruncated,
        text: safeDiagnostic(handle.lines.join("")),
    }));
    process.exitCode = 1;
} finally {
    let brokerStopped = false;
    try {
        await business?.server.stop();
        business?.transport.close();
        for (const client of clients) client.disconnect();
        await Promise.all(children.map(terminate));
        await broker?.stop();
        brokerStopped = true;
    } catch {
        report.status = "FAIL";
        report.cleanupFailed = true;
        process.exitCode = 1;
    }
    clearTimeout(watchdog);
    report.cleanup = {
        ownedChildProcessesRunning: children.filter((handle) => !handle.exited).length,
        knownClientsDisconnected: clients.every((client) => !client.isConnected),
        brokerStopped,
        brokerActiveRequests: broker?.tunnel.getBrokerRequestTelemetryStats()?.active ?? 0,
        brokerActiveStreams: broker?.tunnel.getBrokerRequestTelemetryStats()?.activeStreams ?? 0,
        brokerQueuedSpans: broker?.tunnel.getTelemetryStats().queued ?? 0,
    };
    if (
        report.cleanup.ownedChildProcessesRunning !== 0 ||
        !report.cleanup.knownClientsDisconnected ||
        !brokerStopped ||
        report.cleanup.brokerActiveRequests !== 0 ||
        report.cleanup.brokerActiveStreams !== 0 ||
        report.cleanup.brokerQueuedSpans !== 0
    ) {
        report.status = "FAIL";
        process.exitCode = 1;
    }
    report.processes = childSnapshots;
    report.elapsedMs = Math.round(performance.now() - started);
    report.finishedAt = new Date().toISOString();
    report.suppressedFixtureLogs = suppressed;
    privateAbsent(report);
    await mkdir(output, { recursive: true });
    await writeFile(join(output, "m3-results.json"), JSON.stringify(report, null, 2) + "\n", "utf8");
    Object.assign(console, originalConsole);
    console.log(JSON.stringify({ status: report.status, checks: report.checks.length, report: "m3-results.json", ...(report.failure ? { failure: report.failure } : {}) }));
}
