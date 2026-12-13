# Changelog

## Unreleased

- Classify internal Cache deadlines as timeouts even when the wall clock lags the timer, while retaining concurrency reservations until the underlying I/O settles.

- Select a canonical Persistence databaseId for all collection RPCs, isolate cache keys by target, and accept server-configured SQL durability after transaction commit. Preserve legacy SQLite 0.4 capability discovery.

- Add opt-in persistent storage through MCP Persistence indexed SQLite collections and bounded immutable-record reads through existing MCP Cache. Initialize durable services before opening ingestion; keep primary commit, cache and Events acknowledgements distinct.
- Preserve MCP History as the future metric-curve projection service, with exact OTLP records retained separately.

- Validate the official JavaScript SDK for all three OTLP/JSON signals through authenticated MCP reads, with a real two-slot call chain, exact time/IDs, privacy and partial admission. Keep pinned SDK tooling isolated from runtime dependencies.

- Accept OTLP/HTTP JSON logs, metrics and traces alongside Protobuf, with exact integer decoding, official schema fields, bounded parsing and matching JSON ingestion acknowledgements.
- Add real broker exporter interoperability tests and an isolated broker self-monitoring profile. Keep telemetry admission, MCP reply and provider-reported execution result as separate evidence.

- Publish permanent MCP Events Beta observation availability with tenant-local bounded Core journals and encrypted tenant/process cursors.
- Reauthorize active and idle event streams, enforce finite output/queue/lease budgets and support gap-aware cursor resumption.
- Add live broker policy-revocation and paused HTTP consumer coverage; ship the notification-capability mapping required by Broker 1.16.0.

- Implement binary OTLP/HTTP logs, metrics and traces with gzip, standard export responses, Protobuf Status errors and bounded admission.
- Generate bindings from pinned official schemas using the local Cyan Protobuf wire runtime.
- Add a deterministic privacy pipeline and a bounded, explicitly non-durable memory store with tenant isolation and exact nanosecond query time.
- Expose service/source discovery, paginated signal queries, trace/span lookup and operational tools through MCP Broker.
- Add credential configuration, broker authorization, development-only tenant resources, reconnect and shutdown handling.
- Add protocol interoperability, storage, security and broker integration tests with build/typecheck/format/generation checks.
- Follow mcp-cache presentation and document existing service gaps, prior otlp-mcp reading and the mandatory native-agent validation gate.
- Keep the package private; gRPC ingestion, metric aggregation and dataset export remain deferred.
