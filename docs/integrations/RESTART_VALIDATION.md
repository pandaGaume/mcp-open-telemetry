# Native session resume after process restart

Validated on 2026-12-10 with the existing Claude Code 2.1.278 and desktop-packaged Codex 0.174.0-alpha.17. **Both clients pass saved-session resume after the first native process exits.** This is additional evidence beyond the earlier [same-process lifecycle validation](LIFECYCLE_VALIDATION.md).

Evidence: [machine-readable results](restart-results.json), [Claude OTLP fixture](../../fixtures/claude/restart.sanitized.json), [Codex OTLP fixture](../../fixtures/codex/restart.sanitized.json). Previous single-turn and lifecycle captures are preserved separately.

## What was executed

The first process creates a new native saved session, receives a fresh harmless random 128-bit marker, completes its turn and exits. Only after its close event does the runner launch a distinct second operating-system process. That process resumes the exact session by identifier and must recall the marker from history. Its invocation does not contain the marker. No tool operation is allowed to support the memory proof.

Claude uses --session-id to create the saved session and --resume to restore it in a new CLI process. Codex uses two independent app-server processes: thread/start and a completed turn in the first, then thread/resume and a new completed turn in the second. Codex thread/unsubscribe is acknowledged before EOF and process exit. Its Windows sandbox remains MXC with workspace-write and managed restrictions.

The proof requires two different process identifiers, first-process close at or before second-process start, successful native completion, exact session identity, exact marker recall and zero observed tool use. The validator stores pseudonymous identifiers and booleans, not the marker or response text.

## Results

| Check                                                      | Claude Code           | Codex                 |
| ---------------------------------------------------------- | --------------------- | --------------------- |
| First native process completed and exited                  | PASS                  | PASS                  |
| Distinct second process launched afterward                 | PASS                  | PASS                  |
| Exact saved session restored                               | PASS                  | PASS                  |
| Random marker recalled without resupplying it              | PASS                  | PASS                  |
| Tool operations during memory validation                   | 0                     | 0                     |
| Authentication before and after                            | claude.ai unchanged   | ChatGPT unchanged     |
| Same session observed through MCP before and after restart | PASS: 18 / 17 records | PASS: 30 / 28 records |
| Ingestion loss or indeterminate writes                     | None observed         | None observed         |
| Additional workstation binary                              | None installed        | None installed        |

Received totals cover both processes: Claude sent 17 logs, 14 metric data points and 4 spans; Codex sent 34 logs, 377 metric data points and 2,068 spans. Session correlation compares directly received identifiers and source timestamps across the second-process launch boundary. It does not fabricate a dedicated restart event.

The Claude first process closed at 21:46:49.193 UTC and its second started at 21:46:49.195 UTC. The Codex first process closed and its second started within the same recorded millisecond, 21:50:14.358 UTC; separate PID pseudonyms and the awaited close callback establish the order, rather than timestamp precision alone.

## Persistence and scope

Both clients intentionally use their existing native local history for these harmless validation sessions. That history can retain the challenge conversation and normal native metadata. The validator does not read authentication or history files, remove existing history, alter subscription billing, install a runtime or change persistent agent settings.

Raw CLI output, prompt/response/tool bodies, raw session identifiers and the random marker are not retained in the gateway evidence or fixtures. OTLP privacy controls remain active; fixtures use an unsaved per-run HMAC salt and an attribute allowlist. Fixture size is capped at 80 representative records per signal, while the result records the full observed counts.

This validates graceful native process exit and subsequent cold session resume. It does not establish crash recovery, power-loss recovery, a Windows reboot, forced context compaction, restoration of running subagents, or durable telemetry storage. The telemetry gateway stayed running during both processes and still uses volatile bounded memory. Its eventual durable restart behavior remains a separate storage milestone.

## Reproduction

Use the installed clients and dependencies with their existing subscription authentication:

```sh
node scripts/restart-validation.mjs claude
node scripts/restart-validation.mjs codex
```

Run sequentially because each command updates its entry in the shared report. These commands call the clients' normal model services and keep new harmless native history. No package or tool is installed. Working directories are isolated under the ignored .local/restart-validation directory.

## Sources

[Claude headless continuation](https://code.claude.com/docs/en/headless#continue-conversations), [Claude CLI reference](https://code.claude.com/docs/en/cli-reference), [Claude saved sessions](https://code.claude.com/docs/en/agent-sdk/sessions#resume-by-id), [installed-version Codex thread-start protocol](https://github.com/openai/codex/blob/rust-v0.174.0-alpha.17/codex-rs/app-server-protocol/schema/json/v2/ThreadStartParams.json), and [Codex thread-resume protocol](https://github.com/openai/codex/blob/rust-v0.174.0-alpha.17/codex-rs/app-server-protocol/schema/json/v2/ThreadResumeParams.json).
