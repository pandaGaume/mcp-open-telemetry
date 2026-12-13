# MCP OpenTelemetry architecture

M1 through M3 storage boundaries, updated 2026-12-12. Native agent coverage is established only by the separate [live validation report](../integrations/LIVE_VALIDATION.md).

## Boundaries

One strict TypeScript ESM package, `@cyanmycelium/mcp-open-telemetry`, follows the contract/store/behavior structure of mcp-cache.

```text
Native OTLP source
  -> loopback HTTP receiver
  -> binary or JSON official-schema decoding and admission
  -> deterministic processors and final privacy stage
  -> one ITelemetryStore batch append
  -> MemoryTelemetryStore or MCP Persistence indexed collections / SQLite, PostgreSQL or MySQL
  -> optional immutable record Cache reads
  -> tenant-scoped discovery and queries
  -> MCP Behavior and request-aware guard
  -> DirectTransport /provider/<slot>
  -> existing broker
  -> MCP consumers
```

The receiver and broker publication have independent lifetimes. Standalone development needs no broker. Optional publication uses the configurable `opentelemetry` slot; consumers reach `/opentelemetry/mcp`. The deprecated `_all` aggregate is excluded.

## Protocol and data ownership

The receiver accepts binary Protobuf or OTLP/JSON over HTTP at `/v1/logs`, `/v1/metrics` and `/v1/traces`, with identity or gzip content encoding. gRPC is not implemented. Pinned official opentelemetry-proto v1.12.0 files, source hashes and generated descriptors define the payload model. Cyan Protobuf supplies the wire runtime; it does not replace the official definitions.

The ingestion envelope carries ingestion id, reception time, authenticated source id, configured tenant id, signal, transport and official payload. Resource/scope attributes, schema URLs and signal-specific structures remain attached to each stored record. Metrics retain their official type with a single data point per query record. Nanosecond timestamps and 64-bit integers use lossless decimal strings at JSON boundaries; special floating-point values use standard Protobuf JSON strings.

Query-time metadata identifies its basis with `timeOrigin`: source, observed or reception. Missing source timestamps are never inserted into the official payload. Resource attributes describe a service and cannot select another tenant. Service identifiers include tenant/source context, namespace, name and instance.

## Admission and processing

HTTP limits bound compressed bytes, decompressed bytes, concurrent requests, request duration, records per batch and per-source request rate. Unsupported media types/encoding and malformed payloads produce standard google.rpc.Status errors in the matching request encoding. OTLP export responses report rejected record counts; metric counts refer to data points.

The deterministic pipeline processes batches, checks record accounting and protects trusted source provenance. The final privacy stage removes arbitrary log bodies and known sensitive content attributes unless explicitly enabled. Attribute allow/deny lists, count, string length and nesting limits are configurable. Resource/scope violations reject the affected context; record violations reject the affected record or metric. Unknown sensitive text under an arbitrary field name requires source minimization and an operator allowlist.

The service makes no inference requests and contains no provider-specific execution logic.

## Store and acknowledgement

`ITelemetryStore` separates physical storage from ingestion and MCP queries. M1 uses bounded memory; M3 adds a standard MCP adapter to Persistence's existing SQLite service with an optional Cache client. Defaults are 10,000 records, 16 MiB encoded record content, one hour since admission, 1,000 services, 1,000 tenant/source pairs and 100 query results. Runtime overhead and admitted request buffers are separate from the stored-content byte count.

Queries require a tenant and explicit bounded time range. They support typed filters, exact nanosecond ordering, newest-first results and authenticated opaque cursors tied to tenant, signal, query and memory instance. A cursor fixes the admission snapshot; later arrivals are excluded, while retention can expire earlier records. Duplicate deliveries remain separate because exactly-once OTLP delivery is not established.

Latest tools supply a default bounded window and return its effective `from` and `to`. Pagination must reuse these returned bounds with the cursor and original filters/limit. A cursor without explicit bounds is refused with guidance rather than silently moving to a new time window. Trusted source/tenant identifiers exclude wildcard characters so broker policy paths remain concrete; descriptive resource attributes keep their original values.

In memory mode, successful acknowledgement means the append completed into bounded process memory. It is not proof of execution or business success for the operation described by a trace or log. Memory records are lost on restart. Persistent mode waits for the primary SQLite commit and retains IDs, timestamps and indexes across gateway/cache/provider restart. Full temporary capacity rejection is retryable; partial acceptance reports permanent rejected counts without asking the exporter to replay accepted records. A record that cannot fit even an empty store is permanently rejected. No volatile queue is described as durable.

A timeout or disconnected client after ingestion starts can leave the write outcome unknown. A noncooperative processor/store can still commit after the HTTP failure. Receiver statistics record decoded records with an unknown outcome in `indeterminate`, separately from confirmed rejections; these counts describe the response-time observation even if the late write subsequently completes. Store status is a separate observation of accepted data. Retrying an uncertain export can create duplicates.

Persistence now owns durable indexed collections; Cache accelerates immutable reads after a primary metadata/expiry check. [M3 deployment](../deployment/PERSISTENT_STORAGE.md) records the exact capability, quota, retention and credential boundary. [MCP History](METRIC_HISTORY_PROJECTION.md) is the selected future metric-curve projection service; its millisecond axis is not substituted for the exact primary OTLP record.

## MCP authorization and subscriptions

M1 exposes actual capabilities, source/service discovery, bounded signal queries, latest observations, trace/span lookup and operational inspection. Unsupported metric statistics, dataset export and durable replay are advertised as unavailable.

In authenticated publication, each data tool requires a pending broker caller reference and a `telemetry.read` allow on `/tenants/<encodedTenantId>`. Global operational tools separately require `telemetry.operations.read` on `/tenants`. The provider declaration describes the domain; broker policy grants access. Missing references, unavailable decisions and constrained decisions fail closed.

The sole shared root resource, `otel://capabilities`, is static public metadata. Tenant resource templates and coalesced availability updates are enabled only in explicit loopback development mode. Authenticated broker publication disables them because the current Core subscription path cannot enforce per-tenant access for the shared provider subscription. Existing resource reference counts do not establish tenant authorization. Guarded tools remain available.

## Permanent MCP Events Beta

Broker publication now registers io.modelcontextprotocol/events by default. Service-owned tenant journals reuse Core event logs with encrypted tenant/process/epoch cursors; reconnect-scoped extensions enforce tenant guards, per-delivery and periodic authorization, finite queues and renewable output/lease budgets. Notifications report accepted observation availability, with agent state unknown rather than inferred. Journal memory is volatile. See [Events deployment and tested boundaries](../deployment/EVENTS.md), including the Broker 1.16 notification-capability mapping required for slot-only revocation.

## Provider lifecycle

DirectTransport is paired with `/provider/<slot>`. The gateway owns bounded exponential reconnect delays, disconnect handling, declaration and shutdown. An open socket is reported separately from an accepted declaration and a serving MCP session. The receiver keeps its bounded memory behavior while the broker is unavailable.

Development is explicit and requires numeric loopback receiver and broker addresses. Normal mode requires configured ingestion credentials and a separate provider credential for broker publication. It never silently falls back to development access.

## Traces, metrics and operations

Spans can arrive out of order. Trace lookup reports observed spans, missing parent ids, truncation and partial or unknown completeness. It never invents a parent or declares a complete trace merely because no missing parent was found. Log trace/span ids and metric exemplar pairs remain available for deterministic correlation.

Gauges, sums, histograms, exponential histograms, summaries, temporality and monotonicity remain distinct. Rates, percentiles and other unimplemented aggregates are refused rather than approximated incorrectly.

Receiver counters cover requests, bytes, accepted/rejected records, failures, overload, active requests and processing time. Store status reports the selected backend's bounds, retention and acknowledgement semantics, including stale metadata snapshots and backend file-sync policy. Counters do not export recursively into the same ingestion path.

## Deployment and next gate

The receiver binds only loopback. A remote deployment needs an authenticated TLS reverse proxy, preserving source credential boundaries; built-in TLS and mTLS termination are not implemented. Broker WebSocket publication requires WSS when the broker is remote.

No graphical office, new web backend, workstation daemon, agent runtime or registry is implemented. Diagnostic consumers use MCP. M2 human review was accepted on 2026-12-12 with the recorded native-exporter limits. OTLP/JSON and broker self-monitoring are authorized; M3 durable storage is separately authorized and tested through its own restart proof; production scale, power-loss guarantees and durable Events replay remain outside that result.
