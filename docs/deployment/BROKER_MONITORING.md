# Monitor the broker with OTLP/JSON

M2 was accepted on 2026-12-12 with its documented native-exporter limits. This deployment uses the gateway's generic JSON/Protobuf receiver and the broker working tree's opt-in self-observability. The runtime profile does not require installing an SDK. A separately authorized [official SDK validation](../integrations/OFFICIAL_SDK_VALIDATION.md) uses isolated test tooling; no npm release or production rollout is implied.

## Reception, response and reported result

| Evidence                                           | Meaning                                                                                         | Does not establish                                                |
| -------------------------------------------------- | ----------------------------------------------------------------------------------------------- | ----------------------------------------------------------------- |
| Provider transport span helper returns true        | The helper could send on its open transport                                                     | A broker or collector acknowledged the span                       |
| OTLP HTTP 200                                      | The receiver returned an ingestion acknowledgement; inspect partialSuccess for rejected records | The observed operation succeeded, or volatile records are durable |
| Broker request span with mcp.broker.reply.observed | A matching JSON-RPC response was observed                                                       | The native command or business effect succeeded                   |
| JSON-RPC error or tool isError                     | The respective protocol/tool layer reported an error                                            | Every underlying execution or business outcome                    |
| Validated provider result report                   | The authenticated provider reported a result for its authorization decision                     | Independent verification of the business effect                   |

A trace whose operation status is ERROR can be accepted by the receiver with HTTP 200. This is correct: the failed operation is the observation being stored. A successful tool invocation can run a failing command; the broker does not parse tool output to invent an exit code. Async task acceptance is likewise not task completion.

The request observation and any separately reported result retain their own identity and evidence. Use actual trace IDs, decision IDs and correlation IDs where available; do not join records solely by time. Missing reports remain unknown. The existing resultsRequired diagnostic detects overdue reports without inventing their outcome.

## Dedicated configuration

The examples use a dedicated broker on loopback port 65001 and the gateway on 65002. Verify availability and the effective broker address first. Ports 3000/3001 are unrelated to this session and must not be changed.

1. Provision an existing broker security configuration with a provider identity for broker-observability and scoped client access. The examples below do not replace that identity authority.
2. Merge only the telemetry block in [the broker fragment](../../configs/broker-self-observability.fragment.json) into that dedicated broker configuration. These self-monitoring options require the new broker build, not the unchanged installed 1.16 artifact.
3. Configure the gateway using [broker-observability.example.json](../../configs/broker-observability.example.json). The broker ingestion credential maps to source broker-session and tenant operations, independently of descriptive service/provider attributes.
4. Supply the ingestion bearer token to each export destination through the approved secret mechanism. OTEL_EXPORTER_OTLP_HEADERS is the explicit common header setting. Metrics also accepts OTEL_EXPORTER_OTLP_METRICS_HEADERS or telemetry.runtimeMetrics.headers. Trace-only telemetry.headers are not implicitly forwarded to the metrics destination.
5. Start the already-built gateway with node dist/cli.js --config configs/broker-observability.example.json, then the dedicated broker with its own configured security file. No command here installs missing tooling or publishes packages.

The gateway publishes /provider/broker-observability; readers connect to /broker-observability/mcp. Exclude that slot from broker request telemetry so monitoring reads cannot recursively create new observations. _broker and the default opentelemetry slot are always excluded. For another publication slot, include its name in brokerRequests.excludedSlots.

## Available broker observations

Provider spans keep their existing provider identity. Broker request spans use their own service.name and service.instance.id, record request outcomes once, and preserve the incoming trace context. Their parentage does not rewrite the provider's context. Long-lived listen/Event streams have separate active/start/finish counters and do not become finite request-latency spans.

Runtime metrics sample process RSS, heap, cumulative CPU time, uptime and event-loop delay. Broker snapshots add connected providers, clients, sessions, pending calls, request outcomes and telemetry queue/export/rejection counters. Names and counts are bounded; there is one metrics export in flight and no retry backlog. CPU start time refers to the host process; broker counters have their separate component epoch. Sampling is opt-in and stops with the broker.

broker_diagnose separates requestTelemetry, the trace-export telemetry counters and runtimeTelemetry exporter health. Queue admission, collector-acknowledged export, explicit collector rejection and a transport failure are different observations. Transport failure can leave remote admission unknown, so replay/exactly-once is not promised.

The provider audit result is a declared outcome, not a reconstruction from an ingestion ACK. Authorization/result audits also retain their existing structured stderr output. No tool arguments, response bodies, native status text, authentication tokens or employee identity fields are copied into request observations.

## Failure boundaries

The gateway runs separately and can continue receiving telemetry while MCP publication reconnects. Its /health only confirms receiver liveness. If the broker serving the query slot is down, that MCP route is down too. Independent operator reachability/freshness checks are required to recognize that state; this configuration does not silently introduce another broker.

The default store and Events journal are bounded memory and are lost when the gateway restarts. [M3 persistent mode](PERSISTENT_STORAGE.md) retains primary records, while the journal remains volatile. Its broker tracing exclusions must also include the persistence/cache slots to avoid recording the storage calls recursively. Restarting a broker while keeping the gateway process alive is not proof of durable storage. The checks in [broker validation](../integrations/BROKER_OTLP_VALIDATION.md) use isolated, controlled traffic and preserve the earlier native Claude/Codex evidence.
