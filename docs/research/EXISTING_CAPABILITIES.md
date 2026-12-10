# Existing infrastructure capabilities

Audit date: 2026-12-10. Milestone: M0. Project/package: `@cyanmycelium/mcp-open-telemetry`. These findings come from local implementation files and tests, with source links pinned to the inspected commits. Reading a test is evidence of an intended contract, not evidence that it passed in this audit. No live telemetry execution or storage deployment was performed for this document.

## Repository baseline

| Repository      | Local package version                           | Inspected commit                           |
| --------------- | ----------------------------------------------- | ------------------------------------------ |
| mcp-broker      | broker 1.16.0                                   | `17d6efb91b3f882c5ca53f913565bac2bd88ab42` |
| mcp-core        | 1.6.0                                           | `3dd1e79de9fb16ec2dde146a018d1e788715976e` |
| mcp-cache       | 0.1.0                                           | `e8c43cb0a1b7bc55fcba18687dab6f59e089d4f9` |
| mcp-history     | 0.1.0                                           | `e20d579c69acb687a071bac3bd6ce4cc8adb87ef` |
| mcp-persistence | 0.3.0                                           | `03f3195b333ee7624a5aafc54aa6dfb054e78d06` |
| mcp-vault       | 0.1.0                                           | `021550901d119dd52edb56cfd91c446a7e2ad048` |
| mcp-uns         | 0.1.0                                           | `aa827488df9922978fad2e53332d248579e162c1` |
| cyan-protobuf   | @cyanmycelium/protobuf 0.1.0, currently private | `a6993988e69b284104f0f747662ddb8083db0f86` |

These are local snapshots. They do not prove that the same package versions are installed in a running deployment or available from npm. No local sibling named `mcp-slot-factory` was found, and no reference to that name was found in the inspected service sources. Its contract must not be assumed.

## Repository format to reuse

The requested model is mcp-cache, combined with the global preference for one package where possible. Its useful conventions are the following:

- A documented store interface, signal-independent error bodies and validation in `src/contract/`.
- A reference memory store in `src/memory/`.
- An MCP behavior and a remote slot store implementing the same interface in `src/server/`.
- A reusable conformance suite in `src/conformance/`, exported as a separate entry point.
- Tests of the same store contract directly, over loopback MCP and behind a real test broker.
- Strict TypeScript, ESM, declaration files, documented public exports and separate runtime/development dependencies.
- Build, typecheck, test and formatting scripts, with no silent package installation during verification.
- A README describing the contract, topology, usage, tools, development and license, plus a design brief under `docs/`.

mcp-cache uses two workspace packages because its optional Redis backend is separately distributable. That does not require OpenTelemetry to start as a workspace. No Redis package, unrelated domain module or graphics asset is required merely to match the repository format.

Evidence: [compiler settings](https://github.com/pandaGaume/mcp-cache/blob/e8c43cb0a1b7bc55fcba18687dab6f59e089d4f9/tsconfig.base.json), [package manifest](https://github.com/pandaGaume/mcp-cache/blob/e8c43cb0a1b7bc55fcba18687dab6f59e089d4f9/packages/mcp-cache/package.json), [ESM build](https://github.com/pandaGaume/mcp-cache/blob/e8c43cb0a1b7bc55fcba18687dab6f59e089d4f9/packages/mcp-cache/tsup.config.ts), [conformance through MCP](https://github.com/pandaGaume/mcp-cache/blob/e8c43cb0a1b7bc55fcba18687dab6f59e089d4f9/tests/conformance.test.ts), [real broker policy tests](https://github.com/pandaGaume/mcp-cache/blob/e8c43cb0a1b7bc55fcba18687dab6f59e089d4f9/tests/broker.test.ts).

## Broker publication, identity and trace correlation

A provider is published to a named slot with existing mcp-core server primitives and mcp-broker-provider transports. The dedicated pairing is `DirectTransport` with `/provider/<slot>`; the multiplex pairing is `MultiplexTransport` with `/providers`. MCP consumers reach `/<slot>/mcp`. The `opentelemetry` slot must remain configurable. The deprecated `_all` aggregate is unsuitable for the provider's resources and subscriptions.

`DirectTransport` explicitly does not reconnect automatically. A provider lifecycle must reconnect deliberately and reestablish its accepted declaration, or select the existing multiplex transport where its lifecycle matches the deployment. Opening a socket is not proof that the broker accepted the provider. A later policy refusal can close it with code 1008.

The broker preserves a valid W3C version 00 `traceparent` in `params._meta.traceparent`, or generates one when absent or malformed. Its parser rejects zero trace and span identifiers. The authenticated caller reference and authorization checks are distinct from source resource attributes. The provider must not substitute `service.name`, `host.name` or a client-supplied tenant field for an authenticated identity.

Evidence: [broker instructions](https://github.com/pandaGaume/mcp-broker/blob/17d6efb91b3f882c5ca53f913565bac2bd88ab42/AGENTS.md), [DirectTransport lifecycle](https://github.com/pandaGaume/mcp-broker/blob/17d6efb91b3f882c5ca53f913565bac2bd88ab42/node/packages/provider/src/direct.transport.ts), [W3C trace context implementation](https://github.com/pandaGaume/mcp-broker/blob/17d6efb91b3f882c5ca53f913565bac2bd88ab42/node/packages/broker/src/telemetry/trace.context.ts).

### Existing broker telemetry is an exporter, not an OTLP receiver

The broker has a bounded provider telemetry dispatcher. Defaults in the inspected implementation are 64 KiB per frame, 256 queued records, 32 records per export batch, 64 attributes and 32 span events. Invalid frames, oversized frames, queue saturation and exporter failures have separate counters. The private provider notification is consumed by the broker rather than broadcast to clients.

`OtlpHttpTraceExporter` produces OTLP/HTTP JSON traces. It groups records by provider principal and slot, sets resource attributes including service name and instance, preserves string nanosecond timestamps and posts `application/json` to a configured endpoint with an abort timeout. It is not a binary Protobuf receiver, does not ingest logs or metrics, and is not a replacement for official OTLP definitions. Its implementation can guide trace correlation and broker integration; it must not be copied as a complete receiver codec.

The exporter currently treats any HTTP success as success and does not parse OTLP partial-success response counts. The dispatcher's exporter-failure path counts the affected records as dropped. Those details matter when assessing the later broker live integration and do not establish end-to-end durability or retry guarantees.

Evidence: [bounded dispatcher](https://github.com/pandaGaume/mcp-broker/blob/17d6efb91b3f882c5ca53f913565bac2bd88ab42/node/packages/broker/src/telemetry/telemetry.dispatcher.ts), [JSON trace exporter](https://github.com/pandaGaume/mcp-broker/blob/17d6efb91b3f882c5ca53f913565bac2bd88ab42/node/packages/broker/src/telemetry/otlp.http.exporter.ts).

## Resource subscriptions and MCP Events

The broker already owns per-slot resource subscription reference counts. The first client for an exact URI subscribes upstream once; the last client unsubscribes once. Operations are serialized for each slot/URI pair. Default limits are 64 URIs per client, 1,024 client/URI pairs per slot and 2,048 UTF-16 code units per URI. Reconnection replay is part of the existing registry contract. A new provider should report bounded state changes through existing resources instead of broadcasting every telemetry record.

mcp-core provides resource update forwarding and client resource subscriptions. Its Events extension also has a bounded in-memory event log, cursor reads and a `truncated` indication when an old cursor refers to events that were evicted. That is a useful live availability mechanism, not durable replay. The actual broker/client protocol combination must be tested before claiming a supported delivery mode.

Evidence: [subscription registry](https://github.com/pandaGaume/mcp-broker/blob/17d6efb91b3f882c5ca53f913565bac2bd88ab42/node/packages/broker/src/subscriptions/resource.subscription.registry.ts), [adapter resource update forwarding](https://github.com/pandaGaume/mcp-core/blob/3dd1e79de9fb16ec2dde146a018d1e788715976e/src/mcp.adapter.ts), [Events implementation](https://github.com/pandaGaume/mcp-core/blob/3dd1e79de9fb16ec2dde146a018d1e788715976e/src/extensions/events.ts), [Events tests](https://github.com/pandaGaume/mcp-core/blob/3dd1e79de9fb16ec2dde146a018d1e788715976e/tests/events.test.ts).

## Storage service contracts

### mcp-cache: transient projections and service presence

`ICacheStore` supports batch get, set and delete, a bounded scan, capabilities and close. Values are JSON, writes carry optional TTL, and each rejected write identifies its input index. The remote `CacheSlotStore` uses one MCP tool invocation for each batch operation. `CacheBehavior` requests broker decisions per UNS id, filters scan results by read permission and reports write outcomes.

The memory defaults are 1,000 ids per call, 1 MiB per JSON value and 1,000 scan results. Its `maxEntries` is unbounded unless configured, so an OpenTelemetry projection must set an explicit bound. Finite `maxEntries` enables LRU eviction. The Redis implementation supplies shared TTL-backed storage behind the same contract; business components do not need a direct Redis connection.

The scan contract deliberately promises no ordering, may repeat ids across pages and can return an empty page before completion. It is not a historical range-query or trace-index contract. JSON can preserve nanosecond strings, but cannot transport native JavaScript bigint or Uint8Array without an explicit wire representation.

Evidence: [store interface](https://github.com/pandaGaume/mcp-cache/blob/e8c43cb0a1b7bc55fcba18687dab6f59e089d4f9/packages/mcp-cache/src/contract/cache.store.ts), [types and scan guarantees](https://github.com/pandaGaume/mcp-cache/blob/e8c43cb0a1b7bc55fcba18687dab6f59e089d4f9/packages/mcp-cache/src/contract/cache.types.ts), [bounded memory options](https://github.com/pandaGaume/mcp-cache/blob/e8c43cb0a1b7bc55fcba18687dab6f59e089d4f9/packages/mcp-cache/src/memory/memory.cache.store.ts), [remote batch adapter](https://github.com/pandaGaume/mcp-cache/blob/e8c43cb0a1b7bc55fcba18687dab6f59e089d4f9/packages/mcp-cache/src/server/cache.slot.store.ts), [Redis implementation](https://github.com/pandaGaume/mcp-cache/blob/e8c43cb0a1b7bc55fcba18687dab6f59e089d4f9/packages/mcp-cache-redis/src/redis.cache.store.ts).

### mcp-history: historical series with important precision limits

`IHistoryStore` supports batch append, raw `[start,end)` reads by UNS ids, cursor pagination, processed reads, at-time reads, browse and range deletion. Appends report accepted records, duplicates and per-sample rejection. The default memory limits allow 10,000 append samples, 10,000 read points, 10,000 buckets and 1,000 browse items. The memory implementation is non-durable and reports no maximum age.

The historical time axis is explicitly milliseconds. `tryParseInstant` uses `Date.parse`; output uses `Date.toISOString`. Deduplication is based on `(id,time,receivedTimestamp)` after normalization. Two OTLP records with the same mapped id and distinct nanoseconds inside the same source and reception millisecond can therefore collide if mapped directly to native history samples. Storing the full OTLP record as a JSON value preserves its nanosecond string, but does not repair the native time index or this deduplication key.

There is no native arbitrary payload-attribute filter or trace-id index in the inspected interface. Its generic SCADA aggregates do not provide OTLP temporality, reset, exemplar or histogram semantics. Existing conformance tests cover append, replay, out-of-order reads, pagination and JSON values; they do not prove OTLP nanosecond or distributed trace requirements.

The available local SQLite backend is not a reason to introduce SQLite into this project. A compatible externally deployed history service must be capability-checked, and telemetry-specific indexing or precision extensions remain explicit gaps.

Evidence: [store contract](https://github.com/pandaGaume/mcp-history/blob/e20d579c69acb687a071bac3bd6ce4cc8adb87ef/packages/mcp-history/src/contract/history.store.ts), [sample and query types](https://github.com/pandaGaume/mcp-history/blob/e20d579c69acb687a071bac3bd6ce4cc8adb87ef/packages/mcp-history/src/contract/history.types.ts), [timestamp normalization](https://github.com/pandaGaume/mcp-history/blob/e20d579c69acb687a071bac3bd6ce4cc8adb87ef/packages/mcp-history/src/contract/validation.ts), [memory append and deduplication](https://github.com/pandaGaume/mcp-history/blob/e20d579c69acb687a071bac3bd6ce4cc8adb87ef/packages/mcp-history/src/memory/memory.history.store.ts), [conformance cases](https://github.com/pandaGaume/mcp-history/blob/e20d579c69acb687a071bac3bd6ce4cc8adb87ef/packages/mcp-history/src/conformance/history.conformance.ts).

### mcp-persistence: configuration and exported artifacts

Persistence provides versioned JSON documents, expected-revision compare-and-set, idempotency keys, namespace/kind pagination, immutable artifacts, streamed binary transfer, SHA-256 metadata, references and physical purge. The internal store context carries an authenticated subject and cancellation signal. The MCP behavior asks for broker decisions before accessing documents or artifacts; binary transfer is separately authenticated and authorized.

The inspected document list is not a general query over telemetry timestamps, trace ids or resource attributes. There is no batch append of telemetry records in the store interface. This is a suitable contract for configuration, exported datasets and artifacts, not evidence of an efficient observability backend. Capability-reported limits and the selected backend's durability must be checked in deployment.

Evidence: [store interface](https://github.com/pandaGaume/mcp-persistence/blob/03f3195b333ee7624a5aafc54aa6dfb054e78d06/src/contract/persistence.store.ts), [types](https://github.com/pandaGaume/mcp-persistence/blob/03f3195b333ee7624a5aafc54aa6dfb054e78d06/src/contract/persistence.types.ts), [authorization behavior](https://github.com/pandaGaume/mcp-persistence/blob/03f3195b333ee7624a5aafc54aa6dfb054e78d06/src/server/persistence.behavior.ts), [broker and artifact tests](https://github.com/pandaGaume/mcp-persistence/blob/03f3195b333ee7624a5aafc54aa6dfb054e78d06/tests/broker.test.ts).

### mcp-vault: server-side ingestion credentials

Vault provides versioned secret reads/writes, compare-and-set, audiences, deletion and secret files encoded as UTF-8 or base64. Its slot advertises a public encryption key; secret contents travel in sealed envelopes. The OpenBao adapter is an existing backend. Secret listing is bounded with a `truncated` flag rather than a cursor.

Reuse this server-side credential contract when deployed. Native exporters still receive their ingestion credential through their supported configuration mechanism. Do not require them to call Vault and do not reuse inference-provider credentials.

Evidence: [secret store](https://github.com/pandaGaume/mcp-vault/blob/021550901d119dd52edb56cfd91c446a7e2ad048/src/contract/vault.store.ts), [secret and encryption types](https://github.com/pandaGaume/mcp-vault/blob/021550901d119dd52edb56cfd91c446a7e2ad048/src/contract/vault.types.ts), [slot authorization and sealing](https://github.com/pandaGaume/mcp-vault/blob/021550901d119dd52edb56cfd91c446a7e2ad048/src/server/vault.behavior.ts).

### mcp-uns: shared resource addressing and broker access guard

UNS ids map hierarchical names to broker resource paths. `BrokerAccessGuard` batches checks and fails closed when there is no caller reference or the broker does not supply the expected decisions. An allow carrying engineering constraints is refused by default unless the consuming domain explicitly applies them. `openGuard` is documented for tests and a single-operator bench only.

This is a reusable authorization mechanism, not a tenant registry or an OTLP source authenticator. Tenant/source identities must be established at ingestion and attached as trusted envelope metadata.

Evidence: [UNS paths](https://github.com/pandaGaume/mcp-uns/blob/aa827488df9922978fad2e53332d248579e162c1/src/uns.ts), [access guard](https://github.com/pandaGaume/mcp-uns/blob/aa827488df9922978fad2e53332d248579e162c1/src/access.guard.ts).

## Existing Protobuf implementation

The user selected cyan-protobuf. The local `@cyanmycelium/protobuf` package provides a dependency-free binary wire reader/writer, including bigint varint and fixed64 methods. This can preserve OTLP integer precision. It does not by itself supply the OpenTelemetry collector request/response messages or the complete OTLP data model.

At the inspected commit the package is marked `private: true`. Publication/availability is pending and must not be claimed. The user selected a local cyan-protobuf dependency while other package dependencies come from npm. Record the local source pin, licensing review and actual installation result in the dependency matrix. Official, version-pinned opentelemetry-proto schemas remain authoritative; a wire library does not authorize an invented telemetry schema.

Evidence: [manifest](https://github.com/pandaGaume/cyan-protobuf/blob/a6993988e69b284104f0f747662ddb8083db0f86/packages/protobuf/package.json), [64-bit reader](https://github.com/pandaGaume/cyan-protobuf/blob/a6993988e69b284104f0f747662ddb8083db0f86/packages/protobuf/src/reader.ts), [64-bit writer](https://github.com/pandaGaume/cyan-protobuf/blob/a6993988e69b284104f0f747662ddb8083db0f86/packages/protobuf/src/writer.ts).

## Resulting reuse boundary

Reuse MCP transport, broker authorization, trace context, resource subscriptions, store/behavior/slot conventions and conformance testing. Use bounded, explicitly non-durable memory for the first receiver validation. Keep history/cache/persistence/vault adapters behind verified contracts and document unsupported operations before enabling them.

The M0 audit does not establish a working receiver or live agent connectivity. M1 must prove the binary protocol and MCP surface. M2 must use independently launched existing Claude Code and Codex installations, preserve authentication and billing modes, and report directly observed telemetry separately from reconstructed or unavailable events. Work must stop at the required human validation gate after M2.
