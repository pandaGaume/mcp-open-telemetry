# Native Claude and Codex MCP Events validation

On 2026-12-10, both installed native clients exported real OTLP data into the permanent `TelemetryGateway` runtime. A second published MCP provider received `telemetry.observations.available` over MCP Events Beta, queried the source in its event callback and exposed the same original observation through its own tool.

The [machine-readable result](native-events-results.json), [Claude fixture](../../fixtures/claude/native-events.sanitized.json) and [Codex fixture](../../fixtures/codex/native-events.sanitized.json) record this execution. The [earlier routing proof](EVENT_ROUTING_VALIDATION.md) used synthetic OTLP and remains separate.

## Broker configuration and scope

The five `auth.methodCapabilities` entries from [broker.events.fragment.json](../../configs/broker.events.fragment.json) were merged into the dedicated, ignored session profile `.local/native-events/broker.config.json`. The validation harness loaded the profile's caller, provider and policy configuration into a real installed Broker 1.16.0 instance using its existing public `startTestBroker()` API. The report records the profile SHA-256 and every loaded notification mapping.

This is explicitly `isolated-config-replay`: the broker uses the existing local test token validator for MCP callers, separate from the native clients' normal account authentication. It is not a production deployment or a replay of a production identity authority. The two unrelated brokers already running on ports 3000 and 3001 were neither modified nor restarted. The temporary broker on port 65001 was stopped after validation. The ignored session profile, its backup and credentials are not published.

Before provider setup, authenticated `broker_info`, `broker_guide`, `broker_diagnose` and `providers_list` calls passed. Source and destination slots were `native-telemetry-events` and `native-events-consumer`. The source needed both the slot Events grant and `telemetry.read` for the authenticated tenant; the destination applied its own tool access policy.

## Actual results

Each client ran one harmless turn with no tools. Claude used its existing claude.ai login; Codex used its existing ChatGPT login. Neither authentication method changed, no model was selected by the harness, and no persistent native configuration was written.

| Native client | Installed version | Logs | Metric records | Spans | MCP occurrences | Active notifications |
| ------------- | ----------------- | ---: | -------------: | ----: | --------------: | -------------------: |
| Claude Code   | 2.1.278           |    8 |              7 |     2 |               5 |                    3 |
| Codex         | 0.174.0-alpha.17  |   18 |            183 | 1,135 |              14 |                    4 |

Both clients produced logs, metrics and traces. Each signal caused actual Events delivery. Occurrence counts differ from record counts because the publisher coalesces accepted store changes. The stream was active before each native producer started, and both subscriptions renewed their two-second validation leases. No query, protocol or stream errors were observed.

The destination selected an original model-activity observation returned by its event-triggered MCP query, then `native_events_last_observation` returned that same record witness through the destination slot. The main harness checked the witness against the real capture; it did not populate destination state directly.

| Client | Original observation            | Trigger received (UTC) | Source query started (UTC) | Query completed (UTC) |
| ------ | ------------------------------- | ---------------------- | -------------------------- | --------------------- |
| Claude | `claude_code.llm_request` span  | 22:47:25.433           | 22:47:25.437               | 22:47:25.440          |
| Codex  | `codex.turn.token_usage` metric | 22:47:34.262           | 22:47:34.273               | 22:47:34.282          |

These are recorded timestamps from one local run, not latency benchmarks. Each client had its own authenticated source credential and unique tenant, so the returned source and tenant were checked independently. The Events payload identifies tenant and signal; it does not carry a source identifier or infer an agent state.

After shutdown, active streams, authorization operations, pending notifications, pending bytes and active receiver requests were all zero. The in-memory journal was disposed. Older lifecycle and restart evidence was preserved unchanged.

## Evidence limits and privacy

This scenario proves native ingestion, the permanent event publisher, broker routing, event-driven source queries, destination readback and renewable streams. It does not retest native tool use, subagents or saved-session restart. Those have separate [lifecycle](LIFECYCLE_VALIDATION.md) and [restart](RESTART_VALIDATION.md) reports. Live revocation, tenant cursors and bounded slow-consumer behavior are covered by the [runtime protocol/security verification](../deployment/EVENTS.md), rather than inferred from these short native turns.

Fixtures retain at most 30 records per signal and the report retains the first 12 occurrences per client. Counts describe the complete received capture. The selected query trigger is retained separately under `destination.queryTrigger`, including when it falls outside the first 12 occurrences. Identifiers are pseudonymized, and raw native output, credentials and content payloads are not published. Retention and event replay remain volatile; no exactly-once or durable-delivery claim is made.

## Reproduction

Use the already installed dependencies and an existing build. Provision a dedicated local broker with the notification mapping and scoped provider/client permissions described in [Events deployment](../deployment/EVENTS.md). The public runner accepts an explicitly supplied broker and does not create its authority or modify broker configuration.

Supply these environment variables through the local secret mechanism used by the deployment:

| Variable                                        | Required value                                                                                                      |
| ----------------------------------------------- | ------------------------------------------------------------------------------------------------------------------- |
| `MCP_NATIVE_EVENTS_BROKER_ORIGIN`               | Dedicated loopback broker HTTP origin, for example `http://127.0.0.1:65001`                                         |
| `MCP_NATIVE_EVENTS_SOURCE_SLOT`                 | Source provider slot, optional default `opentelemetry-native-validation`                                            |
| `MCP_NATIVE_EVENTS_DESTINATION_SLOT`            | Distinct destination slot, optional default `native-events-observer`                                                |
| `MCP_NATIVE_EVENTS_SOURCE_PROVIDER_SECRET`      | Source provider identity credential                                                                                 |
| `MCP_NATIVE_EVENTS_DESTINATION_PROVIDER_SECRET` | Destination provider identity credential                                                                            |
| `MCP_NATIVE_EVENTS_OBSERVER_TOKEN`              | Caller token with source Events/query and destination tool permissions                                              |
| `MCP_NATIVE_EVENTS_AUDIT_TOKEN`                 | Separate caller token for broker introspection; optional only if the observer token already has those permissions   |
| `MCP_NATIVE_EVENTS_BROKER_MODE`                 | `configured-broker` for the supplied deployment or `isolated-config-replay` for an explicitly labelled local replay |

Then run:

```sh
node scripts/native-events-validation.mjs
```

A positional `claude` or `codex` selects one client. Each client result retains its own broker provenance, so a later partial rerun does not relabel an older capture. Native clients make real model requests using their existing account and default model. The runner writes the sanitized result and fixtures, closes its own clients/providers and receiver, and leaves the supplied broker running. An enclosing harness that starts an isolated broker must stop it afterward.
