# Native agent validation, M2 gate

Updated 2026-12-10 after Claude Code sign-in and the user-requested Codex retry. **Both agents now pass the read/edit/test task.** Native OTLP reception and authenticated MCP queries are proven for both installed agents. Overall M2 remains **PARTIAL** because full lifecycle coverage has not been established. No M3 backend integration was started.

Evidence: [machine-readable results](live-results.json), [sanitized Claude telemetry](../../fixtures/claude/live.sanitized.json), [sanitized Codex telemetry](../../fixtures/codex/live.sanitized.json). These are native observations, separate from synthetic protocol tests. Saved fixtures contain at most 20 records per signal, with total observed counts and explicit sampling metadata.

The [previous unsigned-in Claude result](claude-before-login-2026-12-10.json) and [previous Codex provisioning failure](codex-before-mxc-2026-12-10.json) are retained separately. The Claude result and fixture hashes were verified unchanged during the Codex-only retry.

The matrix below describes the preserved single-turn baseline. The subsequent [lifecycle and subagent validation](LIFECYCLE_VALIDATION.md) exercises one native child, controlled error recovery, interruption and same-session continuation on both clients. Its remaining PARTIAL classification describes exporter visibility gaps, rather than an unattempted scenario.

## Method and environment

Claude Code 2.1.278 and the existing desktop-packaged Codex CLI 0.174.0-alpha.17 were independently launched. Codex kept its original ChatGPT authentication and default model. No additional Codex installation was introduced.

Claude Code initially had no CLI login. At the user's explicit request, the official `claude auth login --claudeai` flow was started and the user completed browser authentication. Native status then reported `loggedIn: true`, `authMethod: claude.ai`. The validation run retained that subscription authentication before and after the task. No API billing mode or API key was selected.

A real MCP Broker 1.16.0 from the existing testing kit authenticated the provider and observer. Separate random ingestion tokens mapped the native sources to configured tenants. Export used per-process environment variables or native CLI overrides, not edits to persistent telemetry settings. Update checks were disabled. Node.js was 22.20.0, Core 1.6.0 and Provider 0.6.0.

Both agents were asked to read an isolated addition function and its test, fix subtraction to addition, run the Node test and finish. The runner separately checked the source and test result. Exit code alone was not treated as task success.

For Claude, temporary allow rules covered only reading the two sample files, editing the implementation and running the exact Node test command. On Windows, the Codex runner selects the native MXC sandbox for that invocation with `-c windows.sandbox="mxc"`, retaining `--sandbox workspace-write` and managed restrictions. The user's persistent configuration and authentication were not changed. No broad permission mode, sandbox bypass, additional workstation binary, provider API key or agent-wrapper instrumentation was introduced. The gateway performs no inference; each native agent uses its existing subscription and normal model service.

## Required evidence matrix

| Capability                                | Claude Code, after sign-in                              | Codex, with MXC                                           |
| ----------------------------------------- | ------------------------------------------------------- | --------------------------------------------------------- |
| Native OTLP connection                    | PASS                                                    | PASS                                                      |
| Session identification                    | PASS: session.id                                        | PASS: conversation/session/thread identifiers             |
| Logs and events                           | PASS: 34 logs                                           | PASS: 42 logs                                             |
| Metrics                                   | PASS: 30 data points                                    | PASS: 359 data points                                     |
| Traces                                    | PASS: 20 spans                                          | PASS: 2,550 spans                                         |
| Tool activity                             | PASS: Read, Edit and successful Bash execution observed | PASS: tool decisions/results and execution spans observed |
| Token usage                               | PASS: token metric and usage fields received            | PASS: usage attributes and metric fields received         |
| Agent lifecycle coverage                  | PARTIAL: one successful single-turn task                | PARTIAL: one successful single-turn task                  |
| Export observation latency                | PASS: measured below                                    | PASS: measured below                                      |
| Additional workstation binary             | None installed                                          | None installed                                            |
| Authentication retained during validation | PASS: claude.ai before and after                        | PASS: ChatGPT before and after                            |
| Read, edit and test sample                | PASS: source changed, test passed                       | PASS: source changed, test passed                         |

## Direct observations

Claude completed the actual task in approximately 24 seconds with exit code 0. Its sample source changed from subtraction to `return a + b;`, and the Node test passed. Read, Edit and Bash spans were observed, including a successful native test execution. A denied PowerShell attempt did not lead to broader permissions; the allowed Bash command subsequently succeeded.

Received Claude events include `api_request`, `assistant_response`, `tool_decision`, `tool_result`, `user_prompt` and hook/startup events. Response event availability does not imply response text was collected.

Observed metrics include `claude_code.active_time.total`, `claude_code.code_edit_tool.decision`, `claude_code.cost.usage`, `claude_code.lines_of_code.count`, `claude_code.session.count` and `claude_code.token.usage`. Token fields covered input, output and cache usage.

Codex completed the actual task in approximately 20 seconds with exit code 0. Its sample source changed to `return a + b;`, and the independently executed Node test passed. The report records `sampleModified: true`, `sampleTestsPassed: true` and `selectedWindowsSandbox: mxc`. Conversation, model-request, tool-decision, tool-result, token-usage and execution observations were received through MCP, including `exec_command` and `apply_patch` spans.

The saved Codex fixture contains the first 20 records per signal. Its log sample covers startup and does not retain the individual task tool-result success values. Tool-activity coverage uses the complete in-memory MCP observations; task completion is independently supported by the changed source and test execution. Raw native output and complete batches were not persisted.

The earlier Codex run used the configured legacy elevated sandbox and failed during runtime provisioning:

```text
Failed to create unified exec process:
app runtime provisioning service is unavailable; refusing helper fallback.
```

A direct native sandbox probe failed with that selection and succeeded with explicit MXC under the managed workspace policy. The Codex-only retry then used MXC successfully. No helper fallback, service installation, global configuration change or alternate authentication was enabled. The [official Windows sandbox documentation](https://learn.chatgpt.com/docs/windows/windows-sandbox) describes this per-invocation selection.

All described events were received directly. No missing operation or agent state was reconstructed or inferred from silence. Subagent execution was not requested or validated.

## Latency

| Source                       | Nonnegative samples |   Minimum |        Median |        Maximum | Negative samples excluded |
| ---------------------------- | ------------------: | --------: | ------------: | -------------: | ------------------------: |
| Claude Code, successful task |                  84 |      2 ms |        320 ms |      21,504 ms |                         0 |
| Codex, successful MXC task   |               2,951 | 0.1121 ms | 1,030.3982 ms | 19,979.2849 ms |                         0 |

These measurements subtract the source event timestamp from receiver admission time. They include native exporter batching and local transport. Reception has millisecond resolution; source/receiver clocks or timestamp precision can differ. Negative values are reported separately, and submillisecond minima are not precision guarantees.

No separate source-export/network timestamps were available. Exporter delay, network delay and processing therefore cannot be separated here. These values differ from the [synthetic receiver benchmark](../performance/BENCHMARK.md). No guarantee of agent activity visibility within one second is claimed.

## Privacy and reproduction

Available source controls disabled prompt text, final response text, raw API bodies and tool-content collection. The server removes arbitrary log bodies and known content attributes. A further fixture allowlist and per-run pseudonyms remove identifying values; the secret salt is not saved. Raw native output and raw received batches were not persisted. No email, organization identifier, credential or account secret is included in the authentication evidence.

Examples: [Claude configuration](../../configs/claude/), [Codex configuration](../../configs/codex/). After an approved installation and build, explicitly rerun one agent with:

```sh
node scripts/live-validation.mjs claude
node scripts/live-validation.mjs codex
```

The selector is positional. Each command invokes the selected installed native agent and can call its normal model service. `CLAUDE_BIN` and `CODEX_BIN` can select existing executables. Temporary loopback services are stopped afterward; isolated task runs use an ignored directory. The checked-in sample stays intentionally buggy so validation requires a real agent edit. On Windows, the Codex run requires MXC support in the existing CLI and environment; it does not install or provision an alternate runtime.

The runner does not perform login. Future runs require an existing native authentication state. The user-authorized initial Claude sign-in was separate from the telemetry validation.

## First gate and remaining work

The first practical criterion is met: existing agents send native telemetry, their actual activity can be observed through a broker slot, and both complete the requested development task with actual file and test activity.

M2 stays partial until the remaining lifecycle coverage is validated. Work stops at this evidence review. Durable History/Cache/Persistence/Vault adapters, broker OTLP/JSON export, a conventional SDK live emitter, gRPC and production work remain later milestones.

## Other environments

| Environment        | Result for this integration                                         |
| ------------------ | ------------------------------------------------------------------- |
| ChatGPT Web        | No native OTLP export verified here; unsupported by this validation |
| ChatGPT Work local | Not established by a Codex CLI run                                  |
| ChatGPT Work cloud | No native OTLP export verified here; unsupported by this validation |
| Claude Web         | Not established by a Claude Code run                                |
| Claude Code cloud  | NOT TESTED, separate from the installed local CLI                   |

No browser credentials or unofficial APIs were used. Native Code telemetry does not establish observability of ordinary web conversations.

## Configuration sources

[Claude authentication](https://code.claude.com/docs/en/authentication), [Claude monitoring](https://code.claude.com/docs/en/monitoring-usage), [headless permissions](https://code.claude.com/docs/en/headless), [Codex advanced configuration](https://learn.chatgpt.com/docs/config-file/config-advanced), [Windows sandbox selection](https://learn.chatgpt.com/docs/windows/windows-sandbox), and the [installed-version Codex schema](https://github.com/openai/codex/blob/rust-v0.174.0-alpha.17/codex-rs/core/config.schema.json).

Configuration was checked against installed versions rather than copied blindly from the illustrative brief.
