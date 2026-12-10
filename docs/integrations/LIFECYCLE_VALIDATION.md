# Native lifecycle and subagent validation

Validated on 2026-12-10 using the existing Claude Code 2.1.278 and desktop-packaged Codex 0.174.0-alpha.17. Both clients performed a real native subagent task, then a separate interruption and continuation dialogue. **The exercised behaviors pass; complete OTLP lifecycle visibility remains PARTIAL.** Missing events are not invented to turn that result into a full-coverage claim.

Evidence: [machine-readable lifecycle results](lifecycle-results.json), [Claude OTLP fixture](../../fixtures/claude/lifecycle.sanitized.json), [Codex OTLP fixture](../../fixtures/codex/lifecycle.sanitized.json). The earlier [single-turn baseline](LIVE_VALIDATION.md) and its fixtures are preserved separately.

A later [two-process restart validation](RESTART_VALIDATION.md) now establishes saved-session recovery after graceful native process exit on both clients. It has separate captures and does not change the scope or source gaps of this earlier lifecycle scenario.

## Scenarios and independent checks

The normal scenario reads the buggy addition function and its unchanged test, runs the test before the fix, delegates the implementation change to exactly one native subagent, waits for its result, and has the parent inspect the resulting source and run the test again. The runner independently checks the changed implementation, byte-for-byte unchanged test, successful Node test, native exit status and authentication before and after the run.

The controlled failure is a real test assertion failure, not a permission denial or a command-launch failure. Native test-result evidence and exporter tool-result evidence are assessed separately. Successful child work must be linked to the child by directly observed identifiers or span ancestry; a successful parent result alone does not establish delegation.

The second scenario requests no file or tool operations and starts a real model response, sends the native interruption request only after observed model activity, verifies its acknowledgement and interrupted boundary, and submits a new turn in the same session. Claude uses its stream-json control protocol. Codex uses its installed app-server protocol, including turn/interrupt and thread/resume. A completed follow-up with the expected marker proves continuation. EOF and process exit are recorded separately from exported session-end events.

No forced context compaction, recovery after process restart, exhaustive failure injection, agent teams or deeply nested delegation is established by these bounded scenarios. Resume here means continuation or rejoining the same running native session, even where Codex also writes normal native history.

## Observed coverage

| Observation                                  | Claude Code                                                              | Codex                                                                                |
| -------------------------------------------- | ------------------------------------------------------------------------ | ------------------------------------------------------------------------------------ |
| Session start, prompt and model activity     | PASS via OTLP                                                            | PASS via OTLP                                                                        |
| Tools and token usage                        | PASS via OTLP                                                            | PASS via OTLP                                                                        |
| Controlled test failure and recovery         | PASS in native scenario and OTLP                                         | PASS in native scenario; command failure is not separately exposed by minimized OTLP |
| One real subagent starts and completes       | PASS                                                                     | PASS                                                                                 |
| Parent/child relationship                    | PASS via native tool IDs and same-trace Agent ancestry                   | PASS via explicit OTLP spawned/child-turn identifiers                                |
| Delegated implementation change              | PASS, successful child Edit linked to Agent                              | PASS, successful child apply_patch linked to child conversation                      |
| Final source and unchanged test              | PASS, independent test succeeds                                          | PASS, independent test succeeds                                                      |
| Interruption during real model activity      | PASS via native protocol                                                 | PASS via native protocol                                                             |
| Same-session continuation after interruption | PASS via native protocol                                                 | PASS via native protocol                                                             |
| Native processes terminate normally          | PASS                                                                     | PASS                                                                                 |
| Explicit exported session end                | NOT OBSERVED                                                             | PASS, completed root codex.exec span                                                 |
| Explicit child process shutdown              | Foreground child completion observed; no separate process-shutdown claim | Interrupt accepted after child completed; no close/shutdown claim                    |
| Authentication before and after              | PASS, claude.ai unchanged                                                | PASS, ChatGPT unchanged                                                              |
| Additional workstation binary                | None installed                                                           | None installed                                                                       |
| Complete OTLP lifecycle coverage             | PARTIAL                                                                  | PARTIAL                                                                              |

Native protocol results are verification evidence, not telemetry injected into the receiver. Interruption and continuation are proven at the native protocol boundary; this does not assert that every boundary is exported as its own OTLP event.

## Claude observations

The native stream links child Read, Edit and Bash calls to the parent Agent tool invocation with parent_tool_use_id. Actual OTLP traces independently place successful child tools under that Agent in the same trace, and a subagent_completed event is received. Pseudonymous gen_ai.tool.call.id values allow deterministic joins between these directly observed records. Argument classifications retain only booleans identifying the exact sample edit and test command; no command or local path text is retained.

The capture distinguishes actual Node assertion output from unrelated tool failures. The final implementation and the original test are checked independently after the agent exits. Exact child test attribution and parent review have dedicated checks in the machine-readable result, separate from generic child Bash success.

The interruption probe observes real assistant activity, a matching control acknowledgement, an explicit native user-interruption marker and an interrupted error result. The follow-up succeeds in the same session. A generic transport-aborted error alone cannot pass this check.

No explicit SessionEnd event was received. Completed interaction spans and a successful process exit establish their own boundaries, but neither is relabeled as an exported session-end event. The installed version also predates some newer documented agent log fields; the result uses actual span ancestry rather than assuming those fields exist.

## Codex observations and native history

The initial lifecycle attempt used --ephemeral. Its native subagent creation failed with no rollout found for thread id, and thread/resume was rejected for the same missing native history. That [sanitized failed attempt](codex-lifecycle-ephemeral-2026-12-10.json) is retained. The successful scenario uses normal native history for the harmless test sessions and fork_turns set to none. No persistent settings or authentication were changed.

Normal native history means Codex may keep its own scenario inputs and tool results locally, as during ordinary CLI use. This differs from the validation script, gateway and sanitized fixtures, which do not persist raw CLI output or conversation/tool content. No account secret or native authentication file is read by the validation script.

Direct OTLP events include codex.multi_agent.spawned, codex.multi_agent.turn.lifecycle with started and completed status, and codex.multi_agent.stop_accepted. The same child identifier links creation, work and completion. Successful apply_patch and exec_command observations identify the child conversation. The parent independently checks the result.

This installation exposes interrupt_agent rather than close_agent. The recorded cleanup action is interrupt with previous_status completed. It is an accepted control action on a completed child, not proof of process shutdown. The completed root codex.exec span separately establishes the parent execution boundary.

All received Codex tool-result events in the successful scenario report tool API success, including the invocation whose Node assertion failed. The native command item carries the real nonzero exit and failing TAP assertion. Privacy-minimized OTLP does not retain that command output, so its test-failure/recovery cells remain NOT OBSERVED instead of borrowing the native result.

Codex continues to use the existing desktop binary, default model and ChatGPT login. On Windows, MXC is selected per invocation with workspace-write and managed restrictions retained. No helper installation or global sandbox configuration change was made.

## Counts, integrity and latency

| Source      | Logs | Metric data points | Spans |
| ----------- | ---: | -----------------: | ----: |
| Claude Code |   76 |                 63 |    44 |
| Codex       |  117 |               1174 |  8027 |

Counts cover the normal scenario and its separate continuation probe. Receiver counters show no authentication, parsing, overload, timeout, storage, rejection or indeterminate-write increase during either final capture. Native output was not truncated. The observation query refuses to classify a truncated result set. Fixtures retain at most 80 representative records per signal, while the result records the complete observed counts.

Export latency is measured from source timestamp to receiver admission and includes native batching. The source clocks and timestamp precision can differ; submillisecond minima are not precision guarantees. Per-agent sample counts, median and extremes are in lifecycle-results.json. These values do not promise live visibility within one second or measure model execution overhead separately.

## Reproduction and limits

Use the already installed dependencies and native clients, with their existing subscription authentication:

```sh
node scripts/live-validation.mjs claude --lifecycle
node scripts/live-validation.mjs codex --lifecycle
```

Run the commands sequentially because each updates its entry in the shared report. These commands invoke the clients' normal model services. They do not install packages or tools. Native task files are isolated under the ignored .local/live-validation/lifecycle directory. The basic command without --lifecycle still performs the original single-turn test and writes its separate baseline evidence.

Telemetry uses separate ephemeral ingestion credentials and a real authenticated broker slot. Source-side collection of prompt/response/tool content remains disabled; the gateway privacy stage and fixture allowlist remain active. Identifiers are pseudonymized with an unsaved per-run HMAC salt. Raw batches and CLI output are discarded by the validation script.

Work stops at the M2 evidence review. Missing lifecycle visibility may require native exporter support or a future separately scoped connector. No hooks, agent runtime, durable store or M3 integration were added to the generic receiver.

## Sources

[Claude monitoring](https://code.claude.com/docs/en/monitoring-usage), [native subagents](https://code.claude.com/docs/en/sub-agents), [streaming and interruption](https://code.claude.com/docs/en/agent-sdk/streaming-vs-single-mode), [official Claude control protocol source](https://github.com/anthropics/claude-agent-sdk-python/blob/main/src/claude_agent_sdk/_internal/query.py), [installed-version Codex subagent telemetry](https://github.com/openai/codex/blob/rust-v0.174.0-alpha.17/codex-rs/otel/src/subagent.rs), [Codex thread-start protocol](https://github.com/openai/codex/blob/rust-v0.174.0-alpha.17/codex-rs/app-server-protocol/schema/json/v2/ThreadStartParams.json), and [Windows sandbox selection](https://learn.chatgpt.com/docs/windows/windows-sandbox).
