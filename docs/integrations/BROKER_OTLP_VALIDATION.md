# Broker OTLP/JSON and self-monitoring validation

Date: 2026-12-12. M2 was accepted by the user with the documented native-exporter limits. These new checks use controlled fixtures, real broker exports and real authenticated MCP queries. The original broker checks do not install packages or invoke models. The subsequent [official SDK proof](OFFICIAL_SDK_VALIDATION.md) uses the user's explicit authorization for an isolated test installation. No proof publishes npm artifacts or modifies the unrelated brokers on ports 3000/3001. Prior native evidence remains in [LIVE_VALIDATION.md](LIVE_VALIDATION.md).

## Reception is separate from execution

| Observation                                     | Evidence                                                            | Meaning                                                                                                  |
| ----------------------------------------------- | ------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------- |
| Span admitted to the local exporter queue       | accepted counter                                                    | Queued locally; remote receipt is still unknown                                                          |
| OTLP HTTP 200 with a valid JSON Export response | exported and rejectedByExporter counters                            | Collector admission, including partial rejection; no business success or durability claim                |
| MCP reply                                       | mcp.broker.reply.observed, JSON-RPC error and explicit tool isError | The broker observed a protocol/tool reply                                                                |
| Validated provider result                       | mcp.broker.audit.result with report.evidence=provider-reported      | The authenticated decision owner declared an outcome; no independent verification of its business effect |

The audit-result proof first observes a tool reply with isError=false and its OTLP admission ACK while no execution-result record exists. It then accepts a separate provider report declaring failure. Both records retain their own identity, share the actual trace/service when known, and remain readable through MCP. A wrong provider and a duplicate report do not create or rewrite an execution-result observation. Missing or overdue reports remain unknown; the existing resultsRequired diagnostic remains available.

Request spans honor the incoming sampled flag. Validated provider reports are exported independently through the same bounded queue. No subject IDs, arguments, reply bodies, nativeStatus, errorCode or credentials are copied into result telemetry. The proof checks an exact five-attribute allowlist.

## Results

| Check                                                              | Result                      | Scope                                                                                                                                                                |
| ------------------------------------------------------------------ | --------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Gateway complete check                                             | PASS, 279 tests in 16 files | Pinned schema generation, formatting, source/test types, tests, build and repository checks                                                                          |
| JSON decoder                                                       | PASS, 60 tests              | Logs/metrics/traces, exact integer tokens, IDs, numeric enums, special floats, nulls, bounded invalid inputs; independent Google Protobuf oracle                     |
| Existing npm broker exporter                                       | PASS, 3 integration tests   | Installed broker 1.16.0, authenticated multi-slot provider exports, late/missing parent, exact IDs/time, tenant denial, rejected credential and partial ACK          |
| Working-tree broker verification                                   | PASS, 488 tests, 1 skipped  | Complete broker suite, lint, types and build; malformed or missing JSON ACK cannot count as receiver acceptance                                                      |
| Broker documentation                                               | PASS                        | Version consistency, generated guide currency and local published links                                                                                              |
| Self-monitoring lifecycle                                          | PASS, 16 checks             | 6 broker spans, 154 metric points, fresh samples in each phase, matching trace/metric service identity                                                               |
| Real broker CLI profile                                            | PASS                        | 2 spans, 271 metric points, 39 metric names, independent trace/metric credentials, tenant guard and surviving receiver                                               |
| Provider-reported result through OTLP and MCP                      | PASS, 11 checks             | Separate successful MCP reply and declared failure, wrong-provider/duplicate rejection, privacy allowlist                                                            |
| Generic OpenTelemetry SDK emitter                                  | PASS                        | [Official SDK proof](OFFICIAL_SDK_VALIDATION.md): traces/logs/metrics, real A-to-B chain, exact time/IDs, controlled loss/visibility, tenant/privacy and partial ACK |
| Production throughput, machine failure and durable gateway restart | NOT TESTED                  | No such guarantee follows from these bounded loopback tests                                                                                                          |

Gate A interoperability is PASS for the controlled proof documented in [official SDK validation](OFFICIAL_SDK_VALIDATION.md). Production scale, durable recovery and compatibility with every SDK are outside this result. The original Google Protobuf oracle remains a separate protocol check. The new self-monitoring features require the working-tree broker build; its unchanged package version 1.16.0 is not release evidence, so reports include built-artifact and runner SHA-256 values.

An existing execution-limits persistence test failed intermittently on Windows during broader runs, including an EPERM rename error. It then passed alone and in the final complete suite. No execution-limits implementation was changed; the successful final run does not resolve that separate intermittence.

## Failure and restart evidence

During a controlled receiver outage, the tool still answers. The broker reports one locally discarded trace and an export error. The lost observation is not replayed or presented as received. Fresh metric samples are required after recovery, rather than rereading the pre-outage sample. The self-monitoring harness starts the broker before its receiver, which also explains its initial runtime export error.

During broker stop/restart, the gateway process and its memory store stay alive. The same original record is read through the restarted broker. This proves that the gateway can outlive that broker, not durable gateway recovery. Its bounded store and Events journal still disappear when the gateway itself restarts.

The separate CLI process proves process CPU, memory, uptime, event-loop and broker counters through the real configuration loader. Distinct ingestion tokens for traces and metrics resolve to different authenticated sources without cross-forwarding. Windows SIGTERM closes the owned process/listener; this is recorded as termination, not a graceful-signal claim. The receiver survives broker termination, while MCP queries through that broker become unavailable. Operator reachability/freshness monitoring remains a separate deployment requirement.

## Reproduce with existing builds

Run from the gateway checkout with its current dependencies and both repositories already built. The sibling broker path can be overridden with MCP_OTEL_BROKER_ROOT; MCP_OTEL_GATEWAY_ROOT overrides the gateway path. The validators choose ephemeral loopback ports and terminate only their own fixtures.

```powershell
$env:MCP_OTEL_VALIDATION_DIR = Join-Path $env:TEMP "mcp-otel-validation"
node scripts/validate-broker-self-monitoring.mjs
node scripts/validate-broker-cli-monitoring.mjs
node scripts/validate-broker-audit-result.mjs
```

Reports contain pseudonymized IDs, counts, checks and hashes. Ephemeral CLI security profiles are removed after the run. Runtime measurements in the embedded lifecycle validator include its gateway and harness in the same Node process; the separate CLI proof measures the broker process itself. These are brief controlled tests, not an overhead benchmark.

- [Self-monitoring report](BROKER_SELF_MONITORING_RESULTS.json) and [runner](../../scripts/validate-broker-self-monitoring.mjs).
- [CLI report](BROKER_CLI_MONITORING_RESULTS.json) and [runner](../../scripts/validate-broker-cli-monitoring.mjs).
- [Reported-result report](BROKER_AUDIT_RESULT_RESULTS.json) and [runner](../../scripts/validate-broker-audit-result.mjs).
- [Dedicated deployment and failure boundaries](../deployment/BROKER_MONITORING.md).
