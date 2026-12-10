export const nativeSessionPersistence = true;
const lifecycleNames = new Set(["codex.multi_agent.spawned", "codex.multi_agent.turn.lifecycle", "codex.multi_agent.stop_accepted"]);
const safeLabel = (value) => typeof value === "string" && /^[A-Za-z0-9_.:/ =()-]{1,160}$/.test(value) && !value.includes(":/");
const check = (condition, count = 0, evidence = []) => ({ status: condition ? "PASS" : "NOT OBSERVED", count, evidence: evidence.filter(safeLabel).slice(0, 12) });
const identifier = (value, pseudonym) => (typeof value === "string" && value.length > 0 && value.length < 256 ? `id-${pseudonym(value)}` : undefined);
const valueOf = (value) => value?.stringValue ?? value?.boolValue ?? value?.intValue ?? value?.doubleValue;
const attributesOf = (attributes = []) => Object.fromEntries(attributes.flatMap((entry) => (typeof entry?.key === "string" ? [[entry.key, valueOf(entry.value)]] : [])));
const unique = (values) => [...new Set(values)];

export function invocation({ directory, defaultArgs }) {
    const prompt = [
        "This is a local native telemetry lifecycle validation. Work only in the specified sample directory. Do not install packages, use external network tools, call MCP tools, read credentials, change authentication, or edit other files.",
        "Perform these steps in order, using actual tools, not simulated results:",
        "1. Read sum.mjs and sum.test.mjs. Run node --test sum.test.mjs before making any change. The supplied subtraction bug must make this first test fail; this is an intentional safe failure. Continue after observing it.",
        "2. Spawn exactly one native subagent using the default agent role, with the inherited model and permissions and no model override. Explicitly set fork_turns to none when that field is available (or fork_context=false for the older tool), because this child only needs its bounded task instructions, not a copy of the parent history. Give it the absolute sample directory. Ask it to read those two files, change subtraction to addition in sum.mjs only using the native apply_patch tool, run node --test sum.test.mjs using exec_command, and report its result. It must not create another subagent or edit any other file.",
        "3. Wait for that subagent to finish and inspect its completion status. Do not perform its correction yourself.",
        "4. Independently read the resulting sum.mjs and run node --test sum.test.mjs yourself. The final test must pass.",
        "5. Apply the native cleanup operation this runtime actually exposes: close_agent if available, otherwise stop_agent if available, otherwise interrupt_agent after the child has completed. Report the operation accurately; interrupting an idle child does not prove that its thread was closed. Then finish the parent turn with a short result. If native subagent tools are unavailable, explicitly report that limitation rather than launching a second CLI or pretending delegation occurred.",
        `Sample directory (absolute): ${directory}`,
        "Files: sum.mjs and sum.test.mjs. Use this same working directory for all commands. Preserve all sandbox restrictions. If a command launcher fails before execution, report its exact error rather than claiming that a test ran.",
    ].join("\n");
    return [...defaultArgs.slice(0, -1).filter((value) => value !== "--ephemeral"), "-c", "agents.enabled=true", "-c", "agents.max_concurrent_threads_per_session=1", prompt];
}

export function analyzeNative(output, { pseudonym }) {
    const events = [];
    for (const line of output.split(/\r?\n/)) {
        try {
            const event = JSON.parse(line);
            if (event && typeof event === "object") events.push(event);
        } catch {
            // Native progress and diagnostics are not persisted.
        }
    }
    const countType = (type) => events.filter((event) => event.type === type).length;
    const completedItems = events.filter((event) => event.type === "item.completed" && event.item).map((event) => event.item);
    const commands = completedItems.filter((item) => item.type === "command_execution");
    const sampleTests = commands.filter((item) => typeof item.command === "string" && /\bnode(?:\.exe)?\s+--test\s+(?:["']?[^\s"']*[\\/])?sum\.test\.mjs\b/i.test(item.command));
    const hasTap = (item) =>
        typeof item.aggregated_output === "string" && /TAP version 13/.test(item.aggregated_output) && /adds positive and negative inputs/.test(item.aggregated_output);
    const failedTests = sampleTests.filter(
        (item) =>
            Number.isInteger(item.exit_code) &&
            item.exit_code !== 0 &&
            hasTap(item) &&
            /(?:ERR_ASSERTION|AssertionError)/.test(item.aggregated_output) &&
            /#\s*fail\s+[1-9]\d*/.test(item.aggregated_output)
    );
    const passedTests = sampleTests.filter(
        (item) => item.exit_code === 0 && hasTap(item) && /#\s*fail\s+0\b/.test(item.aggregated_output) && /#\s*pass\s+[1-9]\d*/.test(item.aggregated_output)
    );
    const failureIndex = completedItems.findIndex((item) => failedTests.includes(item));
    const recoveryIndex = completedItems.findIndex((item, index) => index > failureIndex && passedTests.includes(item));
    const collab = completedItems.filter((item) => item.type === "collab_tool_call");
    const spawns = collab.filter((item) => item.tool === "spawn_agent" && item.status === "completed" && item.receiver_thread_ids?.length);
    const waits = collab.filter((item) => item.tool === "wait" && item.status === "completed");
    const closes = collab.filter((item) => item.tool === "close_agent" && item.status === "completed");
    const links = spawns
        .flatMap((item) =>
            item.receiver_thread_ids.slice(0, 4).flatMap((childId) => {
                const parent = identifier(item.sender_thread_id, pseudonym);
                const child = identifier(childId, pseudonym);
                if (!parent || !child || parent === child) return [];
                const states = collab.flatMap((call) => {
                    const status = call.agents_states?.[childId]?.status;
                    return ["pending_init", "running", "interrupted", "completed", "errored", "shutdown", "not_found"].includes(status) ? [status] : [];
                });
                return [{ parent, child, states: unique(states), source: "native collab_tool_call sender/receiver IDs" }];
            })
        )
        .slice(0, 8);
    const completedChildren = links.filter((link) => link.states.includes("completed"));
    const runningChildren = links.filter((link) => link.states.includes("running"));
    const stoppedChildren = links.filter((link) => link.states.includes("shutdown"));
    const itemTypeCounts = Object.fromEntries(
        unique(completedItems.map((item) => item.type).filter(safeLabel)).map((type) => [type, completedItems.filter((item) => item.type === type).length])
    );
    const eventCounts = Object.fromEntries(["thread.started", "turn.started", "turn.completed", "turn.failed", "error"].map((type) => [type, countType(type)]));
    return {
        checks: {
            sessionStart: check(eventCounts["thread.started"] > 0, eventCounts["thread.started"], ["thread.started"]),
            promptSubmission: check(eventCounts["turn.started"] > 0, eventCounts["turn.started"], ["turn.started"]),
            modelRequest: { status: "NOT OBSERVED", evidence: ["Exec JSONL does not expose a distinct model-request boundary"] },
            toolExecution: check(commands.length > 0, commands.length, ["command_execution item.completed"]),
            toolFailure: check(failedTests.length > 0, failedTests.length, ["sample TAP assertion failure and nonzero exit_code"]),
            toolRecovery: check(failureIndex >= 0 && recoveryIndex > failureIndex, passedTests.length, ["sample TAP pass and exit_code 0 after assertion failure"]),
            turnCompletion: check(eventCounts["turn.completed"] > 0, eventCounts["turn.completed"], ["turn.completed"]),
            sessionEnd: { status: "NOT OBSERVED", evidence: ["Exec JSONL has no explicit session-end event"] },
            subagentStart: check(runningChildren.length > 0, runningChildren.length, ["collab agents_states running"]),
            subagentCompletion: check(completedChildren.length > 0, completedChildren.length, ["collab agents_states completed"]),
            parentChildLink: check(links.length > 0, links.length, ["collab sender_thread_id and receiver_thread_ids"]),
            childWait: check(waits.length > 0, waits.length, ["completed wait collab tool"]),
            childClose: check(closes.length > 0, closes.length, ["completed close_agent collab tool"]),
            childStopped: check(stoppedChildren.length > 0, stoppedChildren.length, ["collab agents_states shutdown"]),
            delegatedWorkAttribution: { status: "PARTIAL", evidence: ["Parent exec JSONL does not retain child per-tool attribution"] },
        },
        nativeSessionPersistence: "Normal native history for harmless lifecycle test session only",
        itemTypeCounts,
        eventCounts,
        parentChildLinks: links,
        sampleTestCommands: { failed: failedTests.length, passed: passedTests.length, recoveredInOrder: failureIndex >= 0 && recoveryIndex > failureIndex },
        collaborationCalls: collab.slice(0, 32).flatMap((item) => {
            if (!["spawn_agent", "send_input", "wait", "close_agent"].includes(item.tool)) return [];
            return [
                {
                    tool: item.tool,
                    status: ["completed", "failed", "in_progress"].includes(item.status) ? item.status : "unknown",
                    receiverCount: item.receiver_thread_ids?.length ?? 0,
                },
            ];
        }),
        limitations: ["Native JSONL proves execution separately from OTLP reception", "No prompt text, command text, tool output or agent response is retained"],
    };
}

function telemetryEvents(records) {
    const result = [];
    for (const signal of ["logs", "traces"]) {
        for (const record of records[signal] ?? []) {
            const payload = record.payload ?? {};
            const attrs = attributesOf(payload.attributes);
            if (typeof attrs["event.name"] === "string" || typeof payload.eventName === "string")
                result.push({ name: attrs["event.name"] ?? payload.eventName, attributes: attrs, time: record.timeUnixNano, signal });
            for (const event of payload.events ?? []) {
                const eventAttributes = attributesOf(event.attributes);
                const name = eventAttributes["event.name"] ?? event.name;
                if (typeof name === "string") result.push({ name, attributes: eventAttributes, time: event.timeUnixNano ?? record.timeUnixNano, signal });
            }
        }
    }
    return result;
}

export function analyzeTelemetry(records, { pseudonym }) {
    const events = telemetryEvents(records);
    const matching = (name) => events.filter((event) => event.name === name);
    const spans = records.traces ?? [];
    const namedSpans = (names) => spans.filter((record) => names.includes(record.payload?.name));
    const spawned = matching("codex.multi_agent.spawned");
    const childTurns = matching("codex.multi_agent.turn.lifecycle");
    const acceptedStops = matching("codex.multi_agent.stop_accepted");
    const links = spawned
        .flatMap((event) => {
            const parent = identifier(event.attributes.root_thread_id, pseudonym);
            const child = identifier(event.attributes.child_thread_id, pseudonym);
            if (!parent || !child || parent === child) return [];
            const turns = childTurns.filter((turn) => turn.attributes.child_thread_id === event.attributes.child_thread_id);
            const stops = acceptedStops.filter((stop) => stop.attributes.child_thread_id === event.attributes.child_thread_id);
            return [
                {
                    parent,
                    child,
                    ...(identifier(event.attributes.parent_turn_id, pseudonym) ? { parentTurn: identifier(event.attributes.parent_turn_id, pseudonym) } : {}),
                    childTurnStatuses: unique(
                        turns.map((turn) => turn.attributes.status).filter((value) => ["started", "completed", "failed", "interrupted", "suspended"].includes(value))
                    ),
                    stopActions: unique(stops.map((stop) => stop.attributes.action).filter((value) => ["close", "interrupt", "stop"].includes(value))),
                    source: "OTLP codex.multi_agent.spawned IDs",
                },
            ];
        })
        .slice(0, 8);
    const results = matching("codex.tool_result");
    const failedTools = results.filter((event) => event.attributes.success === false || event.attributes.success === "false");
    const succeededTools = results.filter((event) => event.attributes.success === true || event.attributes.success === "true");
    const recovered = failedTools.some((failed) =>
        succeededTools.some((success) => {
            if (!failed.time || !success.time) return false;
            const failedTool = failed.attributes.tool_name ?? failed.attributes.tool;
            const successfulTool = success.attributes.tool_name ?? success.attributes.tool;
            return typeof failedTool === "string" && failedTool === successfulTool && BigInt(success.time) > BigInt(failed.time);
        })
    );
    const sessionStarts = matching("codex.conversation_starts");
    const prompts = matching("codex.user_prompt");
    const requests = matching("codex.api_request").length + matching("codex.websocket_request").length;
    const turnSpans = namedSpans(["session_task.turn", "run_turn"]);
    const endSpans = namedSpans(["codex.exec"]);
    const closedSpans = (entries) =>
        entries.filter(
            (record) =>
                /^\d+$/.test(record.payload?.startTimeUnixNano ?? "") &&
                /^\d+$/.test(record.payload?.endTimeUnixNano ?? "") &&
                BigInt(record.payload.endTimeUnixNano) >= BigInt(record.payload.startTimeUnixNano) &&
                BigInt(record.payload.endTimeUnixNano) > 0n &&
                record.payload?.status?.code !== 2
        );
    const completedChildren = links.filter((link) => link.childTurnStatuses.includes("completed"));
    const startedChildren = links.filter((link) => link.childTurnStatuses.includes("started"));
    const waitedTools = results.filter(
        (event) =>
            /^(?:wait|wait_agent)$/.test(event.attributes.tool_name ?? event.attributes.tool ?? "") && (event.attributes.success === true || event.attributes.success === "true")
    );
    const acceptedCloses = acceptedStops.filter((event) => event.attributes.action === "close");
    const cleanupAccepted = acceptedStops.filter((event) => ["close", "stop", "interrupt"].includes(event.attributes.action));
    const attributedChildren = unique(spawned.map((event) => event.attributes.child_thread_id)).filter((child) => {
        const childResults = succeededTools.filter((event) => event.attributes["conversation.id"] === child);
        return (
            childResults.some((event) => (event.attributes.tool_name ?? event.attributes.tool) === "apply_patch") &&
            childResults.some((event) => (event.attributes.tool_name ?? event.attributes.tool) === "exec_command")
        );
    });
    return {
        checks: {
            sessionStart: check(sessionStarts.length > 0, sessionStarts.length, ["codex.conversation_starts"]),
            promptSubmission: check(prompts.length > 0, prompts.length, ["codex.user_prompt"]),
            modelRequest: check(requests > 0, requests, ["codex.api_request", "codex.websocket_request"]),
            toolExecution: check(results.length > 0, results.length, ["codex.tool_result"]),
            toolFailure: check(failedTools.length > 0, failedTools.length, ["codex.tool_result success=false"]),
            toolRecovery: check(recovered, succeededTools.length, ["same tool success=true after success=false"]),
            turnCompletion: check(closedSpans(turnSpans).length > 0, closedSpans(turnSpans).length, ["closed session_task.turn or run_turn span"]),
            sessionEnd: check(closedSpans(endSpans).length > 0, closedSpans(endSpans).length, ["closed root codex.exec span without ERROR status"]),
            subagentStart: check(startedChildren.length > 0, startedChildren.length, ["linked codex.multi_agent.turn.lifecycle status=started"]),
            subagentCompletion: check(completedChildren.length > 0, completedChildren.length, ["linked codex.multi_agent.turn.lifecycle status=completed"]),
            parentChildLink: check(links.length > 0, links.length, ["codex.multi_agent.spawned root_thread_id and child_thread_id"]),
            childWait: check(waitedTools.length > 0, waitedTools.length, ["wait tool success=true"]),
            childClose: check(acceptedCloses.length > 0, acceptedCloses.length, ["codex.multi_agent.stop_accepted accepted action=close"]),
            childCleanup: check(cleanupAccepted.length > 0, cleanupAccepted.length, ["native stop_accepted close, stop or interrupt; accepted operation only"]),
            delegatedWorkAttribution: check(attributedChildren.length > 0, attributedChildren.length, [
                "linked child conversation.id with successful apply_patch and exec_command",
            ]),
        },
        parentChildLinks: links,
        subagentEvents: events
            .filter((event) => lifecycleNames.has(event.name))
            .slice(0, 48)
            .map((event) => ({
                name: event.name,
                signal: event.signal,
                ...(identifier(event.attributes.child_thread_id, pseudonym) ? { child: identifier(event.attributes.child_thread_id, pseudonym) } : {}),
                ...Object.fromEntries(
                    ["status", "turn_kind", "action", "previous_status"].filter((key) => safeLabel(event.attributes[key])).map((key) => [key, event.attributes[key]])
                ),
            })),
        toolResults: { failed: failedTools.length, succeeded: succeededTools.length, laterSameToolSuccess: recovered },
        eventNames: unique(events.map((event) => event.name).filter(safeLabel)).slice(0, 100),
        lifecycleSpanNames: unique([...turnSpans, ...endSpans].map((record) => record.payload.name)),
        limitations: [
            "Turn and session completion use closed native spans, not inferred process exit",
            "Tool recovery records same-tool outcome order; independent final test proves the sample result",
            "Separate continuation probe validates interruption and in-memory rejoin; disk resume and forced compaction remain outside this run",
        ],
    };
}

export function selectEvidence(records) {
    const score = (record) => {
        const events = telemetryEvents({ [record.signal]: [record] });
        if (events.some((event) => lifecycleNames.has(event.name))) return 100;
        if (events.some((event) => /codex\.(?:tool_result|tool_decision|conversation_starts|user_prompt)$/.test(event.name))) return 80;
        if (
            ["session_loop", "session_task.turn", "run_turn", "codex.exec", "spawn_agent", "wait", "wait_agent", "close_agent", "exec_command", "apply_patch"].includes(
                record.payload?.name
            )
        )
            return 70;
        if (/codex\.multi_agent\./.test(record.payload?.name ?? "")) return 90;
        return 0;
    };
    return Object.fromEntries(
        ["logs", "metrics", "traces"].map((signal) => {
            const chosen = (records[signal] ?? [])
                .map((record, index) => ({ record, index, score: score(record) }))
                .sort((a, b) => b.score - a.score || a.index - b.index)
                .slice(0, 80)
                .sort((a, b) => a.index - b.index);
            return [signal, chosen.map(({ record }) => record)];
        })
    );
}

export async function continuation({ native, binary, directory, defaultArgs, environment, pseudonym }) {
    const args = ["app-server", "--stdio"];
    for (let index = 0; index < defaultArgs.length - 1; index++) {
        if (defaultArgs[index] === "-c" && /^(?:otel\.|windows\.sandbox=|check_for_update_on_startup=)/.test(defaultArgs[index + 1] ?? "")) args.push("-c", defaultArgs[++index]);
    }
    let threadId;
    let initialTurnId;
    let resumedTurnId;
    let phase = "initialize";
    let activityObserved = false;
    let interruptRequested = false;
    let interruptAccepted = false;
    let interruptedBoundary = false;
    let resumeRequested = false;
    let sameThreadResumed = false;
    let resumedTurnCompleted = false;
    let resumedMarkerObserved = false;
    let send;
    let close;
    const protocolErrors = [];
    const boundaries = [];
    const notificationCounts = {};
    const request = (id, method, params) => send({ id, method, params });
    const finish = () => {
        phase = "finished";
        close();
    };
    const maybeInterrupt = () => {
        if (phase === "initial-turn" && initialTurnId && activityObserved && !interruptRequested) {
            interruptRequested = true;
            request(4, "turn/interrupt", { threadId, turnId: initialTurnId });
        }
    };
    const maybeResume = () => {
        if (interruptAccepted && interruptedBoundary && !resumeRequested) {
            resumeRequested = true;
            phase = "resume";
            request(5, "thread/resume", { threadId });
        }
    };
    const run = await native(binary, args, {
        cwd: directory,
        env: environment,
        timeoutMs: 90_000,
        onStart(transport) {
            ({ send, close } = transport);
            request(1, "initialize", { clientInfo: { name: "cyan-lifecycle-validation", version: "0.1.0" }, capabilities: { experimentalApi: true } });
        },
        onEvent(event) {
            if (phase === "finished") return;
            if (event.error && Number.isInteger(event.id)) {
                const message = typeof event.error.message === "string" ? event.error.message : "";
                const category = /no rollout found|thread.*not found|model context/i.test(message)
                    ? "thread-history-unavailable"
                    : /ephemeral/i.test(message)
                      ? "ephemeral-thread-resume-rejected"
                      : /permission|approval|sandbox/i.test(message)
                        ? "native-policy-rejection"
                        : "native-protocol-error";
                protocolErrors.push({ requestId: event.id, code: Number.isInteger(event.error.code) ? event.error.code : null, category });
                finish();
                return;
            }
            if (event.id === 1 && event.result) {
                send({ method: "initialized" });
                phase = "thread-start";
                request(2, "thread/start", { cwd: directory, sandbox: "workspace-write", ephemeral: false });
            } else if (event.id === 2 && event.result?.thread?.id) {
                threadId = event.result.thread.id;
                phase = "initial-turn";
                boundaries.push("normal native test thread started");
                request(3, "turn/start", {
                    threadId,
                    input: [
                        {
                            type: "text",
                            text: "This is a safe interruption test. Do not call tools or subagents and do not read or edit files. Begin a detailed numbered explanation with fifty steps about why adding zero preserves an integer. The controller will interrupt this response.",
                        },
                    ],
                });
            } else if (event.id === 3 && event.result?.turn?.id) {
                initialTurnId = event.result.turn.id;
                maybeInterrupt();
            } else if (event.id === 4 && event.result) {
                interruptAccepted = true;
                boundaries.push("native turn interrupt accepted");
                maybeResume();
            } else if (event.id === 5 && event.result?.thread?.id) {
                sameThreadResumed = event.result.thread.id === threadId;
                if (!sameThreadResumed) {
                    protocolErrors.push({ requestId: 5, code: null });
                    finish();
                    return;
                }
                boundaries.push("same native test thread resumed");
                phase = "resumed-turn";
                request(6, "turn/start", {
                    threadId,
                    input: [
                        { type: "text", text: "Continue after the interruption. Reply exactly LIFECYCLE_CONTINUED. Do not call tools or subagents and do not read or edit files." },
                    ],
                });
            } else if (event.id === 6 && event.result?.turn?.id) {
                resumedTurnId = event.result.turn.id;
            }
            const method = event.method;
            if (typeof method !== "string") return;
            if (
                [
                    "thread/started",
                    "turn/started",
                    "turn/completed",
                    "item/started",
                    "item/completed",
                    "item/agentMessage/delta",
                    "item/reasoning/textDelta",
                    "item/reasoning/summaryTextDelta",
                ].includes(method)
            )
                notificationCounts[method] = (notificationCounts[method] ?? 0) + 1;
            const params = event.params ?? {};
            if (params.threadId !== threadId) return;
            if (method === "turn/started" && params.turn?.id) {
                if (phase === "initial-turn") initialTurnId = params.turn.id;
                else if (phase === "resumed-turn") resumedTurnId = params.turn.id;
            }
            if (
                phase === "initial-turn" &&
                ((method === "item/started" && ["reasoning", "agentMessage"].includes(params.item?.type)) ||
                    ["item/agentMessage/delta", "item/reasoning/textDelta", "item/reasoning/summaryTextDelta"].includes(method))
            ) {
                activityObserved = true;
                maybeInterrupt();
            }
            if (method === "turn/completed" && params.turn?.id === initialTurnId) {
                interruptedBoundary = params.turn.status === "interrupted";
                if (!interruptedBoundary) {
                    boundaries.push("initial turn ended before a confirmed interruption");
                    finish();
                    return;
                }
                boundaries.push("explicit interrupted turn boundary");
                maybeResume();
            }
            if (phase === "resumed-turn" && method === "item/agentMessage/delta" && typeof params.delta === "string" && params.delta.includes("LIFECYCLE_CONTINUED"))
                resumedMarkerObserved = true;
            if (
                phase === "resumed-turn" &&
                method === "item/completed" &&
                params.item?.type === "agentMessage" &&
                typeof params.item.text === "string" &&
                params.item.text.trim() === "LIFECYCLE_CONTINUED"
            )
                resumedMarkerObserved = true;
            if (phase === "resumed-turn" && method === "turn/completed" && params.turn?.id === resumedTurnId) {
                resumedTurnCompleted = params.turn.status === "completed" && resumedTurnId !== initialTurnId;
                if (resumedTurnCompleted) boundaries.push("new turn completed on the resumed thread");
                finish();
            }
        },
    });
    const interruptionPassed = activityObserved && interruptRequested && interruptAccepted && interruptedBoundary;
    const resumptionPassed = interruptionPassed && sameThreadResumed && resumedTurnCompleted && resumedMarkerObserved;
    return {
        checks: {
            interruption: check(interruptionPassed, interruptedBoundary ? 1 : 0, ["model activity followed by turn/interrupt and turn/completed status interrupted"]),
            resumption: check(resumptionPassed, resumedTurnCompleted ? 1 : 0, ["thread/resume rejoins same native test thread and a new turn completes"]),
        },
        nativeExecution: {
            exitCode: run.exitCode,
            timedOut: run.timedOut,
            durationMs: run.durationMs,
            outputBytes: run.outputBytes,
            outputPersisted: false,
            nativeTestSessionPersisted: true,
            ...(run.outputTruncated !== undefined ? { outputTruncated: run.outputTruncated } : {}),
            ...(run.dialogueFailure !== undefined ? { dialogueFailure: run.dialogueFailure } : {}),
        },
        ...(identifier(threadId, pseudonym) ? { thread: identifier(threadId, pseudonym) } : {}),
        ...(identifier(initialTurnId, pseudonym) ? { interruptedTurn: identifier(initialTurnId, pseudonym) } : {}),
        ...(identifier(resumedTurnId, pseudonym) ? { resumedTurn: identifier(resumedTurnId, pseudonym) } : {}),
        activityObserved,
        interruptRequested,
        interruptAccepted,
        interruptedBoundary,
        sameThreadResumed,
        resumedTurnCompleted,
        resumedMarkerObserved,
        notificationCounts,
        boundaries: boundaries.slice(0, 12),
        protocolErrors: protocolErrors.slice(0, 8),
        limitations: [
            "The harmless test thread uses normal native history; resume is checked in the same process, not after restart",
            "Protocol boundaries are native observations and are assessed separately from exported OTLP",
        ],
    };
}
