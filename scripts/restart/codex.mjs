import { randomBytes } from "node:crypto";

const check = (condition, evidence) => ({ status: condition ? "PASS" : "NOT OBSERVED", count: condition ? 1 : 0, evidence });
const identifier = (value, pseudonym) => (typeof value === "string" && value.length > 0 && value.length < 256 ? `id-${pseudonym(value)}` : undefined);
const timeOf = (value) => (typeof value === "number" && Number.isFinite(value) ? value : typeof value === "string" ? Date.parse(value) : NaN);
const protocolCategory = (message) =>
    /no rollout found|thread.*not found|model context/i.test(message)
        ? "thread-history-unavailable"
        : /ephemeral/i.test(message)
          ? "ephemeral-thread-resume-rejected"
          : /permission|approval|sandbox/i.test(message)
            ? "native-policy-rejection"
            : /auth|401|unauthorized/i.test(message)
              ? "native-authentication-error"
              : "native-protocol-error";

function appServerArguments(defaultArgs) {
    const args = ["app-server", "--stdio"];
    for (let index = 0; index < defaultArgs.length - 1; index++) {
        if (defaultArgs[index] === "-c" && /^(?:otel\.|windows\.sandbox=|check_for_update_on_startup=)/.test(defaultArgs[index + 1] ?? "")) args.push("-c", defaultArgs[++index]);
    }
    return args;
}

async function runPhase({ native, binary, args, directory, environment, previousThreadId, prompt }) {
    let threadId = previousThreadId;
    let turnId;
    let send;
    let close;
    let finished = false;
    let turnCompleted = false;
    let sessionResolved = false;
    let sameRequestedThread = false;
    let unsubscribeAccepted = false;
    let unsubscribeRequested = false;
    let nativeHistoryPathPresent = false;
    let answer = "";
    let completeAnswer = "";
    let toolUseCount = 0;
    const protocolErrors = [];
    const notificationCounts = {};
    const request = (id, method, params) => send({ id, method, params });
    const finish = () => {
        finished = true;
        close();
    };
    const run = await native(binary, args, {
        cwd: directory,
        env: environment,
        timeoutMs: 120_000,
        onStart(transport) {
            ({ send, close } = transport);
            request(1, "initialize", { clientInfo: { name: "cyan-restart-validation", version: "0.1.0" }, capabilities: { experimentalApi: true } });
        },
        onEvent(event) {
            if (finished) return;
            if (event.error && Number.isInteger(event.id)) {
                protocolErrors.push({
                    requestId: event.id,
                    code: Number.isInteger(event.error.code) ? event.error.code : null,
                    category: protocolCategory(String(event.error.message ?? "")),
                });
                finish();
                return;
            }
            if (event.id === 1 && event.result) {
                send({ method: "initialized" });
                request(
                    2,
                    previousThreadId ? "thread/resume" : "thread/start",
                    previousThreadId ? { threadId: previousThreadId, cwd: directory, sandbox: "workspace-write" } : { cwd: directory, sandbox: "workspace-write", ephemeral: false }
                );
            } else if (event.id === 2 && event.result?.thread?.id) {
                threadId = event.result.thread.id;
                sessionResolved = true;
                sameRequestedThread = previousThreadId ? threadId === previousThreadId : true;
                nativeHistoryPathPresent = typeof event.result.thread.path === "string" && event.result.thread.path.length > 0;
                if (!sameRequestedThread) {
                    protocolErrors.push({ requestId: 2, code: null, category: "different-session-returned" });
                    finish();
                    return;
                }
                request(3, "turn/start", { threadId, input: [{ type: "text", text: prompt }] });
            } else if (event.id === 3 && event.result?.turn?.id) {
                turnId = event.result.turn.id;
            } else if (event.id === 4 && event.result) {
                unsubscribeAccepted = true;
                finish();
            }
            const method = event.method;
            if (typeof method !== "string") return;
            if (["thread/started", "turn/started", "turn/completed", "item/started", "item/completed", "item/agentMessage/delta"].includes(method))
                notificationCounts[method] = (notificationCounts[method] ?? 0) + 1;
            if (/requestApproval|requestPermissions/i.test(method)) {
                protocolErrors.push({ requestId: Number.isInteger(event.id) ? event.id : null, code: null, category: "native-approval-required" });
                finish();
                return;
            }
            const params = event.params ?? {};
            if (params.threadId !== threadId) return;
            if (method === "turn/started" && params.turn?.id) turnId = params.turn.id;
            const isCurrentTurn = !params.turnId || params.turnId === turnId;
            if (["item/started", "item/completed"].includes(method) && isCurrentTurn && !["userMessage", "agentMessage", "reasoning"].includes(params.item?.type)) toolUseCount++;
            if (method === "item/agentMessage/delta" && isCurrentTurn && typeof params.delta === "string" && answer.length < 4096) answer += params.delta;
            if (method === "item/completed" && isCurrentTurn && params.item?.type === "agentMessage" && typeof params.item.text === "string")
                completeAnswer = params.item.text.slice(0, 4096);
            if (method === "turn/completed" && params.turn?.id === turnId && !unsubscribeRequested) {
                turnCompleted = params.turn.status === "completed";
                unsubscribeRequested = true;
                request(4, "thread/unsubscribe", { threadId });
            }
        },
    });
    return {
        run,
        threadId,
        turnId,
        sessionResolved,
        sameRequestedThread,
        turnCompleted,
        unsubscribeAccepted,
        nativeHistoryPathPresent,
        answer: (completeAnswer || answer).trim(),
        toolUseCount,
        notificationCounts,
        protocolErrors,
    };
}

function phaseMetadata(phase, pseudonym) {
    const run = phase.run;
    return {
        nativeExecution: {
            processId: Number.isInteger(run.pid) ? identifier(String(run.pid), pseudonym) : null,
            startedAt: run.startedAt ?? null,
            closedAt: run.closedAt ?? null,
            exitCode: run.exitCode,
            timedOut: run.timedOut,
            durationMs: run.durationMs,
            outputBytes: run.outputBytes,
            outputPersisted: false,
            outputTruncated: run.outputTruncated ?? false,
            dialogueFailure: run.dialogueFailure ?? null,
            nativeTestSessionPersisted: true,
        },
        ...(identifier(phase.threadId, pseudonym) ? { session: identifier(phase.threadId, pseudonym) } : {}),
        ...(identifier(phase.turnId, pseudonym) ? { turn: identifier(phase.turnId, pseudonym) } : {}),
        sessionResolved: phase.sessionResolved,
        sameRequestedThread: phase.sameRequestedThread,
        turnCompleted: phase.turnCompleted,
        unsubscribeAccepted: phase.unsubscribeAccepted,
        nativeHistoryPathPresent: phase.nativeHistoryPathPresent,
        toolUseCount: phase.toolUseCount,
        notificationCounts: phase.notificationCounts,
        protocolErrors: phase.protocolErrors.slice(0, 8),
    };
}

function clean(phase) {
    const run = phase?.run;
    return Boolean(
        run &&
        run.exitCode === 0 &&
        !run.timedOut &&
        !run.outputTruncated &&
        !run.dialogueFailure &&
        phase.protocolErrors.length === 0 &&
        phase.turnCompleted &&
        phase.unsubscribeAccepted &&
        phase.toolUseCount === 0
    );
}

export async function restart({ native, binary, directory, defaultArgs, environment, pseudonym }) {
    const args = appServerArguments(defaultArgs);
    const nonce = `validation-${randomBytes(16).toString("hex")}`;
    const rememberPrompt = `This is a harmless native session restart validation. Remember this random validation nonce for a later turn in this same chat: ${nonce}. Do not call tools, create subagents, read or write files, use network tools, install anything, or change configuration or authentication. Reply exactly SAVED.`;
    const recallPrompt =
        "This is the later turn after the native process has exited and a new process has resumed this chat. What was the exact random validation nonce given in the earlier turn? Reply with only that nonce, without formatting. Do not call tools, create subagents, read or write files, use network tools, install anything, or change configuration or authentication.";
    const phaseA = await runPhase({ native, binary, args, directory, environment, prompt: rememberPrompt });
    const seedAcknowledged = phaseA.answer === "SAVED";
    const phases = [{ name: "beforeExit", ...phaseMetadata(phaseA, pseudonym) }];
    let phaseB;
    if (clean(phaseA) && seedAcknowledged && phaseA.threadId) {
        // Awaiting native() observes the first process close before starting the new process.
        phaseB = await runPhase({ native, binary, args, directory, environment, previousThreadId: phaseA.threadId, prompt: recallPrompt });
        phases.push({ name: "afterRestart", ...phaseMetadata(phaseB, pseudonym) });
    }
    const differentProcesses = Boolean(Number.isInteger(phaseA.run.pid) && Number.isInteger(phaseB?.run.pid) && phaseA.run.pid !== phaseB.run.pid);
    const phaseAClosed = timeOf(phaseA.run.closedAt);
    const phaseBStarted = timeOf(phaseB?.run.startedAt);
    const exitedBeforeRestart = Number.isFinite(phaseAClosed) && Number.isFinite(phaseBStarted) && phaseAClosed <= phaseBStarted;
    const restartPassed = Boolean(clean(phaseA) && phaseB && clean(phaseB) && differentProcesses && exitedBeforeRestart);
    const resumedSamePersistedSession = Boolean(
        restartPassed && phaseB.sessionResolved && phaseB.sameRequestedThread && phaseB.threadId === phaseA.threadId && phaseB.turnId !== phaseA.turnId
    );
    const exactRecall = Boolean(phaseB && phaseB.answer === nonce);
    const recallPromptContainsNonce = recallPrompt.includes(nonce);
    const memoryPreserved = resumedSamePersistedSession && seedAcknowledged && exactRecall && !recallPromptContainsNonce;
    phaseA.run.output = "";
    phaseA.answer = "";
    if (phaseB) {
        phaseB.run.output = "";
        phaseB.answer = "";
    }
    return {
        checks: {
            restart: check(restartPassed, ["Different native process PIDs; first process closed before the new process started; both exited cleanly"]),
            persistedSessionResume: check(resumedSamePersistedSession, ["New native process resumed the exact saved thread and completed a new turn"]),
            memoryPreserved: check(memoryPreserved, ["Exact random nonce recalled after process restart; recall prompt did not contain the nonce; no tools observed"]),
        },
        ...(identifier(phaseA.threadId, pseudonym) ? { sessionId: identifier(phaseA.threadId, pseudonym) } : {}),
        phases,
        seedAcknowledged,
        differentProcesses,
        exitedBeforeRestart,
        resumedSamePersistedSession,
        exactRecall,
        recallPromptContainsNonce,
        source: "Existing native Codex app-server protocol with normal native session history",
        nativeHistory: "Harmless validation instructions and random nonce retained by native Codex history; runner does not persist the nonce or raw native output",
        limitations: [
            "Tests a graceful native process exit and subsequent cold session resume, not machine reboot or crash recovery",
            "Process observations and exact recall are evaluated separately from OTLP export coverage",
        ],
    };
}
