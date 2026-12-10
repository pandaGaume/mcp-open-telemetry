import { randomBytes, randomUUID } from "node:crypto";

const check = (status, evidence, count = 0) => ({ status, count, evidence: [evidence] });

function parseNative(output) {
    const events = [];
    for (const line of output.split(/\r?\n/)) {
        try {
            const event = JSON.parse(line);
            if (event && typeof event === "object" && !Array.isArray(event)) events.push(event);
        } catch {
            // Native non-JSON diagnostics stay in memory and are not retained.
        }
    }
    let lastResult;
    const sessionIds = new Set();
    const eventTypes = new Map();
    let toolCalls = 0;
    for (const event of events) {
        if (typeof event.session_id === "string" && event.session_id) sessionIds.add(event.session_id);
        if (event.type === "result") lastResult = event;
        if (event.type === "assistant" && Array.isArray(event.message?.content)) toolCalls += event.message.content.filter((block) => block.type === "tool_use").length;
        if (typeof event.type === "string" && /^[a-z_]{1,40}$/.test(event.type)) {
            const label = typeof event.subtype === "string" && /^[a-z_]{1,60}$/.test(event.subtype) ? `${event.type}.${event.subtype}` : event.type;
            eventTypes.set(label, (eventTypes.get(label) ?? 0) + 1);
        }
    }
    return { lastResult, sessionIds, toolCalls, eventTypes: Object.fromEntries([...eventTypes].sort().slice(0, 40)) };
}

function timeValue(value) {
    if (typeof value === "number" && Number.isFinite(value)) return value;
    if (typeof value === "string") {
        const parsed = Date.parse(value);
        if (Number.isFinite(parsed)) return parsed;
    }
    return null;
}

function clean(run, parsed) {
    return (
        run.exitCode === 0 &&
        !run.timedOut &&
        !run.outputTruncated &&
        !run.dialogueFailure &&
        parsed.lastResult?.subtype === "success" &&
        parsed.lastResult.is_error !== true &&
        parsed.toolCalls === 0
    );
}

function phaseMetadata(run, parsed, pseudonym) {
    const start = timeValue(run.startedAt);
    const end = timeValue(run.closedAt);
    return {
        processId: Number.isInteger(run.pid) ? `id-${pseudonym(run.pid)}` : null,
        startedAt: start === null ? null : new Date(start).toISOString(),
        closedAt: end === null ? null : new Date(end).toISOString(),
        exitCode: run.exitCode,
        timedOut: run.timedOut,
        durationMs: run.durationMs,
        outputBytes: run.outputBytes,
        outputTruncated: Boolean(run.outputTruncated),
        dialogueFailure: Boolean(run.dialogueFailure),
        outputPersisted: false,
        successfulResult: parsed.lastResult?.subtype === "success" && parsed.lastResult?.is_error !== true,
        sessionCount: parsed.sessionIds.size,
        sessionIds: [...parsed.sessionIds].slice(0, 3).map((id) => `id-${pseudonym(id)}`),
        actualToolCalls: parsed.toolCalls,
        eventTypes: parsed.eventTypes,
    };
}

export async function restart({ native, binary, directory, environment, pseudonym }) {
    const sessionId = randomUUID();
    const nonce = `RESTART-${randomBytes(16).toString("hex")}`;
    const firstPrompt = `This is a harmless native persisted-session validation. Remember the exact marker ${nonce} in this conversation. The caller will exit this process, then resume this same saved session in a new process. Reply with exactly READY. Do not call tools, read or write files, install anything, access credentials, or change settings.`;
    const secondPrompt =
        "This is a new process resuming our saved conversation. Recall the exact validation marker from my previous message. Reply with that marker only, with no prose or formatting. Do not call tools, read or write files, access credentials, or change settings.";
    const common = ["--print", "--output-format", "stream-json", "--verbose", "--tools", "", "--strict-mcp-config", "--mcp-config", JSON.stringify({ mcpServers: {} })];
    const phaseA = await native(binary, [...common, "--session-id", sessionId, firstPrompt], { cwd: directory, env: environment, timeoutMs: 90000 });
    const parsedA = parseNative(phaseA.output);
    const phaseAConfirmed = clean(phaseA, parsedA) && parsedA.sessionIds.size === 1 && parsedA.sessionIds.has(sessionId);
    const result = {
        checks: {
            restart: check("NOT TESTED", "The first native process did not complete successfully; a second process was not launched"),
            persistedSessionResume: check("NOT TESTED", "Requires a successful first native session and a distinct resumed process"),
            memoryPreserved: check("NOT TESTED", "Requires exact marker recall without supplying it to the resumed process"),
        },
        sessionId: `id-${pseudonym(sessionId)}`,
        phases: [{ phase: "create", ...phaseMetadata(phaseA, parsedA, pseudonym) }],
        processBoundary: { differentProcessIds: false, firstClosedBeforeSecondStarted: false },
        sessionContinuity: { sessionId: `id-${pseudonym(sessionId)}`, firstMatchedRequestedSession: phaseAConfirmed, secondMatchedRequestedSession: false, sameSession: false },
        memoryChallenge: { randomBits: 128, exactRecall: false, suppliedToResumePrompt: secondPrompt.includes(nonce), rawMarkerPersistedByValidator: false },
        configuration: {
            persistentAgentSettingsWritten: false,
            additionalWorkstationBinary: false,
            toolPermissionsGranted: false,
            modelOverride: false,
            nativeSessionPersistenceRequested: true,
        },
        history:
            "The native Claude history retains this harmless validation conversation, including its random marker. The validator does not read history files, remove native history, or save raw CLI output, the marker, or the real session ID in its evidence.",
        scope: "A new operating-system process resumes an exact native saved session after the first process exits. This is separate from same-process continuation, system reboot, crash recovery, or compaction.",
        sources: [
            "https://code.claude.com/docs/en/headless#continue-conversations",
            "https://code.claude.com/docs/en/cli-reference",
            "https://code.claude.com/docs/en/agent-sdk/sessions#resume-by-id",
        ],
    };
    phaseA.output = "";
    if (!phaseAConfirmed) {
        result.checks.restart = check("BLOCKED", "The first native process failed, returned an unexpected session, or called a tool");
        return result;
    }
    const phaseBArgs = [...common, "--resume", sessionId, secondPrompt];
    result.memoryChallenge.suppliedToResumePrompt = phaseBArgs.some((value) => value.includes(nonce));
    const phaseB = await native(binary, phaseBArgs, { cwd: directory, env: environment, timeoutMs: 90000 });
    const parsedB = parseNative(phaseB.output);
    result.phases.push({ phase: "resume", ...phaseMetadata(phaseB, parsedB, pseudonym) });
    const firstClosed = timeValue(phaseA.closedAt);
    const secondStarted = timeValue(phaseB.startedAt);
    const differentProcesses = Number.isInteger(phaseA.pid) && Number.isInteger(phaseB.pid) && phaseA.pid !== phaseB.pid;
    const ordered = firstClosed !== null && secondStarted !== null && firstClosed <= secondStarted;
    const phaseBConfirmed = clean(phaseB, parsedB) && parsedB.sessionIds.size === 1 && parsedB.sessionIds.has(sessionId);
    const exactRecall = typeof parsedB.lastResult?.result === "string" && parsedB.lastResult.result.trim() === nonce;
    const processRestart = differentProcesses && ordered;
    const resumed = processRestart && phaseBConfirmed;
    const preserved = resumed && exactRecall && !result.memoryChallenge.suppliedToResumePrompt;
    result.processBoundary = { differentProcessIds: differentProcesses, firstClosedBeforeSecondStarted: ordered };
    result.sessionContinuity.secondMatchedRequestedSession = phaseBConfirmed;
    result.sessionContinuity.sameSession = phaseAConfirmed && phaseBConfirmed;
    result.memoryChallenge.exactRecall = exactRecall;
    result.checks.restart = check(
        processRestart ? "PASS" : "PARTIAL",
        "Distinct native process IDs and first process close timestamp at or before second process startup",
        Number(processRestart)
    );
    result.checks.persistedSessionResume = check(
        resumed ? "PASS" : "PARTIAL",
        "New native --resume process returned the exact saved session ID with a successful result and no tool calls",
        Number(resumed)
    );
    result.checks.memoryPreserved = check(
        preserved ? "PASS" : "PARTIAL",
        "Resumed process recalled the exact random 128-bit marker; marker was absent from its invocation",
        Number(preserved)
    );
    phaseB.output = "";
    return result;
}
