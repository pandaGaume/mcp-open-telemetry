# Telemetry stores

The receiver and MCP provider use `ITelemetryStore`; they do not choose a database. M1 supplies only `MemoryTelemetryStore`, a bounded development adapter for protocol and native-agent connectivity validation. Existing external observability stores remain candidates behind the same boundary. M3 adds [PersistenceTelemetryStore](../deployment/PERSISTENT_STORAGE.md), consuming optional indexed collections in the existing SQLite Persistence service. The memory prototype remains available and retains its own limits.

## Contract and current implementation

The public contract is in `src/contract/telemetry.store.ts`, with official-shaped payloads defined by the protocol module and thin trusted metadata in `ITelemetryEnvelope`. An append receives one batch. Metrics count data points rather than metric names. Queries require an authenticated tenant scope and explicit `[from,to)` bounds. Time inputs accept RFC3339 with up to nine fractional digits or decimal epoch nanoseconds. Payload uint64 values remain strings. Each record's `timeOrigin` identifies source, observed or reception time used for querying; missing original timestamp fields are never filled into the official payload.

| Operation                     | M1 memory behavior                                                                                                                                                                                                                       |
| ----------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `append(envelope)`            | Returns accepted/rejected record counts after a bounded append. Full capacity rejection is marked retryable; partial acceptance is not.                                                                                                  |
| `query(signal, query)`        | Typed source/service/scope/attribute/severity/event/trace/span/metric filters, ascending or descending time order, bounded results and a signed cursor tied to the exact tenant/query/store.                                             |
| `listServices`, `listSources` | Bounded discovery from retained observations. Service ids include tenant, authenticated source, namespace, service name and instance. Last-seen freshness does not assert service shutdown.                                              |
| `getTrace`, `getSpan`         | Tenant-scoped lookup, out-of-order arrival support, explicit missing parents and result truncation. No fabricated spans or claim that all spans arrived.                                                                                 |
| `status(tenantId?)`           | Cached status including durability, retention, limits, acknowledgement meaning and supported query capabilities. Tenant counters describe currently retained active tenant state; the internal global counters cover the store lifetime. |
| `onChange`                    | Local availability notification after accepted writes. MCP handles notification coalescing; this is not durable replay.                                                                                                                  |
| `close`                       | Releases process memory.                                                                                                                                                                                                                 |

The memory adapter defaults to 10,000 records, 16 MiB of JSON-encoded record payload and metadata, one hour since admission, 1,000 services, 1,000 tenant/source pairs and 100 query results. These byte limits bound stored content, not every JavaScript allocation or runtime overhead. Deployment request/decompression/concurrency limits separately bound ingestion work.

The store refuses new records when capacity is exhausted. It does not silently overwrite earlier accepted records. Retention expiry is counted. Pagination fixes an admission snapshot, so later out-of-order arrivals do not appear halfway through an existing pagination run; expiry can still remove older records. Memory cursors do not survive restart. Duplicate deliveries remain separate records because no universal reliable OTLP record identifier establishes exactly-once ingestion.

A successful M1 append means accepted into bounded process memory. It does not promise disk persistence, restart recovery, durable queueing or an external backend commit. The provider reports `durability: "memory"` and unsupported aggregates explicitly.

## Reuse of existing Cyan Mycelium services

| Service         | Appropriate role                                              | Verified limitation                                                                                                                                                                                          |
| --------------- | ------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| MCP History     | Historical series through batch operations                    | Native time axis and deduplication normalize to milliseconds. No trace-id or arbitrary payload-attribute index is exposed. Keeping nanoseconds inside JSON does not repair that index or prevent collisions. |
| MCP Cache       | Latest projections, TTL-backed presence and transient state   | JSON values and subtree scan; no historical time-range or trace-query contract. Redis stays behind the existing cache adapter.                                                                               |
| MCP Persistence | Durable configuration, dataset metadata and binary artifacts  | Existing documents/artifacts remain unchanged; M3's opt-in generic indexed collections add atomic batches, typed pages and grouped discovery on SQLite.                                                      |
| MCP Vault       | Server-side ingestion credentials and sensitive configuration | Secrets are not telemetry storage. Native emitters receive credentials through their officially supported configuration.                                                                                     |

Detailed source evidence and inspected versions are in [EXISTING_CAPABILITIES.md](../research/EXISTING_CAPABILITIES.md). M3 now implements the Persistence/Cache roles through MCP, without a new gateway database driver. [MCP History](METRIC_HISTORY_PROJECTION.md) remains the planned curve projection service, using its existing API and SQLite backend subject to an explicit timestamp/metric mapping.

## Existing observability backends

A specialized observability backend can avoid building storage indexing, compression and metric processing again. Its use must be evaluated against the actual required contracts before an adapter is selected. An official OpenTelemetry Collector is an ingestion/processing/forwarding component, not a durable query store by itself.

Before enabling an adapter, verify batch insertion and acknowledgement durability; exact timestamp and integer round trips; tenant-scoped service/resource and trace queries; bounded cursor pagination; retention/deletion; duplicate semantics; out-of-order data; supported metric types, temporalities and units; and dependency failure/restart behavior. Unsupported operations must be advertised or refused. Do not silently run an unbounded full scan to emulate a missing index. The adapter may use the backend's maintained client/API, while the receiver and MCP surface keep the generic contract.

The memory implementation performs a bounded in-process scan for M1 tests. It is not a custom production database, index engine or replacement for an existing observability platform. M2 was accepted and the user selected MCP Persistence/SQLite for the initial M3 personal/small-organization deployment. External observability backends remain future adapters, not a prerequisite for this bounded durable path.

## Prior reading: otlp-mcp

The existing Go project [tobert/otlp-mcp](https://github.com/tobert/otlp-mcp/tree/0498ed0c6abb1f1cb54cf698c921082b5c826c9f) was inspected before finalizing this prototype. Its service separation and official OTLP payload retention support the same small receiver-to-query boundary. Its storage is already a useful reference for an ephemeral diagnostic MCP service.

The inspected [filter implementation](https://github.com/tobert/otlp-mcp/blob/0498ed0c6abb1f1cb54cf698c921082b5c826c9f/internal/storage/filters.go) combines explicit filters with AND semantics. The [filter helper tests](https://github.com/tobert/otlp-mcp/blob/0498ed0c6abb1f1cb54cf698c921082b5c826c9f/internal/storage/filters_test.go) cover status, duration and attribute matches. Its [ring-buffer tests](https://github.com/tobert/otlp-mcp/blob/0498ed0c6abb1f1cb54cf698c921082b5c826c9f/internal/storage/ringbuffer_test.go) explicitly cover overwrite on wrap, concurrent readers/writers, monotonic positions and ranges spanning evicted data.

Those patterns informed the validation cases here. No Go code or dependency was copied. This service retains the project's requested TypeScript/Cyan Mycelium transports and authorization. Its memory adapter adds the requirements specific to this brief: required tenant scope, lossless string nanoseconds, explicit result ceilings, query-bound cursors, byte/cardinality admission limits and rejection accounting rather than ring overwrite. It does not import the other project's UI, activity model or storage implementation. Tests use synthetic protocol fixtures and are separate from the required live Claude Code/Codex validation.
