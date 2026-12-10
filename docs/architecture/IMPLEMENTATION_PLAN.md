# Implementation plan and acceptance gates

Package: `@cyanmycelium/mcp-open-telemetry`. Updated 2026-12-10.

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

OTLP/JSON, gRPC, durable storage adapters, metric aggregation/statistics, dataset exports, durable event replay and the remaining full discovery/lookup catalog are not implemented. The broker's existing JSON trace exporter therefore needs a later compatible integration path. This prototype makes no production-throughput or recovery claim.

## M2: native agent validation

Run installed Claude Code first, then installed Codex, with independently launched sessions and their original authentication. Supply reversible configuration patches. Use no additional workstation binary, wrapper, direct inference API call or changed billing mode.

A harmless isolated development task reads a file, changes a test fixture, runs its test and finishes. Only sanitized telemetry actually received from native exporters becomes a live fixture. Synthetic fixtures verify protocol behavior separately.

Measure source export latency separately from receiver/store/MCP visibility when the timestamps permit. Mark unavailable events or measurements explicitly.

### Mandatory stop

Present the evidence matrix in [LIVE_VALIDATION.md](../integrations/LIVE_VALIDATION.md), using PASS, PARTIAL, FAIL, BLOCKED or NOT TESTED. Distinguish directly observed data, deterministic reconstruction, inference and unavailable events.

Stop after M2 for human review. Missing lifecycle events do not authorize implementing agent hooks in this receiver.

## After the first gate

M3 integrates verified storage/secret services and resolves durable-storage gaps. M4 validates conventional SDK telemetry, the broker's own telemetry and cross-service correlation. M5 addresses measured performance/recovery and optional Collector/gRPC deployments.

No durable backend, graphical frontend or new agent connector is introduced during M1/M2. Existing observability backends should be evaluated before implementing storage infrastructure again.

## Installation and release boundaries

The user approved installation, and dependencies plus a lockfile now exist. Only Cyan Protobuf is local; other package dependencies were resolved from npm. Additional installations or updates still require approval under AGENTS.md.

The package remains private. No npm publication, public release, Git commit or remote push is implied by these repository files. Cyan Protobuf publication and its license status remain separate decisions.
