# Changelog

## Unreleased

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
- Keep the package private; durable storage adapters, JSON/gRPC ingestion, metric aggregation and dataset export remain deferred.
