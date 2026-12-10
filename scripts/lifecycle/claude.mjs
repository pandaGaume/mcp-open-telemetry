import { resolve } from "node:path";
const allowedToolNames = new Set(["Agent", "Task", "Read", "Edit", "Bash", "TaskOutput", "TaskStop", "SendMessage"]);
const safeName = (value) => typeof value === "string" && /^[a-zA-Z0-9_.:-]{1,100}$/.test(value);
const pass = (count, evidence) => ({ status: count > 0 ? "PASS" : "NOT OBSERVED", count, ...(evidence ? { evidence } : {}) });
function resultText(block) {
    if (typeof block.content === "string") return block.content;
    if (Array.isArray(block.content)) return block.content.map((item) => (typeof item.text === "string" ? item.text : "")).join("\n");
    return "";
}

export function invocation({ directory }) {
    const task = [
        "This is an isolated native lifecycle and subagent telemetry validation.",
        `Work only in ${directory}. The only task files are sum.mjs and sum.test.mjs.`,
        "Read both files, then run exactly node --test sum.test.mjs before changing anything. Its expected failing assertion is part of the validation. Do not repair the code yourself.",
        "Next use the Agent tool to start exactly one telemetry-worker subagent with run_in_background:false. Delegate reading these two files, changing only sum.mjs so sum(a,b) adds, and running exactly node --test sum.test.mjs. The next step depends on this result, so wait for the worker to finish.",
        "After the worker returns, read sum.mjs yourself and run exactly node --test sum.test.mjs again. Finish with a short factual result.",
        "No packages, network tools, MCP tools, credentials, authentication changes, further subagents, extra files, or commands other than the exact Node test command. Keep the existing default model.",
    ].join("\n");
    const worker = {
        description: "Perform the isolated addition fix and test required by lifecycle validation.",
        prompt: "Work only in the current sample directory. Read sum.mjs and sum.test.mjs. Edit only sum.mjs to add instead of subtract. Run exactly node --test sum.test.mjs and report the actual outcome. Do not create subagents, install packages, use network or MCP tools, read credentials, change authentication, or edit other files.",
        tools: ["Read", "Edit", "Bash"],
    };
    return [
        "--print",
        task,
        "--output-format",
        "stream-json",
        "--verbose",
        "--include-hook-events",
        "--no-session-persistence",
        "--tools",
        "Read,Edit,Bash,Agent",
        "--allowedTools",
        "Agent(telemetry-worker),Read(./sum.mjs),Read(./sum.test.mjs),Edit(./sum.mjs),Bash(node --test sum.test.mjs)",
        "--agents",
        JSON.stringify({ "telemetry-worker": worker }),
    ];
}

function resolvedPath(directory, value) {
    if (typeof value !== "string") return null;
    const converted = process.platform === "win32" ? value.replace(/^\/([a-z])\//i, (_match, drive) => `${drive}:/`) : value;
    const candidate = resolve(directory, converted);
    return process.platform === "win32" ? candidate.toLowerCase() : candidate;
}

export function classifyTestCommand(command, directory) {
    const diagnostic = { category: "unrecognized-command", hasNode: false, hasTest: false, hasSampleName: false, wrapper: false, redirection: false, tokens: [] };
    const result = (category, matched = false) => ({ isSampleTest: matched, diagnostic: { ...diagnostic, category } });
    if (typeof command !== "string" || !command.trim()) return result("empty");
    if (command.length > 4096) return result("too-long");
    if (typeof directory !== "string" || !directory) return result("missing-sample-directory");
    if (/[\u0000-\u001f\u007f]/.test(command)) return result("control-character");
    const tokens = [];
    const quotedTokenIndices = new Set();
    let tokenWasQuoted = false;
    let token = "",
        quote = null,
        unsupported = false;
    const flush = () => {
        if (token || tokenWasQuoted) {
            if (tokenWasQuoted) quotedTokenIndices.add(tokens.length);
            tokens.push(token);
            token = "";
            tokenWasQuoted = false;
        }
    };
    for (let index = 0; index < command.length; index++) {
        const character = command[index];
        if (quote) {
            if (character === quote) {
                quote = null;
                continue;
            }
            if (quote === '"' && /[$`]/.test(character)) unsupported = true;
            if (character === "\\" && quote === '"' && /["\\]/.test(command[index + 1] ?? "")) {
                token += command[++index];
                continue;
            }
            token += character;
            continue;
        }
        if (character === "'" || character === '"') {
            quote = character;
            tokenWasQuoted = true;
            continue;
        }
        if (/\s/.test(character)) {
            flush();
            continue;
        }
        if (command.startsWith("2>&1", index) && !token && (index + 4 === command.length || /\s/.test(command[index + 4]))) {
            tokens.push("2>&1");
            index += 3;
            continue;
        }
        if (command.startsWith("&&", index)) {
            flush();
            tokens.push("&&");
            index++;
            continue;
        }
        if (/[;|<>&$`(){}\[\]*?~]/.test(character)) {
            unsupported = true;
            flush();
            tokens.push("UNSUPPORTED");
            continue;
        }
        if (character === "\\" && /\s/.test(command[index + 1] ?? "")) {
            token += command[++index];
            continue;
        }
        token += character;
    }
    flush();
    const nodeName = (value) =>
        /^(?:node|node\.exe)$/i.test(value ?? "") || (typeof value === "string" && resolvedPath(directory, value) === resolvedPath(directory, process.execPath));
    if (tokens.some((value, index) => quotedTokenIndices.has(index) && ["&&", "2>&1"].includes(value))) unsupported = true;
    diagnostic.hasNode = tokens.some(nodeName);
    diagnostic.hasTest = tokens.includes("--test");
    diagnostic.hasSampleName = tokens.some((value) => /(?:^|[/\\])sum\.test\.mjs$/i.test(value));
    diagnostic.wrapper = /^(?:cmd(?:\.exe)?|powershell(?:\.exe)?|pwsh(?:\.exe)?|bash(?:\.exe)?|sh|env|call)$/i.test(tokens[0] ?? "");
    diagnostic.redirection = tokens.includes("2>&1");
    const target = directory ? resolvedPath(directory, "sum.test.mjs") : null;
    const working = directory ? resolvedPath(directory, ".") : null;
    diagnostic.tokens = tokens
        .slice(0, 12)
        .map((value) =>
            nodeName(value)
                ? "NODE"
                : value === "--test"
                  ? "TEST_FLAG"
                  : value === "cd"
                    ? "CD"
                    : value === "--"
                      ? "OPTION_END"
                      : value === "/d"
                        ? "CD_DRIVE_FLAG"
                        : value === "&&"
                          ? "CHAIN_AND"
                          : value === "2>&1"
                            ? "STDERR_TO_STDOUT"
                            : target && resolvedPath(directory, value) === target
                              ? "SAMPLE_TEST_PATH"
                              : working && resolvedPath(directory, value) === working
                                ? "SAMPLE_DIRECTORY"
                                : "OTHER"
        );
    if (quote) return result("unbalanced-quotes");
    if (unsupported) return result("unsupported-shell-syntax");
    const argumentsOnly = [...tokens];
    if (argumentsOnly.at(-1) === "2>&1") argumentsOnly.pop();
    if (argumentsOnly.includes("2>&1")) return result("misplaced-redirection");
    if (argumentsOnly[0]?.toLowerCase() === "cd") {
        argumentsOnly.shift();
        if (["--", "/d"].includes(argumentsOnly[0]?.toLowerCase())) argumentsOnly.shift();
        const changeTo = argumentsOnly.shift();
        if (!working || resolvedPath(directory, changeTo) !== working) return result("wrong-directory");
        if (argumentsOnly.shift() !== "&&") return result("unsupported-cd-wrapper");
    }
    if (argumentsOnly.includes("&&")) return result("extra-command");
    if (!nodeName(argumentsOnly[0])) return result("unexpected-executable");
    if (argumentsOnly.length !== 3 || argumentsOnly[1] !== "--test") return result("unexpected-arguments");
    if (!target || resolvedPath(directory, argumentsOnly[2]) !== target) return result("wrong-test-file");
    return result("exact-sample-node-test", true);
}
export function analyzeNative(output, { pseudonym, directory }) {
    const samplePath = directory ? resolvedPath(directory, "sum.mjs") : null;
    const sameSample = (value) => {
        if (!samplePath || typeof value !== "string") return false;
        return resolvedPath(directory, value) === samplePath;
    };
    const types = new Map();
    const invocations = new Map();
    const results = new Map();
    const links = [];
    const orderedResults = [];
    let sessionStart = 0;
    let userPrompts = 0;
    let assistantMessages = 0;
    let turnCompletion = 0,
        successfulTurns = 0,
        errorTurns = 0;
    let sessionEnd = 0;
    let agentTaskStarts = 0;
    let agentTaskCompletions = 0;
    for (const line of output.split(/\r?\n/)) {
        let event;
        try {
            event = JSON.parse(line);
        } catch {
            continue;
        }
        if (!event || typeof event !== "object") continue;
        const type = safeName(event.type) ? event.type : "unknown";
        const subtype = safeName(event.subtype) ? event.subtype : undefined;
        const label = subtype ? `${type}.${subtype}` : type;
        types.set(label, (types.get(label) ?? 0) + 1);
        if (type === "system" && subtype === "init") sessionStart++;
        if (type === "system" && subtype === "task_started" && event.task_type === "local_agent") agentTaskStarts++;
        if (type === "system" && subtype === "task_notification" && event.status === "completed") agentTaskCompletions++;
        if (type === "system" && (/^(?:session_end|shutdown)$/.test(subtype ?? "") || (/^hook_(?:started|response)$/.test(subtype ?? "") && event.hook_event === "SessionEnd")))
            sessionEnd++;
        if (type === "result") {
            turnCompletion++;
            if (subtype === "success" && event.is_error !== true) successfulTurns++;
            else errorTurns++;
        }
        if (type === "assistant") assistantMessages++;
        const content = event.message?.content;
        if (type === "user" && Array.isArray(content) && content.some((block) => block.type === "text") && !event.parent_tool_use_id) userPrompts++;
        if (!Array.isArray(content)) continue;
        for (const block of content) {
            if (block.type === "tool_use" && typeof block.id === "string" && allowedToolNames.has(block.name)) {
                invocations.set(block.id, {
                    name: block.name,
                    parent: typeof event.parent_tool_use_id === "string" ? event.parent_tool_use_id : null,
                    foreground: block.name === "Agent" && block.input?.run_in_background === false,
                    isTestCommand: block.name === "Bash" && classifyTestCommand(block.input?.command, directory).isSampleTest,
                    commandDiagnostic: block.name === "Bash" ? classifyTestCommand(block.input?.command, directory).diagnostic : null,
                    isSampleFile: sameSample(block.input?.file_path),
                });
                if (typeof event.parent_tool_use_id === "string" && links.length < 24)
                    links.push({
                        toolUseId: `id-${pseudonym(block.id)}`,
                        parentToolUseId: `id-${pseudonym(event.parent_tool_use_id)}`,
                        tool: block.name,
                        isSampleEdit: block.name === "Edit" && sameSample(block.input?.file_path),
                        isSampleTest: block.name === "Bash" && classifyTestCommand(block.input?.command, directory).isSampleTest,
                    });
            }
            if (block.type === "tool_result" && typeof block.tool_use_id === "string") {
                const text = resultText(block);
                const testCommand = invocations.get(block.tool_use_id)?.isTestCommand === true;
                const proof = {
                    failed: block.is_error === true,
                    testFailed: testCommand && /(?:not ok \d|ERR_ASSERTION|# fail [1-9])/.test(text),
                    testPassed: testCommand && block.is_error !== true && /(?:^|\n)(?:ok \d|# pass [1-9])/.test(text) && !/(?:not ok \d|# fail [1-9])/.test(text),
                };
                results.set(block.tool_use_id, proof);
                orderedResults.push({ id: block.tool_use_id, ...proof });
            }
        }
    }
    const failed = orderedResults.filter((item) => item.testFailed);
    const executed = orderedResults.filter((item) => invocations.has(item.id));
    const recovery = orderedResults.some((item, index) => item.testPassed && orderedResults.slice(0, index).some((earlier) => earlier.testFailed));
    const agents = [...invocations.entries()].filter(([, item]) => item.name === "Agent" || item.name === "Task");
    const returnedAgents = agents.filter(([id]) => results.has(id) && results.get(id).failed === false);
    const childLinks = links.filter((item) => agents.some(([id]) => `id-${pseudonym(id)}` === item.parentToolUseId));
    const waited = returnedAgents.some(([id]) => {
        const at = orderedResults.findIndex((item) => item.id === id);
        return orderedResults.slice(at + 1).some((item) => invocations.get(item.id)?.name === "Bash" && !invocations.get(item.id)?.parent && item.testPassed);
    });
    const parentReviews = returnedAgents.filter(([agentId]) => {
        const returnedAt = orderedResults.findIndex((item) => item.id === agentId);
        const reviewedRead = orderedResults
            .slice(returnedAt + 1)
            .some((item) => !item.failed && !invocations.get(item.id)?.parent && invocations.get(item.id)?.name === "Read" && invocations.get(item.id)?.isSampleFile);
        const reviewedTest = orderedResults.slice(returnedAt + 1).some((item) => item.testPassed && !invocations.get(item.id)?.parent);
        return reviewedRead && reviewedTest;
    });
    const parentReviewVerified = parentReviews.length === 1 && returnedAgents.length === 1;
    const delegated = returnedAgents.filter(([agentId]) => {
        const returnedAt = orderedResults.findIndex((item) => item.id === agentId);
        const childEdit = orderedResults
            .slice(0, returnedAt)
            .some((item) => !item.failed && invocations.get(item.id)?.name === "Edit" && invocations.get(item.id)?.parent === agentId && invocations.get(item.id)?.isSampleFile);
        const childTest = orderedResults.slice(0, returnedAt).some((item) => item.testPassed && invocations.get(item.id)?.parent === agentId);
        const verifiedRead = orderedResults
            .slice(returnedAt + 1)
            .some((item) => !item.failed && !invocations.get(item.id)?.parent && invocations.get(item.id)?.name === "Read" && invocations.get(item.id)?.isSampleFile);
        const verifiedTest = orderedResults.slice(returnedAt + 1).some((item) => item.testPassed && !invocations.get(item.id)?.parent);
        return childEdit && childTest && verifiedRead && verifiedTest;
    });
    return {
        checks: {
            sessionStart: pass(sessionStart, ["system.init"]),
            promptSubmission: pass(userPrompts, ["Root user message in native stream"]),
            modelRequest: assistantMessages
                ? { status: "PARTIAL", count: assistantMessages, evidence: ["Assistant response messages observed; no separate request event in this stream"] }
                : pass(0),
            toolExecution: pass(executed.length, ["Tool result matched to native tool_use"]),
            toolFailure: pass(failed.length, ["Exact Node test command returned TAP assertion failure"]),
            toolRecovery: pass(Number(recovery), ["Exact Node test TAP failure followed by exact Node test TAP success"]),
            turnCompletion: pass(turnCompletion, ["Native result event"]),
            sessionEnd: pass(sessionEnd, ["Explicit native session_end or shutdown event"]),
            subagentStart: pass(Math.max(agentTaskStarts, childLinks.length > 0 ? agents.length : 0), ["Agent invocation with linked child tool activity or native task_started"]),
            subagentCompletion: pass(Math.max(agentTaskCompletions, returnedAgents.length), ["Agent tool returned a nonerror result or native task_notification completed"]),
            parentChildLink: pass(childLinks.length, ["Child message parent_tool_use_id equals parent Agent tool_use id"]),
            childWait: pass(Number(waited), ["Parent successful Node test result follows returned Agent result"]),
            delegatedWorkAttribution: pass(delegated.length, ["Child-linked sample Edit and exact passing Node test, followed by parent sample reread and passing Node test"]),
        },
        eventTypes: Object.fromEntries([...types].sort().slice(0, 60)),
        tools: [...new Set([...invocations.values()].map((item) => item.name))].sort(),
        parentReviewVerified,
        testCommandDiagnostics: [...invocations.entries()]
            .filter(([, item]) => item.name === "Bash")
            .slice(0, 8)
            .map(([id, item]) => ({ toolUseId: `id-${pseudonym(id)}`, isSampleTest: item.isTestCommand, ...item.commandDiagnostic })),
        successfulTurnResults: successfulTurns,
        errorTurnResults: errorTurns,
        testFailureResults: failed.length,
        testPassResults: orderedResults.filter((item) => item.testPassed).length,
        subagentCalls: agents.length,
        explicitForegroundRequests: agents.filter(([, item]) => item.foreground).length,
        parentChildLinks: childLinks,
        observationBoundary: "Native CLI protocol evidence, separate from OTLP. Prompt, response, tool argument and tool result content are not retained.",
    };
}

function attributesOf(record, attributeEntries) {
    return Object.fromEntries(
        attributeEntries(record).map((attribute) => [
            attribute.key,
            attribute.value?.stringValue ?? attribute.value?.boolValue ?? attribute.value?.intValue ?? attribute.value?.doubleValue,
        ])
    );
}
const eventName = (record, attributes) => record.payload?.eventName || attributes["event.name"] || "";
const isTool = (entry) => /(?:^|\.)tool(?:\.|_|$)/.test(entry.name) || entry.attributes.tool_name !== undefined || entry.attributes["tool.name"] !== undefined;
const failedEntry = (entry) => entry.attributes.success === false || entry.attributes.success === "false" || entry.record.payload?.status?.code === 2;
const succeededEntry = (entry) => entry.attributes.success === true || entry.attributes.success === "true" || entry.record.payload?.status?.code === 1;

export function analyzeTelemetry(records, { attributeEntries, pseudonym }) {
    const entries = Object.entries(records).flatMap(([signal, items]) =>
        items.map((record) => {
            const attributes = attributesOf(record, attributeEntries);
            return { record, signal, attributes, name: signal === "logs" ? eventName(record, attributes) : (record.payload?.name ?? "") };
        })
    );
    const count = (predicate) => entries.filter(predicate).length;
    const tools = entries.filter(isTool);
    const failedTools = tools.filter(failedEntry);
    const toolLabel = (entry) => entry.attributes.tool_name ?? entry.attributes["tool.name"];
    const sameScope = (first, later) =>
        first.attributes["session.id"] && later.attributes["session.id"]
            ? first.attributes["session.id"] === later.attributes["session.id"]
            : first.record.payload?.traceId && first.record.payload.traceId === later.record.payload?.traceId;
    const recovery = failedTools.some(
        (failed) =>
            toolLabel(failed) === "Bash" &&
            tools.some(
                (later) =>
                    toolLabel(later) === "Bash" && sameScope(failed, later) && succeededEntry(later) && BigInt(later.record.timeUnixNano) > BigInt(failed.record.timeUnixNano)
            )
    );
    const spans = entries.filter((entry) => entry.signal === "traces");
    const spanById = new Map(spans.map((entry) => [entry.record.payload?.spanId, entry]));
    const agentSpans = spans.filter((entry) => /^(?:Agent|Task)$/.test(entry.attributes.tool_name ?? entry.attributes["tool.name"] ?? ""));
    const links = [];
    const attributedChildTools = [];
    for (const entry of spans) {
        if (agentSpans.includes(entry)) continue;
        let ancestorId = entry.record.payload?.parentSpanId;
        const seen = new Set();
        while (ancestorId && !seen.has(ancestorId)) {
            seen.add(ancestorId);
            const ancestor = spanById.get(ancestorId);
            if (!ancestor || ancestor.record.payload?.traceId !== entry.record.payload?.traceId) break;
            if (agentSpans.includes(ancestor)) {
                if (isTool(entry)) attributedChildTools.push(entry);
                if (links.length < 24)
                    links.push({
                        childSpanId: pseudonym(entry.record.payload.spanId, 16),
                        agentSpanId: pseudonym(ancestor.record.payload.spanId, 16),
                        traceId: pseudonym(entry.record.payload.traceId, 32),
                    });
                break;
            }
            ancestorId = ancestor.record.payload?.parentSpanId;
        }
    }
    const subagentLogs = entries.filter((entry) => /(?:^|\.)subagent_completed$/.test(entry.name));
    const childRequests = spans.filter((entry) => /^agent\./.test(entry.attributes.query_source_safe ?? "") || entry.attributes.agent_id);
    const closedInteractions = spans.filter(
        (entry) => entry.name === "claude_code.interaction" && BigInt(entry.record.payload?.endTimeUnixNano ?? "0") > BigInt(entry.record.payload?.startTimeUnixNano ?? "0")
    );
    return {
        checks: {
            sessionStart: pass(
                count(
                    (entry) => entry.name === "claude_code.session.count" && entry.record.payload?.sum?.dataPoints?.some((point) => Number(point.asDouble ?? point.asInt ?? 0) > 0)
                ),
                ["Native session counter received"]
            ),
            promptSubmission: pass(
                count((entry) => /(?:^|\.)user_prompt$/.test(entry.name)),
                ["Native user_prompt event"]
            ),
            modelRequest: pass(
                count((entry) => entry.name === "claude_code.llm_request" || /(?:^|\.)api_request$/.test(entry.name)),
                ["Native request event or completed llm_request span"]
            ),
            toolExecution: pass(
                count((entry) => entry.name === "claude_code.tool.execution" || /(?:^|\.)tool_result$/.test(entry.name)),
                ["Native tool execution span or result event"]
            ),
            toolFailure: pass(failedTools.length, ["Tool success=false or OpenTelemetry ERROR status"]),
            toolRecovery: pass(Number(recovery), ["Failed Bash followed by explicitly successful Bash in the same observed session or trace"]),
            turnCompletion: pass(closedInteractions.length, ["Native interaction span has an end timestamp"]),
            sessionEnd: pass(
                count(
                    (entry) =>
                        /(?:^|\.)(?:session_end|session\.end|shutdown)$/.test(entry.name) ||
                        (/^hook_execution_(?:start|complete)$/.test(entry.name) && entry.attributes.hook_event === "SessionEnd")
                ),
                ["Explicit native session-end or SessionEnd hook event; never inferred from process exit or turn span"]
            ),
            subagentStart: pass(childRequests.length, ["Native child request span has agent query source or agent identifier"]),
            subagentCompletion: pass(subagentLogs.length, ["Native subagent_completed event"]),
            parentChildLink: pass(links.length, ["Observed child span ancestry reaches an Agent tool span in the same trace"]),
            delegatedWorkAttribution:
                attributedChildTools.some((entry) => toolLabel(entry) === "Edit") && attributedChildTools.some((entry) => toolLabel(entry) === "Bash")
                    ? {
                          status: "PARTIAL",
                          count: attributedChildTools.length,
                          evidence: ["Child Edit and Bash span ancestry observed; exact Node test content and parent review are established separately by native protocol"],
                      }
                    : pass(0),
            childWait: agentSpans.length
                ? {
                      status: "PARTIAL",
                      count: agentSpans.length,
                      evidence: ["Agent spans received; parent await semantics are established separately by native tool-result ordering"],
                  }
                : pass(0),
        },
        eventNames: [
            ...new Set(
                entries
                    .filter((entry) => entry.signal === "logs")
                    .map((entry) => entry.name)
                    .filter(safeName)
            ),
        ]
            .sort()
            .slice(0, 60),
        spanNames: [...new Set(spans.map((entry) => entry.name).filter(safeName))].sort().slice(0, 60),
        childRequestSpans: childRequests.length,
        agentToolSpans: agentSpans.length,
        parentChildSpanLinks: links,
        limitations: [
            "Installed Claude Code 2.1.278 predates log agent_id and parent_agent_id documented for 2.1.310; only directly observed span ancestry is used.",
            "Cancellation, persisted-session resume and compaction are not exercised by this ephemeral normal-completion scenario.",
        ],
    };
}

export function selectEvidence(records) {
    const selected = {};
    for (const [signal, entries] of Object.entries(records)) {
        const ranked = entries.map((record, index) => {
            const attributes = Object.fromEntries((record.payload?.attributes ?? []).map((item) => [item.key, item.value?.stringValue]));
            const name = signal === "logs" ? eventName(record, attributes) : (record.payload?.name ?? "");
            const rank =
                /subagent|interaction|tool_result|tool\.execution/.test(name) ||
                /^agent\./.test(attributes.query_source_safe ?? "") ||
                /^(Agent|Task)$/.test(attributes.tool_name ?? attributes["tool.name"] ?? "")
                    ? 0
                    : /user_prompt|api_request|assistant_response|session\.count/.test(name)
                      ? 1
                      : 2;
            return { record, index, rank };
        });
        selected[signal] = ranked
            .sort((a, b) => a.rank - b.rank || a.index - b.index)
            .slice(0, 80)
            .sort((a, b) => a.index - b.index)
            .map((item) => item.record);
    }
    return selected;
}

export async function continuation({ native, binary, directory, environment, pseudonym }) {
    const ids = { initialize: "lifecycle-init", interrupt: "lifecycle-interrupt" };
    const state = {
        initialized: false,
        initialPromptSent: false,
        assistantActivity: false,
        interruptSent: false,
        interruptAcknowledged: false,
        interruptedResult: false,
        interruptionMarkerObserved: false,
        interruptionMarkerKind: null,
        followupSent: false,
        followupSucceeded: false,
        markerObserved: false,
    };
    const eventTypes = new Map();
    const sessions = new Set();
    const results = [];
    let firstSession;
    let finalSession;
    const sendUser = (send, content) => send({ type: "user", session_id: firstSession ?? "", parent_tool_use_id: null, message: { role: "user", content } });
    const maybeFollowup = (send) => {
        if (state.interruptedResult && state.interruptAcknowledged && !state.followupSent) {
            state.followupSent = true;
            sendUser(send, "Continue this same session after the interruption. Reply with exactly CONTINUED. Do not call tools or access files.");
        }
    };
    const run = await native(
        binary,
        ["--print", "--input-format", "stream-json", "--output-format", "stream-json", "--verbose", "--include-partial-messages", "--no-session-persistence", "--tools", ""],
        {
            cwd: directory,
            env: environment,
            timeoutMs: 90000,
            onStart: ({ send }) => send({ type: "control_request", request_id: ids.initialize, request: { subtype: "initialize" } }),
            onEvent: (event, { send, close }) => {
                const type = safeName(event.type) ? event.type : "unknown";
                const subtype = safeName(event.subtype) ? event.subtype : undefined;
                const label = subtype ? `${type}.${subtype}` : type;
                eventTypes.set(label, (eventTypes.get(label) ?? 0) + 1);
                if (typeof event.session_id === "string" && event.session_id) {
                    sessions.add(event.session_id);
                    firstSession ??= event.session_id;
                }
                if (type === "control_response") {
                    const response = event.response;
                    if (response?.request_id === ids.initialize) {
                        state.initialized = response.subtype === "success";
                        if (!state.initialized) {
                            close();
                            return;
                        }
                        if (!state.initialPromptSent) {
                            state.initialPromptSent = true;
                            sendUser(
                                send,
                                "This is a native interruption validation. Start listing integers 1 through 2000, one per line, with a short explanation for each. Do not call tools, read files, or change settings. The caller will interrupt your response shortly."
                            );
                        }
                    }
                    if (response?.request_id === ids.interrupt) {
                        state.interruptAcknowledged = response.subtype === "success";
                        if (!state.interruptAcknowledged) {
                            close();
                            return;
                        }
                        maybeFollowup(send);
                    }
                }
                const streaming = type === "stream_event" && ["message_start", "content_block_start", "content_block_delta"].includes(event.event?.type);
                if (state.initialPromptSent && !state.interruptSent && (streaming || type === "assistant")) {
                    state.assistantActivity = true;
                    state.interruptSent = true;
                    send({ type: "control_request", request_id: ids.interrupt, request: { subtype: "interrupt" } });
                }
                if (type === "user" && event.message?.content?.some?.((block) => /\[Request interrupted by user(?: for tool use)?\]/i.test(block.text ?? ""))) {
                    state.interruptionMarkerObserved = true;
                    state.interruptionMarkerKind = "native-user-interrupted";
                }
                if (type === "result") {
                    if (event.is_error === true) {
                        const diagnostics = [...(Array.isArray(event.errors) ? event.errors : []), typeof event.result === "string" ? event.result : ""].filter(
                            (value) => typeof value === "string"
                        );
                        if (diagnostics.some((value) => /interrupt/i.test(value))) {
                            state.interruptionMarkerObserved = true;
                            state.interruptionMarkerKind ??= "result-interrupted";
                        } else if (diagnostics.some((value) => /cancelled|canceled|aborted/i.test(value))) {
                            state.interruptionMarkerObserved = true;
                            state.interruptionMarkerKind ??= "generic-aborted";
                        }
                    }
                    results.push({ subtype: subtype ?? "unknown", isError: event.is_error === true });
                    if (!state.followupSent) {
                        state.interruptedResult = state.interruptSent && subtype === "error_during_execution" && event.is_error === true;
                        if (!state.interruptedResult) {
                            close();
                            return;
                        }
                        maybeFollowup(send);
                    } else {
                        finalSession = typeof event.session_id === "string" ? event.session_id : undefined;
                        state.followupSucceeded = subtype === "success" && event.is_error !== true;
                        state.markerObserved = typeof event.result === "string" && event.result.trim() === "CONTINUED";
                        close();
                    }
                }
            },
        }
    );
    const interrupted =
        state.assistantActivity &&
        state.interruptSent &&
        state.interruptAcknowledged &&
        state.interruptedResult &&
        state.interruptionMarkerObserved &&
        ["native-user-interrupted", "result-interrupted"].includes(state.interruptionMarkerKind);
    const clean = run.exitCode === 0 && !run.timedOut && !run.outputTruncated && !run.dialogueFailure;
    const continued =
        clean && interrupted && state.followupSucceeded && state.markerObserved && typeof firstSession === "string" && firstSession === finalSession && sessions.size === 1;
    run.output = "";
    return {
        checks: {
            interruption: interrupted
                ? pass(1, ["Active native response, matching interrupt acknowledgement, explicit interrupted error result"])
                : state.interruptAcknowledged && state.interruptedResult
                  ? { status: "PARTIAL", count: 1, evidence: ["Interrupt acknowledged and error result received, but explicit interruption marker absent"] }
                  : pass(0),
            resumption: pass(Number(continued), ["Follow-up success and exact marker in the same live session after interruption"]),
            processShutdown: pass(Number(run.exitCode === 0 && !run.timedOut), ["Native stream process exited after stdin EOF"]),
        },
        nativeExecution: {
            exitCode: run.exitCode,
            timedOut: run.timedOut,
            durationMs: run.durationMs,
            outputBytes: run.outputBytes,
            outputPersisted: false,
            outputTruncated: Boolean(run.outputTruncated),
            dialogueFailure: Boolean(run.dialogueFailure),
        },
        protocol: state,
        resultEvents: results.slice(0, 4),
        eventTypes: Object.fromEntries([...eventTypes].sort().slice(0, 40)),
        sessionCount: sessions.size,
        sessionId: firstSession ? `id-${pseudonym(firstSession)}` : null,
        limitation:
            "This validates interruption and continuation within one ephemeral native process, not persisted-session resume after process restart. Process exit is separate from session-end telemetry.",
        sources: [
            "https://code.claude.com/docs/en/agent-sdk/streaming-vs-single-mode",
            "https://github.com/anthropics/claude-agent-sdk-python/blob/main/src/claude_agent_sdk/_internal/query.py",
        ],
    };
}

export function correlateSaved(nativeEvidence, sanitizedRecords) {
    const spans = (sanitizedRecords.traces ?? [])
        .map((record) => ({
            payload: record.payload,
            attributes: Object.fromEntries(
                (record.payload?.attributes ?? []).map((entry) => [entry.key, entry.value?.stringValue ?? entry.value?.boolValue ?? entry.value?.intValue])
            ),
        }))
        .filter((entry) => /^[a-f0-9]{32}$/.test(entry.payload?.traceId ?? "") && /^[a-f0-9]{16}$/.test(entry.payload?.spanId ?? ""));
    const byId = new Map(spans.map((entry) => [`${entry.payload.traceId}/${entry.payload.spanId}`, entry]));
    const nativeLinks = (nativeEvidence.parentChildLinks ?? []).filter(
        (link) => ["Edit", "Bash"].includes(link.tool) && /^id-[a-f0-9]{24}$/.test(link.toolUseId ?? "") && /^id-[a-f0-9]{24}$/.test(link.parentToolUseId ?? "")
    );
    const links = [];
    for (const nativeLink of nativeLinks) {
        for (const execution of spans) {
            if (
                execution.payload.name !== "claude_code.tool.execution" ||
                ![true, "true"].includes(execution.attributes.success) ||
                execution.attributes["gen_ai.tool.call.id"] !== nativeLink.toolUseId
            )
                continue;
            const ancestors = [];
            let parentId = execution.payload.parentSpanId;
            const seen = new Set();
            while (parentId && !seen.has(parentId)) {
                seen.add(parentId);
                const parent = byId.get(`${execution.payload.traceId}/${parentId}`);
                if (!parent) break;
                ancestors.push(parent);
                parentId = parent.payload.parentSpanId;
            }
            const toolSpan = ancestors.find(
                (entry) =>
                    entry.payload.name === "claude_code.tool" && entry.attributes.tool_name === nativeLink.tool && entry.attributes["gen_ai.tool.call.id"] === nativeLink.toolUseId
            );
            const agentSpan = ancestors.find(
                (entry) =>
                    entry.payload.name === "claude_code.tool" &&
                    /^(?:Agent|Task)$/.test(entry.attributes.tool_name ?? "") &&
                    entry.attributes["gen_ai.tool.call.id"] === nativeLink.parentToolUseId
            );
            if (!toolSpan || !agentSpan || ancestors.indexOf(toolSpan) >= ancestors.indexOf(agentSpan)) continue;
            links.push({
                tool: nativeLink.tool,
                nativeToolUseId: nativeLink.toolUseId,
                nativeParentAgentToolUseId: nativeLink.parentToolUseId,
                traceId: execution.payload.traceId,
                toolSpanId: toolSpan.payload.spanId,
                executionSpanId: execution.payload.spanId,
                agentSpanId: agentSpan.payload.spanId,
                success: true,
                isSampleEdit: nativeLink.isSampleEdit === true,
                isSampleTest: nativeLink.isSampleTest === true,
                argumentClassificationsRetained: typeof nativeLink.isSampleEdit === "boolean" && typeof nativeLink.isSampleTest === "boolean",
            });
        }
    }
    const delegated = links.some(
        (edit) =>
            edit.tool === "Edit" &&
            links.some(
                (bash) =>
                    bash.tool === "Bash" &&
                    bash.traceId === edit.traceId &&
                    bash.agentSpanId === edit.agentSpanId &&
                    bash.nativeParentAgentToolUseId === edit.nativeParentAgentToolUseId
            )
    );
    const classified = links.some(
        (edit) =>
            edit.tool === "Edit" &&
            edit.isSampleEdit === true &&
            links.some(
                (bash) =>
                    bash.tool === "Bash" &&
                    bash.isSampleTest === true &&
                    bash.traceId === edit.traceId &&
                    bash.agentSpanId === edit.agentSpanId &&
                    bash.nativeParentAgentToolUseId === edit.nativeParentAgentToolUseId
            )
    );
    const reviewed =
        nativeEvidence.parentReviewVerified === true &&
        nativeEvidence.checks?.childWait?.status === "PASS" &&
        nativeEvidence.checks?.subagentCompletion?.status === "PASS" &&
        nativeEvidence.testPassResults > 0;
    return {
        checks: {
            delegatedWorkAttribution:
                delegated && classified && reviewed
                    ? pass(1, [
                          "Native child tool-use IDs and safe argument classifications match explicit OTLP successful sample Edit and Node test execution spans under that Agent; parent sample review and passing test follow child return",
                      ])
                    : delegated
                      ? {
                            status: "PARTIAL",
                            count: 1,
                            evidence: ["Successful child Edit and Bash are directly linked; saved exact argument classifications or parent review proof are incomplete"],
                        }
                      : pass(0),
        },
        links: links.slice(0, 8),
        method: "Deterministic equality and span-ancestry joins of directly observed, already pseudonymized native and OTLP identifiers. No missing event is reconstructed.",
        commandScope:
            "Exact command and sample-file attribution require the native parser retained isSampleTest and isSampleEdit booleans. Tool allow rules alone are not proof of actual arguments. Raw command and path text are never retained.",
        boundary: "This correlation supplements separate native and OTLP checks. Independent final source and unchanged-test verification remains a separate runner check.",
    };
}
