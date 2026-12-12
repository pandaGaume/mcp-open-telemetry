# Architectural gaps and validation boundaries

Audit date: 2026-12-10. Milestone: M0. Project/package: `@cyanmycelium/mcp-open-telemetry`. The evidence and inspected repository versions are recorded in [EXISTING_CAPABILITIES.md](EXISTING_CAPABILITIES.md). The items below distinguish existing contracts from required work. None of the live connectivity, durability or performance goals has been validated by this audit.

## Required work before the M2 validation gate

| Area                   | Existing capability                                                           | Gap and required evidence                                                                                                                                                                                                  |
| ---------------------- | ----------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| OTLP binary data model | cyan-protobuf wire reader/writer with bigint support                          | Bind version-pinned official OpenTelemetry Protobuf definitions, including all three collector services and response messages. Prove correctness with independent standard fixtures, not a private JSON schema.            |
| Package availability   | Local @cyanmycelium/protobuf 0.1.0 source exists                              | The inspected package is private. The user selected a local dependency for it, with other dependencies from npm. Verify the pinned local build and record actual installation results; do not claim registry availability. |
| OTLP/HTTP receiver     | Node HTTP and zlib primitives; existing broker exporter is a separate concern | Implement `/v1/logs`, `/v1/metrics`, `/v1/traces`, binary media type, gzip, byte and decompression bounds, cancellation, timeout, concurrency and standard response semantics.                                             |
| Admission control      | Broker telemetry has a bounded queue pattern                                  | Define independent receiver limits and record-count accounting, backpressure, temporary overload and permanent/partial rejection. An unprotected volatile queue is not durable storage.                                    |
| Source identity        | Broker authenticates MCP callers/providers                                    | Authenticate OTLP separately. Bind credentials to trusted source/tenant metadata. Resource attributes must not select another tenant.                                                                                      |
| Processing             | No complete generic receiver pipeline found in audited sources                | Define deterministic bounded processors, provenance and redaction before storage. Do not add provider-specific execution logic to the receiver.                                                                            |
| Initial query store    | Existing store-interface and conformance conventions                          | Implement a separately bounded memory store preserving official payload semantics, integer precision and resource/scope context. Advertise `memory` durability.                                                            |
| MCP surface            | mcp-core behaviors, tools, resources and clients                              | Add bounded discovery/query tools and resources. Verify limits, pagination and authorization. A published slot is not evidence that a native exporter works.                                                               |
| Provider lifecycle     | DirectTransport and multiplex transport already exist                         | DirectTransport does not reconnect itself. Prove reconnect, refusal handling, shutdown and declaration lifecycle using supported transports.                                                                               |
| Native Claude Code     | Existing installation is the intended source                                  | Verify the installed version and official native exporter configuration. Observe actual logs/metrics/traces and source privacy settings. Do not fabricate fixtures or invoke inference APIs as a substitute.               |
| Native Codex           | Existing installation and ChatGPT authentication must remain in use           | Verify version-specific TOML and separate signal endpoints. Keep authentication/billing unchanged. Prompt logging disabled alone does not establish complete redaction.                                                    |
| Empirical report       | No live sessions executed for this audit                                      | Record PASS/PARTIAL/FAIL/BLOCKED/NOT TESTED per requested capability, observations and measured export latency. Stop after M2 and present the matrix to the operator.                                                      |

## Historical precision and deduplication

The current history.v1 axis uses JavaScript epoch milliseconds. The normalization code calls `Date.parse`, and results use `Date.toISOString`. The store deduplicates normalized `(id,time,receivedTimestamp)` tuples.

That contract does not preserve independent OTLP records differing only below millisecond precision when they share the mapped id and reception millisecond. Keeping the original nanoseconds inside the JSON value preserves the payload but leaves native selection/order and deduplication unsuitable for an exact OTLP time index.

An eventual adapter must choose and validate an explicit approach, such as a compatible history contract extension or a separately approved backend interface. It must not invent unique timestamps, silently round the authoritative OTLP values, claim nanosecond history indexing, or replace the existing storage architecture with a new database. This gap belongs to the M3 infrastructure work, not a hidden prerequisite for the bounded M1 memory receiver.

Evidence: [history normalization](https://github.com/pandaGaume/mcp-history/blob/e20d579c69acb687a071bac3bd6ce4cc8adb87ef/packages/mcp-history/src/contract/validation.ts), [append deduplication](https://github.com/pandaGaume/mcp-history/blob/e20d579c69acb687a071bac3bd6ce4cc8adb87ef/packages/mcp-history/src/memory/memory.history.store.ts).

## Storage query and indexing gaps

| Requirement                      | Current audited contract                                                                     | Consequence                                                                                                                                  |
| -------------------------------- | -------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------- |
| Batch telemetry insertion        | history append and cache set are batch operations                                            | Reuse batches and advertised limits. Do not make one MCP storage call per record.                                                            |
| Nanosecond range/order           | history normalizes the index to milliseconds                                                 | Needs explicit extension/adapter proof; payload precision alone is insufficient.                                                             |
| Service/resource filters         | history reads explicit UNS series ids; cache scans UNS subtrees                              | A bounded service/resource index or a compatible backend capability is needed. No arbitrary payload index is exposed.                        |
| Trace reconstruction by trace id | No trace-id query in history/cache contracts                                                 | A validated trace index is needed. Do not rely on an unbounded history scan.                                                                 |
| Durable retry/deduplication      | history deduplication uses normalized timestamps; persistence mutations use idempotency keys | Neither establishes exactly-once OTLP ingestion. Logs lack a universally reliable record id; each signal needs explicit duplicate semantics. |
| Retention                        | history advertises maxAgeMs; cache provides TTL; persistence has purge                       | A configuration policy must map to actual backend behavior and deletion verification. Memory defaults do not prove bounded retention.        |
| Binary payload preservation      | cache/history accept JSON; persistence artifacts stream bytes                                | Use a documented lossless representation or artifacts where appropriate. Raw bigint and Uint8Array are not JSON wire values.                 |
| Tenant isolation                 | Broker checks resource paths; persistence uses trusted store context                         | Source credentials and tenant-scoped addressing must be joined explicitly. Caller-supplied filters cannot grant rights.                      |
| Recovery after restart           | Memory is volatile; external backend depends on deployment                                   | Advertise loss on restart in M1. Do not claim recovery before external integration and restart tests.                                        |
| Dataset export                   | Persistence supports immutable artifacts and metadata                                        | Dataset semantics and batch transfer adapter remain later work; no dataset service was verified here.                                        |

## Metrics semantics

The history aggregate vocabulary contains generic count/min/max/avg/sum/first/last and related SCADA operations. It does not establish aggregation semantics for OTLP delta and cumulative sums, counter resets, differing service instances, unit compatibility, histograms, exponential histograms, summaries or exemplars.

The initial receiver must preserve these distinctions in official payloads. Query/statistics operations must explicitly reject unsupported combinations. They must not calculate rates by summing cumulative counters or derive percentiles from averages. Any later aggregate needs tests for duplicates, missing and out-of-order points, temporality and units.

## Broker telemetry compatibility

The inspected broker exporter sends OTLP/HTTP JSON traces to a configured traces endpoint. A receiver implementing only binary Protobuf will not accept that exporter without a supported change in the integration path. Official OTLP/JSON support, a Collector conversion deployment, or a separately authorized exporter change must be selected and tested for M4. Do not label arbitrary custom JSON as OTLP/JSON.

Update, 2026-12-12: the gateway now supports OTLP/HTTP JSON through its shared ingestion pipeline. The broker transport compatibility and new self-monitoring evidence are recorded in [broker validation](../integrations/BROKER_OTLP_VALIDATION.md). The subsequently authorized isolated [official SDK proof](../integrations/OFFICIAL_SDK_VALIDATION.md) validates all three JSON signals and a real multi-slot call chain; this does not close durable-storage or production-performance gaps.

The broker dispatcher counts exporter failures and dropped records; it has no persistent queue. Its exporter checks HTTP success without examining OTLP partial-success counts. A successful broker request and a successful trace export are separate observations. Cross-provider correlation can only be claimed for trace identifiers actually propagated and spans actually emitted.

Evidence: [OTLP JSON exporter](https://github.com/pandaGaume/mcp-broker/blob/17d6efb91b3f882c5ca53f913565bac2bd88ab42/node/packages/broker/src/telemetry/otlp.http.exporter.ts), [dispatcher failure accounting](https://github.com/pandaGaume/mcp-broker/blob/17d6efb91b3f882c5ca53f913565bac2bd88ab42/node/packages/broker/src/telemetry/telemetry.dispatcher.ts).

## Live notifications and authorization

Resource subscriptions already provide reference-counted addressed updates. mcp-core's Events log is bounded and in memory; cursor truncation signals loss rather than durable replay. The telemetry provider still needs coalescing, rate limits, exact URI design, bounded contents and tests of the selected protocol/host combination. No per-record broadcast or proprietary JSON-RPC notification is needed.

The existing BrokerAccessGuard fails closed without a caller reference. OTLP ingress cannot inherit MCP authentication automatically. Normal deployment must never fall back to an open guard. Development must be explicit, loopback-only and identified as a single-operator mode. Authorization tests must attempt source impersonation and cross-tenant access through discovery, queries, trace lookups and resource reads.

## Operational and validation gaps

- No live Claude Code or Codex telemetry is established by this M0 document.
- No running History, Cache, Persistence or Vault deployment is established by the presence of its local repository.
- No mcp-slot-factory contract was found locally.
- No measured throughput, memory ceiling, export latency or durability report is available yet.
- No additional workstation binary, wrapper, monitoring daemon, agent runtime or inference integration is required.
- No npm publication or public release is authorized.

Package installation still requires explicit approval under the repository instructions. A missing dependency is a concrete blocker to compiling or running the receiver, not permission to download it automatically. Record unavailable checks as BLOCKED or NOT TESTED with their cause. The mandatory human validation gate remains after M2; storage integration, broker/SDK generic validation and production-readiness milestones must not be represented as completed early.
