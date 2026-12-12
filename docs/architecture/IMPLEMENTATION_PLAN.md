# Implementation plan and acceptance gates

Package: `@cyanmycelium/mcp-open-telemetry`. Plan updated 2026-12-12; native validation evidence remains dated 2026-12-10.

## M0: technical audit

The audit inspected broker/core/provider and History/Cache/Persistence/Vault/UNS implementation and tests, compared receiver approaches, recorded official protocol references and documented storage gaps. The user selected mcp-cache's repository format and local cyan-protobuf, with other package dependencies from npm.

Prior reading of `tobert/otlp-mcp` includes the pinned receiver, storage, typed filter and ring-buffer tests. Its ephemeral diagnostic storage informed this bounded prototype. No Go implementation or dependency was copied. See [Telemetry stores](TELEMETRY_STORES.md).

## M1: implemented path

The repository now contains:

1. Pinned official Protobuf schemas with checksums, offline generation and Cyan Protobuf binary codecs.
2. HTTP logs/metrics/traces endpoints, gzip, standard responses/Status errors, credentials, limits, cancellation and overload handling.
3. A deterministic batch pipeline with provenance protection and privacy before storage.
4. A technology-independent store contract and explicitly non-durable memory implementation with record/byte/retention/cardinality bounds.
5. Exact nanosecond query time, required tenant scope, typed filters, signed pagination, source/service discovery and out-of-order trace/span lookup.
6. A configurable MCP provider using existing transports, broker authorization, bounded reconnect and graceful shutdown.
7. CLI/library exports, development/authenticated configuration examples, a generated lockfile and protocol/security/broker integration tests.

Use `npm run check` for generation, formatting, typechecking, tests, build and repository checks. Individual commands remain available. The final run is reported separately; no test count in this plan substitutes for its result.

### Implemented MCP tools

- `otel_get_capabilities`
- `otel_list_sources`, `otel_list_services`, `otel_get_service`
- `otel_query_logs`, `otel_query_metrics`, `otel_query_traces`
- `otel_get_latest_logs`, `otel_get_latest_metrics`, `otel_get_latest_traces`
- `otel_get_trace`, `otel_get_span`
- `otel_get_health`, `otel_get_ingestion_statistics`, `otel_get_storage_status`, `otel_get_retention_policy`

`otel://capabilities` is the static root resource. Tenant templates for sources, services, latest logs/metrics, health, statistics, retention and trace lookup are development-only. Authenticated broker publication disables tenant resource subscriptions because the current Core path cannot enforce tenant authorization safely; tenant-guarded tools remain supported.

### Deliberately deferred

gRPC, durable storage adapters, metric aggregation/statistics, dataset exports, durable event replay and the remaining full discovery/lookup catalog are not implemented. The gateway now accepts the broker's existing JSON trace format through the shared ingestion pipeline. This prototype makes no production-throughput or recovery claim.

## M2: native agent validation

Run installed Claude Code first, then installed Codex, with independently launched sessions and their original authentication. Supply reversible configuration patches. Use no additional workstation binary, wrapper, direct inference API call or changed billing mode.

A harmless isolated development task reads a file, changes a test fixture, runs its test and finishes. Only sanitized telemetry actually received from native exporters becomes a live fixture. Synthetic fixtures verify protocol behavior separately.

Measure source export latency separately from receiver/store/MCP visibility when the timestamps permit. Mark unavailable events or measurements explicitly.

### Mandatory stop

Present the evidence matrix in [LIVE_VALIDATION.md](../integrations/LIVE_VALIDATION.md), using PASS, PARTIAL, FAIL, BLOCKED or NOT TESTED. Distinguish directly observed data, deterministic reconstruction, inference and unavailable events.

Human review completed on 2026-12-12: the user accepted M2 with the documented limits and authorized OTLP/JSON, then broker self-monitoring. Missing lifecycle events do not authorize implementing agent hooks in this receiver.

## After the first gate

M3 now implements the user-selected Persistence/SQLite and Cache storage path with separate restart evidence. Secret-service integration and production durability remain explicit follow-up boundaries. M4 validates conventional SDK telemetry, the broker's own telemetry and cross-service correlation. M5 addresses measured performance/recovery and optional Collector/gRPC deployments.

No durable backend, graphical frontend or new agent connector is introduced during M1/M2. Existing observability backends should be evaluated before implementing storage infrastructure again.

## Broker self-monitoring: resumption plan, 2026-12-12

This is the next deployment objective requested by the user. The working-tree implementation has been validated on an isolated deployment; details and remaining gates are in [broker validation](../integrations/BROKER_OTLP_VALIDATION.md); this is not a production installation. Source inspection was repeated on gateway HEAD `5c2ba526` and broker HEAD `e1075f83`, broker package version 1.16.0. No existing broker was contacted, reconfigured or restarted; ports 3000 and 3001 belong to unrelated sessions. No package was installed. New implementation checks are recorded in the broker validation report; the native-agent captures were preserved.

### Evidence review and implementation gate

| Existing evidence                                              | Claude Code                  | Codex                        | Scope                                                                                                                   |
| -------------------------------------------------------------- | ---------------------------- | ---------------------------- | ----------------------------------------------------------------------------------------------------------------------- |
| Native ingestion, read/edit/test and authenticated MCP queries | PASS                         | PASS                         | [Baseline](../integrations/LIVE_VALIDATION.md)                                                                          |
| One native subagent, interruption and continuation             | PASS for exercised behaviors | PASS for exercised behaviors | [Lifecycle](../integrations/LIFECYCLE_VALIDATION.md); complete OTLP lifecycle visibility remains PARTIAL                |
| Saved-session resume in a new native process                   | PASS                         | PASS                         | [Restart](../integrations/RESTART_VALIDATION.md); graceful process exit, not machine reboot or durable gateway recovery |
| Native observations through broker Events to another slot      | PASS                         | PASS                         | [Events](../integrations/NATIVE_EVENTS_VALIDATION.md); isolated configuration replay, volatile journal                  |

M2 was explicitly accepted by the user on 2026-12-12, with the recorded limits. OTLP/JSON and broker self-monitoring are authorized. Missing source events remain unknown; no agent hooks or replacement runtime are added. Reception acknowledgement, protocol response and execution result are separate evidence.

### Verified starting point

- The broker already exposes identity, uptime, slots, clients, sessions, pending calls and evidence-based problems through `_broker`. Reuse `broker_info`, `broker_diagnose`, `providers_list` and `provider_status` rather than rebuilding that registry.
- The broker's telemetry queue accepts completed spans emitted by providers. Its current OTLP/HTTP JSON exporter identifies those providers and slots. It does not automatically create spans for the broker's own work, export its process metrics, or convert its authorization audit stderr into OTLP Logs.
- The gateway now accepts both Protobuf and OTLP/JSON, using the same authenticated admission/privacy/store pipeline. Broker self-instrumentation remains a distinct opt-in capability from the provider exporter.
- The gateway already separates the receiver lifecycle from its MCP publication. Its `/health` confirms receiver liveness only. It does not establish broker availability, fresh data, successful authorization or durable storage.

### Deployment shape

```text
broker under observation + providers
                 |
          authenticated OTLP
                 v
separate mcp-open-telemetry process
                 |
       existing bounded store boundary
                 |
       authorized MCP query slot + Events

independent operator check -> broker reachability and gateway freshness
```

Use a dedicated local test profile first, with explicit ports and separate credentials for OTLP ingestion, provider publication and the observing MCP client. The previous port 65001 was temporary; check availability before reuse. No deployment address is selected from the unrelated brokers. A gateway process can survive broker shutdown, but MCP queries through that same broker cannot. An operator needs an independent failure signal; a second broker is not introduced by default. Separate processes on one host do not provide host-failure isolation.

### Lot 1: complete Gate A interoperability

Add standards-conforming OTLP/HTTP JSON decoding to the generic gateway protocol layer, preserving the existing binary path and shared admission, privacy, tenant authentication and store pipeline. Reuse Cyan primitives; do not introduce a broker-specific JSON dialect. Validate exact 64-bit values, hexadecimal IDs, numeric enums, special floating-point values, error and partial-success responses against the [official OTLP specification](https://opentelemetry.io/docs/specs/otlp/).

Acceptance: a real existing broker exporter sends provider spans from a controlled multi-slot call chain; an authorized tenant reads the same trace/span IDs, timestamps and provider identity through MCP. Include missing parents and late spans, measuring loss, freshness and visibility latency without filling gaps with invented evidence. Wrong credentials fail and a different tenant cannot read the data. Use the already installed packages for this test. A generic SDK emitter remains a distinct compatibility proof; inspect available tooling and request approval before any missing package installation. Passing the broker exporter test establishes that transport path, not broker self-instrumentation. Gate A controlled interoperability now passes with the [official SDK and real call-chain proof](../integrations/OFFICIAL_SDK_VALIDATION.md); production performance and durable recovery remain separate gates. Provider principal/slot attributes describe the exported evidence; authenticated source and tenant identity come only from the configured ingestion credential.

### Lot 2: observe the broker itself

Start with bounded readings of existing `_broker` diagnostics: provider connect/disconnect, clients, sessions, pending calls, telemetry queue occupancy and documented loss/export-error counters. Reuse topology resource updates for changes; counters need explicit bounded sampling because they intentionally do not emit resource updates. Keep provider presence, request activity and proof of application success distinct.

Then instrument the broker's actual request lifecycle: request admitted, routing, provider wait, response, refusal, cancellation, timeout and provider disconnect. Record the broker as its own service and instance, separately from provider spans. Preserve incoming trace identity and the existing propagation contract; define and test broker span parentage explicitly instead of fabricating a parent-child chain. A JSON-RPC success and a successful underlying tool command remain separate observations. Long-lived Events/listen streams must be accounted for separately from finite request latency.

Add the requested process health measurements with bounded cardinality: memory, CPU and event-loop delay. Reuse existing structured authorization/result audits for correlated logs with minimal fields, never request bodies, tokens or tool payloads. Compare the official SDK path with the existing host injection points before choosing instrumentation dependencies; no new SDK or collector installation is authorized by this plan alone. Retain the current provider exporter as its existing limited contract, not a generic logs/metrics SDK.

Acceptance: a provider that emits no telemetry still yields broker-attributed evidence for a successful MCP call, a refusal and a controlled timeout. Existing diagnostics and new observations agree on the exercised transitions. Verify bounded overhead, bounded queues and continued MCP operation during receiver failure. Exclude monitoring calls and telemetry export from recursive instrumentation according to an explicit policy.

### Lot 3: supervise failures end to end

On an isolated broker only, test provider disconnect, slow response, authorization revocation, exporter failure, queue saturation, broker restart and monitoring consumer reconnect. Check bounded buffers, visible drops, cleanup, tenant-scoped cursors and snapshot recovery. MCP Events remain availability hints that trigger authorized reads, not a durable journal or complete broker state. Verify the installed broker's effective Events method mapping rather than assuming a source-tree fix is deployed.

Acceptance: evidence distinguishes broker down, provider down, receiver down, stale observations and incomplete data. Monitoring failure does not block broker traffic. The operator can detect broker failure without successfully querying the failed broker. No claim of delivery without loss, exactly-once processing or restoration of volatile records is made.

### Lot 4: retain monitoring history before production use

Resume addendum Gate B: decide the durable backend behind `ITelemetryStore`, reusing suitable existing services or an established observability backend. No new database is selected here. Validate sub-millisecond identity/time preservation, indexed trace queries, tenant isolation, retention and receiver/store restart. Native agent saved-session recovery is not this test.

Graph projection, causal diagnosis and an SRE skill follow only after the observation and retention evidence supports them. They are not prerequisites for the first broker monitoring proof and are not implemented as part of this planning update.

### Next concrete deliverable

Lot 1 transport implementation and Lot 2 broker instrumentation are present in the working trees. See [broker validation](../integrations/BROKER_OTLP_VALIDATION.md) for exact versions, isolated proof provenance, actual results and remaining gates. Official SDK interoperability and the controlled multi-slot chain are validated in the [SDK report](../integrations/OFFICIAL_SDK_VALIDATION.md). Production failure/durability acceptance remains open. Reception, reply and reported result remain separate evidence. The existing native Claude/Codex captures are preserved; their checks are regression evidence, not justification for repeating paid native model runs on every telemetry change.

## M3 persistent storage, 2026-12-12

The user authorized persistent telemetry through existing services, with SQLite for personal/small-organization use. The gateway now consumes opt-in generic indexed collections in MCP Persistence and immutable reads in MCP Cache. No new database driver or package installation is needed in the gateway. [Deployment](../deployment/PERSISTENT_STORAGE.md) and [validation](../integrations/M3_PERSISTENT_STORAGE_VALIDATION.md) record the exact operational boundary.

MCP History is explicitly retained for future metric curves through its existing series API and SQLite backend. [Projection planning](METRIC_HISTORY_PROJECTION.md) preserves the raw OTLP source and its nanoseconds, and requires a tested mapping for millisecond history, cumulative/delta counters and histograms. No History projection or graph UI is implemented during this storage change.

## Installation and release boundaries

The user approved installation, and dependencies plus a lockfile now exist. Only Cyan Protobuf is local; other package dependencies were resolved from npm. Additional installations or updates still require approval under AGENTS.md.

The package remains private. No npm publication, public release, Git commit or remote push is implied by these repository files. Cyan Protobuf publication and its license status remain separate decisions.
