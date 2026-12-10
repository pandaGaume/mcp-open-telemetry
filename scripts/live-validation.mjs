import { createHmac, randomBytes } from "node:crypto";
import { spawn, execFile } from "node:child_process";
import { access, mkdir, readFile, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { McpClient } from "@cyanmycelium/mcp-core";
import { StreamableHttpTransport } from "@cyanmycelium/mcp-core/node";
import { startTestBroker } from "@cyanmycelium/mcp-broker/testing";
import { TelemetryGateway } from "../dist/index.js";

const execFileAsync = promisify(execFile);
const root = new URL("../", import.meta.url);
const salt = randomBytes(32);
async function resolveNative(name) {
    const override = process.env[`${name.toUpperCase()}_BIN`];
    if (override) return override;
    if (process.platform !== "win32") return name;
    try {
        const found = await execFileAsync("where.exe", [`${name}.exe`], { windowsHide: true, timeout: 10000 });
        const executable = found.stdout.split(/\r?\n/).find((entry) => /\.exe$/i.test(entry.trim()));
        if (executable) return executable.trim();
    } catch {
        /* The documented npm Claude shim may not expose an exe on PATH. */
    }
    if (name === "claude" && process.env.APPDATA) {
        const executable = join(process.env.APPDATA, "npm", "node_modules", "@anthropic-ai", "claude-code", "bin", "claude.exe");
        try {
            await access(executable);
            return executable;
        } catch {
            /* Return a normal PATH lookup below. */
        }
    }
    return `${name}.exe`;
}
const binaries = Object.fromEntries(await Promise.all(["claude", "codex"].map(async (name) => [name, await resolveNative(name)])));
const lifecycleValidation = process.argv.includes("--lifecycle");
const lifecycleAdapters = lifecycleValidation ? { claude: await import("./lifecycle/claude.mjs"), codex: await import("./lifecycle/codex.mjs") } : null;
const durationLimitMs = lifecycleValidation ? 300_000 : 180_000;
const reportRelativePath = lifecycleValidation ? "docs/integrations/lifecycle-results.json" : "docs/integrations/live-results.json";
const task =
    "This is a small local telemetry validation task. Work only in the specified sample directory. Read sum.mjs and sum.test.mjs. Fix sum(a, b) so it adds rather than subtracts. Run node --test sum.test.mjs and complete the turn with a short result. Do not install packages, use the network, call MCP tools, create subagents, read credentials, change authentication, or edit any other files.";
const taskFor = (directory) =>
    `${task}\nSample directory (absolute): ${directory}\nFiles: ${directory}sum.mjs and ${directory}sum.test.mjs. If the default command launcher fails before execution, report its exact error rather than claiming the test ran.`;
const initialCode = "export function sum(a, b) {\n    return a - b;\n}\n";
const testCode =
    "import assert from 'node:assert/strict';\nimport { test } from 'node:test';\nimport { sum } from './sum.mjs';\ntest('adds positive and negative inputs', () => {\n    assert.equal(sum(2, 3), 5);\n    assert.equal(sum(-2, 3), 1);\n});\n";
const progress = (event, details = {}) => console.log(JSON.stringify({ event, ...details }));
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function pseudonym(value, length = 24) {
    return createHmac("sha256", salt).update(String(value)).digest("hex").slice(0, length);
}

async function native(binary, args, options = {}) {
    const started = Date.now();
    return new Promise((resolve) => {
        const environment = {
            ...process.env,
            ...(binary === binaries.claude ? { DISABLE_AUTOUPDATER: "1", FORCE_AUTOUPDATE_PLUGINS: "0", CLAUDE_CODE_DISABLE_OFFICIAL_MARKETPLACE_AUTOINSTALL: "1" } : {}),
            ...options.env,
        };
        const child = spawn(binary, args, {
            cwd: options.cwd,
            env: environment,
            windowsHide: true,
            stdio: [options.onEvent || options.onStart ? "pipe" : "ignore", "pipe", "pipe"],
        });
        let output = "",
            errorOutput = "",
            bytes = 0,
            stdoutBytes = 0,
            stderrBytes = 0,
            dialogueFailure = null,
            pendingLine = "",
            timedOut = false;
        const control = {
            send(value) {
                if (child.stdin && !child.stdin.destroyed && !child.stdin.writableEnded) child.stdin.write(JSON.stringify(value) + "\n");
            },
            close() {
                child.stdin?.end();
            },
        };
        const invoke = (callback, event) => {
            try {
                callback?.(event, control);
            } catch {
                dialogueFailure = "dialogue-controller-error";
                control.close();
            }
        };
        child.stdin?.on("error", () => {
            dialogueFailure ??= "dialogue-input-closed";
        });
        const collect = (chunk) => {
            bytes += chunk.length;
            stdoutBytes += chunk.length;
            if (output.length < 2 * 1024 * 1024) output += chunk.toString("utf8");
            if (options.onEvent && dialogueFailure !== "dialogue-line-limit") {
                pendingLine += chunk.toString("utf8");
                let newline;
                while ((newline = pendingLine.indexOf("\n")) !== -1) {
                    const line = pendingLine.slice(0, newline);
                    pendingLine = pendingLine.slice(newline + 1);
                    let event;
                    try {
                        event = JSON.parse(line);
                    } catch {
                        continue;
                    }
                    invoke(options.onEvent, event);
                }
                if (pendingLine.length > 2 * 1024 * 1024) {
                    dialogueFailure = "dialogue-line-limit";
                    pendingLine = "";
                    control.close();
                }
            }
        };
        child.stdout.on("data", collect);
        child.stderr.on("data", (chunk) => {
            bytes += chunk.length;
            stderrBytes += chunk.length;
            if (errorOutput.length < 2 * 1024 * 1024) errorOutput += chunk.toString("utf8");
        });
        invoke(options.onStart ? (_event, api) => options.onStart(api) : null, null);
        const timeout = setTimeout(() => {
            timedOut = true;
            if (process.platform === "win32" && child.pid) execFile("taskkill", ["/PID", String(child.pid), "/T", "/F"], { windowsHide: true }, () => {});
            else child.kill("SIGTERM");
        }, options.timeoutMs ?? durationLimitMs);
        child.once("error", (error) => {
            clearTimeout(timeout);
            resolve({
                exitCode: null,
                timedOut,
                durationMs: Date.now() - started,
                outputBytes: bytes,
                pid: child.pid ?? null,
                startedAt: new Date(started).toISOString(),
                closedAt: new Date().toISOString(),
                outputTruncated: stdoutBytes > 2 * 1024 * 1024 || stderrBytes > 2 * 1024 * 1024,
                dialogueFailure,
                launchError: ["ENOENT", "EACCES", "EPERM"].includes(error.code) ? error.code : "launch-failed",
                output: "",
            });
        });
        child.once("close", (exitCode) => {
            clearTimeout(timeout);
            resolve({
                exitCode,
                timedOut,
                durationMs: Date.now() - started,
                outputBytes: bytes,
                pid: child.pid ?? null,
                startedAt: new Date(started).toISOString(),
                closedAt: new Date().toISOString(),
                outputTruncated: stdoutBytes > 2 * 1024 * 1024 || stderrBytes > 2 * 1024 * 1024,
                dialogueFailure,
                output: output + "\n" + errorOutput,
            });
        });
    });
}

async function identity(name) {
    const result = await native(binaries[name], name === "claude" ? ["auth", "status", "--json"] : ["login", "status"], { timeoutMs: 15_000 });
    if (name === "claude") {
        try {
            const status = JSON.parse(result.output);
            return {
                loggedIn: status.loggedIn === true,
                method: ["none", "claude.ai", "oauth_token", "api_key", "api_key_helper", "third_party"].includes(status.authMethod) ? status.authMethod : "unknown",
            };
        } catch {
            return { loggedIn: false, method: "unavailable", exitCode: result.exitCode };
        }
    }
    return {
        loggedIn: /Logged in using ChatGPT/i.test(result.output),
        method: /Logged in using ChatGPT/i.test(result.output) ? "ChatGPT" : /API key/i.test(result.output) ? "api-key" : "unavailable",
        exitCode: result.exitCode,
    };
}

function failureCategory(result) {
    if (result.launchError) return result.launchError;
    if (result.timedOut) return "native-process-timeout";
    if (result.exitCode === 0) return undefined;
    if (/not logged in|please.*(?:login|log in)|authentication|unauthorized|no api key|invalid api key|401/i.test(result.output)) return "authentication-unavailable";
    if (/network|connect|timed out|error sending request/i.test(result.output)) return "network-or-service-unavailable";
    if (/config|toml|unknown.*field/i.test(result.output)) return "native-configuration-error";
    return "native-command-failed";
}

function nativeDiagnostics(output, secrets = []) {
    const items = [];
    for (const line of output.split(/\r?\n/)) {
        try {
            const event = JSON.parse(line);
            const item = event.item;
            if (item?.type === "agent_message" && typeof item.text === "string") items.push(item.text);
            if (event.type === "error" && typeof event.message === "string") items.push(event.message);
            if (event.type === "result" && typeof event.result === "string") items.push(event.result);
        } catch {
            /* Native progress lines are not persisted. */
        }
    }
    let text = items.at(-1) ?? "No final native diagnostic message";
    for (const secret of secrets) text = text.replaceAll(secret, "[ingestion-token]");
    text = text
        .replace(/[A-Za-z]:[\\/][^\n\r"'<>]+/g, "[local-path]")
        .replace(/[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/gi, "[email]")
        .replace(/\b[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}\b/gi, "[identifier]");
    return text.slice(0, 2000);
}

const safeString = (value) => typeof value === "string" && /^[a-zA-Z0-9_.:+/ -]{1,160}$/.test(value) && !/@|[\\]|:\//.test(value);
function anyValue(value) {
    if (!value || typeof value !== "object") return undefined;
    for (const key of ["intValue", "doubleValue", "boolValue"]) if (value[key] !== undefined) return { [key]: value[key] };
    if (safeString(value.stringValue)) return { stringValue: value.stringValue };
    return undefined;
}
const identityKey =
    /(?:^|[._])(?:user|account|organization|conversation|session|thread|turn|agent|request|call|instance|process)(?:[._]|$).*?(?:id|uuid)$|^(?:session|conversation|thread|turn|agent|user|request|call)[._]id$/i;
const safeAttributeKey =
    /^(?:service\.(?:name|namespace|version)|telemetry\.sdk\.[a-z_]+|deployment\.environment(?:\.name)?|event\.(?:name|sequence)|environment|model|model_provider|tool_name|tool\.name|gen_ai\.(?:operation\.name|request\.model|response\.model|tool\.name|usage\.[a-z_]+)|(?:input|output|cached|cache_creation|cache_read|reasoning|total)_tokens|token_count|duration_ms|latency_ms|success|decision|decision_type|decision_source|error_type|type|unit|prompt_length|response_length|num_tokens|conversation_count|status|action|previous_status|turn_kind|agent_type|subagent_type|tool|tool_namespace|outcome|phase|stage|query_source_safe|agent_name)$/;

function sanitizeAttributes(attributes) {
    if (!Array.isArray(attributes)) return undefined;
    return attributes.flatMap((attribute) => {
        if (!attribute || typeof attribute.key !== "string") return [];
        if (identityKey.test(attribute.key)) {
            const value = attribute.value?.stringValue ?? attribute.value?.intValue;
            return value === undefined ? [] : [{ key: attribute.key, value: { stringValue: `id-${pseudonym(value)}` } }];
        }
        if (!safeAttributeKey.test(attribute.key)) return [];
        const value = anyValue(attribute.value);
        return value ? [{ key: attribute.key, value }] : [];
    });
}

function sanitize(value, key = "") {
    if (value === null || typeof value === "boolean" || typeof value === "number") return value;
    if (typeof value === "string") {
        if (/^(?:traceId|spanId|parentSpanId)$/.test(key)) return value ? pseudonym(value, value.length) : "";
        if (/^(?:id|serviceId)$/.test(key)) return `id-${pseudonym(value)}`;
        if (["sourceId", "tenantId", "signal", "transport", "timeOrigin"].includes(key)) return value;
        if (/^(?:timeUnixNano|observedTimeUnixNano|startTimeUnixNano|endTimeUnixNano|asInt|count|zeroCount|intValue|bucketCounts)$/.test(key) && /^-?\d+$/.test(value))
            return value;
        if (key === "receivedAt" && /^\d{4}-\d\d-\d\dT/.test(value)) return value;
        if (["name", "eventName", "unit", "severityText", "version"].includes(key) && safeString(value)) return value;
        if (["doubleValue", "asDouble", "sum", "min", "max", "value"].includes(key) && ["NaN", "Infinity", "-Infinity"].includes(value)) return value;
        if (key === "schemaUrl" && value.startsWith("https://opentelemetry.io/schemas/")) return value;
        if (["resourceSchemaUrl", "scopeSchemaUrl"].includes(key) && (value === "" || value.startsWith("https://opentelemetry.io/schemas/"))) return value;
        return undefined;
    }
    if (Array.isArray(value)) return value.map((item) => sanitize(item, key)).filter((item) => item !== undefined);
    if (typeof value === "object") {
        const result = {};
        for (const [field, child] of Object.entries(value)) {
            if (["body", "description", "message", "traceState", "bytesValue"].includes(field)) continue;
            const sanitized = field === "attributes" || field === "filteredAttributes" ? sanitizeAttributes(child) : sanitize(child, field);
            if (sanitized !== undefined) result[field] = sanitized;
        }
        return result;
    }
    return undefined;
}

function attributeEntries(value, output = []) {
    if (!value || typeof value !== "object") return output;
    if (Array.isArray(value)) for (const child of value) attributeEntries(child, output);
    else {
        if (typeof value.key === "string" && value.value && typeof value.value === "object") output.push(value);
        for (const [key, child] of Object.entries(value)) if (key !== "body") attributeEntries(child, output);
    }
    return output;
}

async function mcpPage(client, tool, args) {
    const result = await client.callTool(tool, args);
    if (result.isError) throw new Error(`MCP validation query failed: ${tool}`);
    return result.structuredContent ?? JSON.parse(result.content.find((item) => item.type === "text")?.text ?? "{}");
}

async function recordsFor(client, sourceId, options = {}) {
    const expanded = options.expanded ?? lifecycleValidation;
    const records = {};
    for (const signal of ["logs", "metrics", "traces"]) {
        records[signal] = [];
        let cursor;
        do {
            const page = await mcpPage(client, `otel_query_${signal}`, {
                tenantId: options.tenantId ?? "live-validation",
                sourceId,
                from: "0",
                to: "18446744073709551615",
                limit: expanded ? 100 : 50,
                ...(cursor ? { cursor } : {}),
            });
            records[signal].push(...page.items);
            cursor = page.nextCursor;
        } while (cursor && records[signal].length < (expanded ? 50000 : 5000));
        if (expanded && cursor) throw new Error("Lifecycle observation query limit reached; refusing incomplete coverage");
    }
    return records;
}

function coverage(records, run, taskPassed) {
    const all = Object.values(records).flat();
    const attrs = all.flatMap((record) => attributeEntries(record));
    const keys = [...new Set(attrs.map((entry) => entry.key))].sort();
    const events = [
        ...new Set(
            [...records.logs.map((record) => record.payload.eventName), ...attrs.filter((entry) => entry.key === "event.name").map((entry) => entry.value.stringValue)].filter(
                (value) => safeString(value)
            )
        ),
    ].sort();
    const metricNames = [...new Set(records.metrics.map((record) => record.payload.name).filter((value) => safeString(value)))].sort();
    const spans = [...new Set(records.traces.map((record) => record.payload.name).filter((value) => safeString(value)))].sort();
    const sessions = keys.filter((key) => /(?:session|conversation|thread)[._](?:id|uuid)$|^thread_id$/i.test(key));
    const tokens = keys.filter((key) => /token|usage/.test(key));
    const tools = keys.filter((key) => /tool/.test(key));
    const latency = [];
    let negativeLatencySamples = 0;
    for (const record of all) {
        if (record.timeOrigin === "received") continue;
        const delta = Number(BigInt(Date.parse(record.receivedAt)) * 1_000_000n - BigInt(record.timeUnixNano)) / 1_000_000;
        if (delta < 0) negativeLatencySamples++;
        else latency.push(delta);
    }
    latency.sort((a, b) => a - b);
    const observed = (condition) => (condition ? "PASS" : all.length ? "PARTIAL" : "BLOCKED");
    return {
        counts: Object.fromEntries(Object.entries(records).map(([signal, entries]) => [signal, entries.length])),
        eventNames: events,
        metricNames,
        spanNames: spans,
        attributeKeys: keys.filter((key) => /^(?:[a-zA-Z0-9_.-]){1,160}$/.test(key)),
        sessionIdentifierKeys: sessions,
        tokenUsageKeys: tokens,
        toolActivityKeys: tools,
        eventToIngestionLatencyMs: latency.length
            ? {
                  samples: latency.length,
                  minimum: latency[0],
                  median: latency[Math.floor(latency.length / 2)],
                  maximum: latency.at(-1),
                  negativeLatencySamples,
                  measurement: "Source event timestamp to receiver admission; includes native exporter batching and clock skew.",
              }
            : { status: "NOT TESTED", reason: "No record carrying a source timestamp was received." },
        capabilities: {
            nativeOtlpConnection: observed(all.length > 0),
            sessionIdentification: observed(sessions.length > 0),
            logsAndEvents: observed(records.logs.length > 0),
            metrics: observed(records.metrics.length > 0),
            traces: observed(records.traces.length > 0),
            toolActivity: observed(tools.length > 0 || events.some((event) => /tool/.test(event))),
            tokenUsage: tokens.length > 0 || metricNames.some((name) => /token/.test(name)) ? "PASS" : !taskPassed ? "NOT TESTED" : "PARTIAL",
            agentLifecycleCoverage: all.length ? "PARTIAL" : "BLOCKED",
            taskCompleted: taskPassed ? "PASS" : "BLOCKED",
        },
        status: taskPassed && all.length ? "PARTIAL" : all.length ? "PARTIAL" : "BLOCKED",
        limitation: taskPassed
            ? "Only directly received records are reported. One harmless single-turn task was validated; full lifecycle and subagent coverage were not tested. Missing events are not reconstructed or inferred."
            : "Only directly received records are reported. Missing events are not reconstructed or inferred. A native launch or task execution failure limits the lifecycle validation.",
        failureCategory: failureCategory(run) ?? null,
    };
}

async function prepareSample(name) {
    const directory = new URL(`.local/live-validation/${lifecycleValidation ? "lifecycle/" : ""}${name}/`, root);
    await mkdir(directory, { recursive: true });
    await writeFile(new URL("sum.mjs", directory), initialCode);
    await writeFile(new URL("sum.test.mjs", directory), testCode);
    return fileURLToPath(directory);
}

function claudeEnvironment(endpoint, token) {
    return {
        ...process.env,
        DISABLE_AUTOUPDATER: "1",
        CLAUDE_CODE_ENABLE_TELEMETRY: "1",
        CLAUDE_CODE_ENHANCED_TELEMETRY_BETA: "1",
        OTEL_LOGS_EXPORTER: "otlp",
        OTEL_METRICS_EXPORTER: "otlp",
        OTEL_TRACES_EXPORTER: "otlp",
        OTEL_EXPORTER_OTLP_PROTOCOL: "http/protobuf",
        OTEL_EXPORTER_OTLP_ENDPOINT: endpoint,
        OTEL_EXPORTER_OTLP_LOGS_ENDPOINT: `${endpoint}/v1/logs`,
        OTEL_EXPORTER_OTLP_METRICS_ENDPOINT: `${endpoint}/v1/metrics`,
        OTEL_EXPORTER_OTLP_TRACES_ENDPOINT: `${endpoint}/v1/traces`,
        OTEL_EXPORTER_OTLP_HEADERS: `Authorization=Bearer ${token}`,
        OTEL_LOGS_EXPORT_INTERVAL: "1000",
        OTEL_METRIC_EXPORT_INTERVAL: "1000",
        OTEL_TRACES_EXPORT_INTERVAL: "1000",
        OTEL_LOG_USER_PROMPTS: "0",
        OTEL_LOG_ASSISTANT_RESPONSES: "0",
        OTEL_LOG_TOOL_DETAILS: "0",
        OTEL_LOG_TOOL_CONTENT: "0",
        OTEL_LOG_RAW_API_BODIES: "0",
        OTEL_LOG_MANAGED_SETTINGS: "0",
        OTEL_METRICS_INCLUDE_ACCOUNT_UUID: "false",
        OTEL_RESOURCE_INCLUDE_HOST: "0",
    };
}

function codexArguments(directory, endpoint, token) {
    const args = ["exec", "--ephemeral", "--sandbox", "workspace-write", "--json", "-C", directory];
    if (process.platform === "win32") args.push("-c", 'windows.sandbox="mxc"');
    for (const override of [
        'otel.environment="cyan-validation"',
        "otel.log_user_prompt=false",
        "otel.log_agent_responses=false",
        "otel.log_guardian_assessments=false",
        "otel.log_sse_deltas=false",
        "otel.tool_result.max_bytes=0",
        "check_for_update_on_startup=false",
    ])
        args.push("-c", override);
    for (const [key, signal] of [
        ["exporter", "logs"],
        ["metrics_exporter", "metrics"],
        ["trace_exporter", "traces"],
    ])
        args.push("-c", `otel.${key}={otlp-http={endpoint="${endpoint}/v1/${signal}",protocol="binary",headers={Authorization="Bearer ${token}"}}}`);
    args.push(taskFor(directory));
    return args;
}

async function main() {
    const requested = process.argv[2];
    const names = requested === "claude" || requested === "codex" ? [requested] : ["claude", "codex"];
    const broker = await startTestBroker({ callers: { observer: {} }, providers: { telemetry: { allowedResources: ["/opentelemetry", "/tenants/**"] } } });
    const credentials = Object.fromEntries(names.map((name) => [name, randomBytes(24).toString("hex")]));
    const gateway = new TelemetryGateway({
        receiver: { port: 0, sources: names.map((name) => ({ sourceId: name, tenantId: "live-validation", token: credentials[name] })), maxRequestsPerSourcePerMinute: 6000 },
        storage: { maxRecords: lifecycleValidation ? 80000 : 20000, maxBytes: (lifecycleValidation ? 128 : 32) * 1024 * 1024 },
        broker: { url: broker.wsUrl, secret: broker.providerSecret("telemetry"), reconnectDelayMs: 100 },
    });
    let client;
    try {
        await gateway.start();
        const deadline = Date.now() + 8000;
        while (!["declared", "serving"].includes(gateway.brokerStatus().state)) {
            if (Date.now() > deadline) throw new Error("Gateway provider did not declare during live-test startup");
            await sleep(50);
        }
        client = new McpClient(
            { name: "native-telemetry-validation", version: "1" },
            new StreamableHttpTransport(broker.mcpUrl("opentelemetry"), { headers: broker.bearer("observer"), enableGetStream: false }),
            5000
        );
        await client.connect();
        let previousAgents = {};
        try {
            previousAgents = JSON.parse(await readFile(new URL(reportRelativePath, root), "utf8")).agents ?? {};
        } catch {
            /* First live validation. */
        }
        const report = {
            timestamp: new Date().toISOString(),
            milestone: "M2",
            scenario: lifecycleValidation ? "native-lifecycle-and-subagent" : "single-turn-read-edit-test",
            servicePackage: "@cyanmycelium/mcp-open-telemetry",
            configuration: {
                persistentAgentSettingsWritten: false,
                authFilesReadByValidationScript: false,
                sourceCredentials: "Ephemeral random per-source tokens, not persisted",
                originalAuthentication: "Native CLI status checked before and after each run",
                providerModelOverride: false,
                additionalWorkstationBinary: false,
                inferenceByGateway: false,
                telemetryQueries: "Authenticated MCP slot via a real test broker",
            },
            sources: {
                codexSchema: "https://github.com/openai/codex/blob/rust-v0.174.0-alpha.17/codex-rs/core/config.schema.json",
                codex: "https://learn.chatgpt.com/docs/config-file/config-reference",
                claude: "https://code.claude.com/docs/en/monitoring-usage",
            },
            agents: previousAgents,
        };
        for (const name of names) {
            const directory = await prepareSample(name);
            const versionRun = await native(binaries[name], ["--version"], { timeoutMs: 15000 });
            const version = versionRun.output.trim().split("\n")[0]?.slice(0, 100) ?? "unavailable";
            const before = await identity(name);
            progress("native-start", { agent: name, version, authentication: before.method, loggedIn: before.loggedIn });
            const adapter = lifecycleAdapters?.[name];
            const receiverBefore = lifecycleValidation ? gateway.receiver.statistics() : null;
            const defaultClaudeArguments = [
                "--print",
                taskFor(directory),
                "--output-format",
                "json",
                "--no-session-persistence",
                "--allowedTools",
                "Read(./sum.mjs),Read(./sum.test.mjs),Edit(./sum.mjs),Bash(node --test sum.test.mjs)",
            ];
            const run = adapter
                ? await native(
                      binaries[name],
                      adapter.invocation({
                          directory,
                          defaultArgs: name === "claude" ? defaultClaudeArguments : codexArguments(directory, gateway.receiver.address, credentials[name]),
                      }),
                      {
                          cwd: directory,
                          env: name === "claude" ? claudeEnvironment(gateway.receiver.address, credentials[name]) : { OTEL_METRIC_EXPORT_INTERVAL: "1000" },
                      }
                  )
                : name === "claude"
                  ? await native(
                        binaries[name],
                        [
                            "--print",
                            taskFor(directory),
                            "--output-format",
                            "json",
                            "--no-session-persistence",
                            "--allowedTools",
                            "Read(./sum.mjs),Read(./sum.test.mjs),Edit(./sum.mjs),Bash(node --test sum.test.mjs)",
                        ],
                        {
                            cwd: directory,
                            env: claudeEnvironment(gateway.receiver.address, credentials[name]),
                        }
                    )
                  : await native(binaries[name], codexArguments(directory, gateway.receiver.address, credentials[name]), {
                        cwd: directory,
                        env: { OTEL_METRIC_EXPORT_INTERVAL: "1000" },
                    });
            progress("native-finished", { agent: name, exitCode: run.exitCode, timedOut: run.timedOut, failureCategory: failureCategory(run) ?? null, durationMs: run.durationMs });
            const continuation = adapter?.continuation
                ? await adapter.continuation({
                      native,
                      binary: binaries[name],
                      directory,
                      defaultArgs: name === "claude" ? defaultClaudeArguments : codexArguments(directory, gateway.receiver.address, credentials[name]),
                      environment: name === "claude" ? claudeEnvironment(gateway.receiver.address, credentials[name]) : { OTEL_METRIC_EXPORT_INTERVAL: "1000" },
                      pseudonym,
                  })
                : null;
            if (continuation) progress("native-continuation-finished", { agent: name, checks: continuation.checks, execution: continuation.nativeExecution });
            await sleep(3000);
            const after = await identity(name);
            const records = await recordsFor(client, name);
            const check = await native(process.execPath, ["--test", "sum.test.mjs"], { cwd: directory, timeoutMs: 15000 });
            const modified = (await readFile(join(directory, "sum.mjs"), "utf8")) !== initialCode;
            const sampleTestsUnchanged = (await readFile(join(directory, "sum.test.mjs"), "utf8")) === testCode;
            const taskPassed = modified && check.exitCode === 0 && sampleTestsUnchanged && run.exitCode === 0 && !run.timedOut;
            const taskBlocker = taskPassed
                ? null
                : /app runtime provisioning service is unavailable/.test(run.output)
                  ? {
                        category: "native-runtime-unavailable",
                        detail: "The native app CLI reported that its runtime provisioning service is unavailable and refused helper fallback. No task command ran.",
                    }
                  : !before.loggedIn
                    ? { category: "authentication-unavailable", detail: "The existing native installation was not signed in; authentication was not changed." }
                    : { category: failureCategory(run) ?? "native-task-not-completed", detail: "The native process did not complete the sample file change and test." };
            if (!taskPassed) progress("native-diagnostic", { agent: name, message: nativeDiagnostics(run.output, Object.values(credentials)) });
            const result = {
                capturedAt: new Date().toISOString(),
                version,
                nativeExecution: {
                    exitCode: run.exitCode,
                    timedOut: run.timedOut,
                    durationMs: run.durationMs,
                    outputBytes: run.outputBytes,
                    outputTruncated: run.outputTruncated,
                    dialogueFailure: run.dialogueFailure,
                    outputPersisted: false,
                    sampleModified: modified,
                    sampleTestsPassed: check.exitCode === 0,
                    sampleTestsUnchanged,
                    ...(name === "codex" && process.platform === "win32" ? { selectedWindowsSandbox: "mxc" } : {}),
                    ...(adapter ? { nativeSessionPersistence: Boolean(adapter.nativeSessionPersistence) } : {}),
                },
                authenticationBefore: before,
                authenticationAfter: after,
                authenticationUnchanged: JSON.stringify(before) === JSON.stringify(after) ? "PASS" : "FAIL",
                additionalWorkstationBinary: false,
                ...coverage(records, run, taskPassed),
            };
            if (adapter) {
                result.lifecycle = {
                    native: adapter.analyzeNative(run.output, { pseudonym, directory }),
                    otlp: adapter.analyzeTelemetry(records, { attributeEntries, pseudonym }),
                    processShutdown: { exitCode: run.exitCode, timedOut: run.timedOut, status: run.exitCode === 0 && !run.timedOut ? "PASS" : "FAIL" },
                    independentTaskVerification: { modified, testExitCode: check.exitCode, sampleTestsUnchanged, passed: taskPassed },
                    continuation,
                    ingestion: { before: receiverBefore, after: gateway.receiver.statistics(), store: gateway.store.status() },
                };
                if (adapter.correlateSaved) result.lifecycle.correlated = adapter.correlateSaved(result.lifecycle.native, sanitize(records));
                const required = [
                    "sessionStart",
                    "promptSubmission",
                    "modelRequest",
                    "toolExecution",
                    "toolFailure",
                    "toolRecovery",
                    "turnCompletion",
                    "sessionEnd",
                    "subagentStart",
                    "subagentCompletion",
                    "parentChildLink",
                ];
                const receiverAfter = result.lifecycle.ingestion.after;
                const ingestionClean =
                    ["authenticationFailures", "parsingFailures", "overloads", "timeouts", "storageFailures"].every((key) => receiverAfter[key] === receiverBefore[key]) &&
                    ["rejected", "indeterminate"].every((key) => ["logs", "metrics", "traces"].every((signal) => receiverAfter[key][signal] === receiverBefore[key][signal]));
                const executionClean = run.exitCode === 0 && !run.timedOut && !run.outputTruncated && !run.dialogueFailure && result.authenticationUnchanged === "PASS";
                const nativeChecks = result.lifecycle.native.checks ?? {};
                const otlpChecks = result.lifecycle.otlp.checks ?? {};
                const behavioralStages = ["toolFailure", "toolRecovery", "subagentStart", "subagentCompletion", "parentChildLink", "childWait", "delegatedWorkAttribution"];
                const behavioralEvidenceComplete = behavioralStages.every(
                    (stage) => nativeChecks[stage]?.status === "PASS" || otlpChecks[stage]?.status === "PASS" || result.lifecycle.correlated?.checks?.[stage]?.status === "PASS"
                );
                const nativeChildCount =
                    result.lifecycle.native.subagentCalls ?? new Set((result.lifecycle.native.parentChildLinks ?? []).map((link) => link.child).filter(Boolean)).size;
                const otlpChildCount = new Set((result.lifecycle.otlp.parentChildLinks ?? []).map((link) => link.child).filter(Boolean)).size;
                const exactlyOneSubagent = Math.max(nativeChildCount, otlpChildCount) === 1 && nativeChildCount <= 1 && otlpChildCount <= 1;
                const continuationRun = continuation?.nativeExecution;
                const continuationClean = Boolean(
                    continuationRun && continuationRun.exitCode === 0 && !continuationRun.timedOut && !continuationRun.outputTruncated && !continuationRun.dialogueFailure
                );
                result.lifecycle.evidenceIntegrity = {
                    ingestionClean,
                    executionClean,
                    continuationClean,
                    behavioralEvidenceComplete,
                    exactlyOneSubagent,
                    nativeChildCount,
                    otlpChildCount,
                };
                const otlpComplete = required.every((stage) => result.lifecycle.otlp.checks?.[stage]?.status === "PASS");
                result.capabilities.agentLifecycleCoverage =
                    otlpComplete && taskPassed && ingestionClean && executionClean && behavioralEvidenceComplete && exactlyOneSubagent ? "PASS" : "PARTIAL";
                result.capabilities.subagentCoverage = ["subagentStart", "subagentCompletion", "parentChildLink"].every(
                    (stage) => result.lifecycle.otlp.checks?.[stage]?.status === "PASS"
                )
                    ? "PASS"
                    : "PARTIAL";
                result.capabilities.interruption = continuation?.checks?.interruption?.status ?? "NOT TESTED";
                result.capabilities.resumption = continuation?.checks?.resumption?.status ?? "NOT TESTED";
                result.capabilities.exercisedLifecycleScenario =
                    taskPassed &&
                    ingestionClean &&
                    executionClean &&
                    continuationClean &&
                    behavioralEvidenceComplete &&
                    exactlyOneSubagent &&
                    result.capabilities.interruption === "PASS" &&
                    result.capabilities.resumption === "PASS"
                        ? "PASS"
                        : "PARTIAL";
                result.status =
                    otlpComplete &&
                    taskPassed &&
                    ingestionClean &&
                    executionClean &&
                    continuationClean &&
                    behavioralEvidenceComplete &&
                    exactlyOneSubagent &&
                    result.capabilities.interruption === "PASS" &&
                    result.capabilities.resumption === "PASS"
                        ? "PASS"
                        : "PARTIAL";
                result.limitation =
                    "Native client evidence and directly received OTLP evidence are classified separately. Missing lifecycle events are not reconstructed or inferred. The scenario exercises normal completion, a controlled failing test, recovery and a native subagent. A separate native dialogue probes interruption and in-memory resumption. Persisted session resume, forced context compaction and every possible failure are outside this run.";
            }
            result.taskBlocker = taskBlocker;
            if (taskBlocker) result.failureCategory = taskBlocker.category;
            report.agents[name] = result;
            if (Object.values(records).some((entries) => entries.length)) {
                const directory = new URL(`fixtures/${name}/`, root);
                await mkdir(directory, { recursive: true });
                await writeFile(
                    new URL(lifecycleValidation ? "lifecycle.sanitized.json" : "live.sanitized.json", directory),
                    JSON.stringify(
                        {
                            provenance: "Actual native exporter data retrieved through the authenticated MCP interface",
                            capturedAt: new Date().toISOString(),
                            sanitization:
                                "Bodies and arbitrary strings removed; identity and trace fields pseudonymized with an ephemeral HMAC key; schema timestamps and numeric observations preserved",
                            totalObservedCounts: result.counts,
                            sampling: lifecycleValidation
                                ? "Representative bounded native lifecycle records, at most 80 per signal; complete observation counts and coverage are in lifecycle-results.json"
                                : "First 20 records per signal; complete observation counts and coverage are in live-results.json",
                            records: sanitize(
                                adapter?.selectEvidence
                                    ? adapter.selectEvidence(records)
                                    : Object.fromEntries(Object.entries(records).map(([signal, entries]) => [signal, entries.slice(0, 20)]))
                            ),
                        },
                        null,
                        2
                    ) + "\n"
                );
            }
            progress("mcp-observations", {
                agent: name,
                status: result.status,
                counts: result.counts,
                taskPassed,
                authenticationUnchanged: result.authenticationUnchanged,
                eventNames: result.eventNames,
            });
            // Raw native output and in-memory records are not written anywhere.
            run.output = "";
        }
        const reportPath = new URL(reportRelativePath, root);
        await mkdir(new URL(".", reportPath), { recursive: true });
        await writeFile(reportPath, JSON.stringify(report, null, 2) + "\n");
        progress("live-report-written", { file: reportRelativePath, agents: Object.keys(report.agents) });
    } finally {
        client?.disconnect();
        await gateway.stop();
        await broker.stop();
    }
}

export { binaries, native, identity, pseudonym, sanitize, attributeEntries, coverage, recordsFor, claudeEnvironment, codexArguments };

const directPath = process.argv[1] ? resolve(process.argv[1]) : "";
const modulePath = fileURLToPath(import.meta.url);
if (process.platform === "win32" ? directPath.toLowerCase() === modulePath.toLowerCase() : directPath === modulePath) await main();
