# MCP Broker and MCP Core capability audit

Audit date: 2026-12-10. Scope: M0 for MCP OpenTelemetry. This audit inspected local implementation files and tests without installing packages, modifying the reference repositories, starting services, or executing their test suites.

Target package: `@cyanmycelium/mcp-open-telemetry`, matching the local repository name. The operator requires npm dependencies except for the existing local Protobuf package. The protocol bindings must still follow official OpenTelemetry definitions.

## Audited snapshots

| Component                           | Local package version    | Local Git HEAD                             | License declared by package                                          |
| ----------------------------------- | ------------------------ | ------------------------------------------ | -------------------------------------------------------------------- |
| `@cyanmycelium/mcp-broker`          | `1.16.0`                 | `17d6efb91b3f882c5ca53f913565bac2bd88ab42` | Apache-2.0                                                           |
| `@cyanmycelium/mcp-broker-provider` | `0.6.0`                  | Same broker repository                     | Apache-2.0                                                           |
| `@cyanmycelium/mcp-core`            | `1.6.0`                  | `3dd1e79de9fb16ec2dde146a018d1e788715976e` | Apache-2.0                                                           |
| `@cyanmycelium/protobuf`            | `0.1.0`, private package | Not recorded                               | Manifest: `SEE LICENSE IN LICENSE`; license text names another scope |

The audit used the local working trees. These commit IDs identify their HEADs, not an assertion that all local files match committed content or published npm artifacts. Dependency versions must be verified against the package lockfile before implementation.

Local reference roots, relative to the new repository: `../mcp-broker`, `../mcp-core`, and `../cyan-protobuf`. The broker instructions in `../mcp-broker/AGENTS.md` were read before inspecting implementation.

## Running broker introspection

A read-only MCP `initialize` request was attempted at `http://127.0.0.1:3000/_broker/mcp`, with a three-second timeout. The connection was refused. No native broker introspection tools were exposed in the connected tool inventory.

Consequently, `broker_info`, `broker_guide`, `broker_diagnose`, `providers_list`, and `provider_status` were not executed. This establishes only that the probed address was unavailable. It does not establish that no broker exists elsewhere. A later live integration must use the operator's actual endpoint and inspect its effective settings.

## Provider publication and lifecycle

`DirectTransport` publishes one server into one configurable slot using `ws://host/provider/<slot>`. The client endpoint is `http://host/<slot>/mcp`. `MultiplexTransport` instead uses `ws://host/providers` with envelopes for multiple slots. The transport and URL must remain paired.

The existing provider package should be reused. No new provider framing is needed. Leave aggregate registration disabled because `_all` is deprecated and cannot serve the full resource and event surface.

The source explicitly states that `DirectTransport` does not reconnect automatically. Its application owner must reconnect after closure. `MultiplexTransport` owns a shared reconnecting socket. A successful `start()` or socket-open callback alone is not evidence that the broker accepted the slot: a refusal can follow as a close frame.

Evidence: [direct transport, lines 51-64](https://github.com/pandaGaume/mcp-broker/blob/17d6efb91b3f882c5ca53f913565bac2bd88ab42/node/packages/provider/src/direct.transport.ts#L51), `node/packages/provider/src/multiplex.transport.ts`, and `AGENTS.md` in the broker repository.

M1 should follow the lifecycle pattern verified in the service reference repository, including bounded reconnection and explicit shutdown. The mere presence of an MCP server must not couple OTLP source identities to broker slots.

## MCP server primitives

Core already provides `McpServerBuilder`, `McpBehavior`, `McpAdapterBase`, `McpToolResults`, and `LoopbackTransport`. Behaviors own the schemas; adapters execute operations. Node-specific HTTP and stdio transports are available through `@cyanmycelium/mcp-core/node`.

These are ESM packages with explicit public exports and TypeScript declarations. No separate MCP implementation or SDK is needed for the provider.

Evidence: [Core AGENTS.md](https://github.com/pandaGaume/mcp-core/blob/3dd1e79de9fb16ec2dde146a018d1e788715976e/AGENTS.md), `src/mcp.adapter.ts`, `src/mcp.behavior.ts`, and `package.json` in the Core repository.

### Shared root-resource cache requires care

`McpBehavior` caches its first root resource and builds it without the request context. That content is shared across callers. A tenant-specific root response would therefore risk disclosure between callers.

Put only static, public capabilities in this cached root resource. Tenant-dependent resources must route to the adapter with `IMcpRequestContext` on each read, or use an implementation whose cache is explicitly scoped and verified. Do not treat the default root cache as an authorization boundary.

Evidence: [Core behavior, lines 230-260](https://github.com/pandaGaume/mcp-core/blob/3dd1e79de9fb16ec2dde146a018d1e788715976e/src/mcp.behavior.ts#L230).

## Resource subscriptions

The provider can report an update through `_forwardResourceContentChanged(uri)`. Core handles `resources/subscribe`, `resources/unsubscribe`, and standard `notifications/resources/updated`. Resource URIs are matched exactly.

The broker owns the reference count: the first subscriber sends one upstream subscribe, later subscribers share it, and the final subscriber leaving sends one upstream unsubscribe. Operations for a URI are serialized. Provider reconnection preserves subscribers and replays one subscribe for each URI after the handshake. Recipients are checked against authorization when updates are delivered.

Default broker limits are 64 distinct subscriptions per client, 1,024 client/URI pairs per slot, and URI length 2,048 characters. Cleanup covers closed transports and deleted HTTP sessions. HTTP sessions that are never explicitly deleted do not automatically expire.

Reuse this mechanism for coalesced notifications that bounded telemetry views changed. Clients then retrieve the relevant state. It is not a durable event log and should not broadcast each individual measurement.

Evidence:

- [Core adapter update helper](https://github.com/pandaGaume/mcp-core/blob/3dd1e79de9fb16ec2dde146a018d1e788715976e/src/mcp.adapter.ts#L118).
- [Broker subscription registry](https://github.com/pandaGaume/mcp-broker/blob/17d6efb91b3f882c5ca53f913565bac2bd88ab42/node/packages/broker/src/subscriptions/resource.subscription.registry.ts#L88), defaults at line 51 and reconnect replay at line 254.
- `node/packages/broker/tests/resource.subscriptions.e2e.test.ts`: mutualization at line 190, unsubscribe at 208, rejection at 240, malformed updates at 249, reconnection at 268, limits at 298, internal clients at 308, Streamable HTTP at 403, and authorization at 453.
- `mcp-core/tests/subscriptions.test.ts`: exact URI routing, session cleanup, cache invalidation, and template subscription tests.

## MCP Events

Core 1.6.0 supplies `McpEventLog` and `McpEventsExtension` for `io.modelcontextprotocol/events`. The extension is available on stateless protocol revisions, including `2026-07-28`. It implements discovery, polling and streaming, with webhook delivery available through an optional service.

`McpEventLog` is a bounded in-memory log, with default capacity 1,000. Cursors are decimal positions. When retained events no longer cover a cursor, reads expose `truncated: true`. This supports explicit event-loss reporting, not durable replay or recovery across restart.

The broker recognizes `subscriptions/listen` and `events/stream` as long-lived calls in the stateless relay. MCP OpenTelemetry should use supported mechanisms and negotiate capabilities rather than inventing JSON-RPC notification methods.

Evidence:

- [Core event interfaces](https://github.com/pandaGaume/mcp-core/blob/3dd1e79de9fb16ec2dde146a018d1e788715976e/src/interfaces/mcp.events.interfaces.ts#L2).
- [Core event log](https://github.com/pandaGaume/mcp-core/blob/3dd1e79de9fb16ec2dde146a018d1e788715976e/src/extensions/events.ts#L86) and extension at line 312.
- Broker `node/packages/broker/src/ws/ws.tunnel.ts:210` and stateless relay section beginning at line 2754.
- Core `tests/events.test.ts`: truncation and filtering at line 35, revision negotiation at 55, polling at 65, streaming at 83, heartbeats at 108, discovery changes at 122, and HTTP streaming at 157.

## Existing OpenTelemetry export

### Exact wire compatibility

The broker's exporter emits **OTLP/HTTP JSON traces only**, with `Content-Type: application/json`. It is not a Protobuf receiver or a general OpenTelemetry data model.

`OtlpHttpTraceExporter` groups provider spans by principal and slot into `resourceSpans`. It sets `service.name`, `service.namespace`, `service.instance.id`, `mcp.provider.slot`, and an optional provider principal. The scope name is `@cyanmycelium/mcp-broker.telemetry`. Timestamps remain decimal strings. The HTTP request has a configurable abort timeout, default five seconds.

Its compact span type supports scalar attributes, events and status. It does not preserve the complete OTLP span model, such as links, trace state, or rich resource and instrumentation-scope context. It has no logs, metrics, Protobuf, gzip, or OTLP retry implementation.

Do not use these compact types as the new generic telemetry schema. Use the existing exporter as an M4 source. Receiving this export without changing the broker requires standards-conforming OTLP/JSON support in the new receiver or a compatible Collector conversion path. JSON support is permitted by the supplied requirements, but must follow the official encoding rules.

Evidence: [OTLP HTTP exporter](https://github.com/pandaGaume/mcp-broker/blob/17d6efb91b3f882c5ca53f913565bac2bd88ab42/node/packages/broker/src/telemetry/otlp.http.exporter.ts#L51), resource mapping at lines 77-98, JSON request at lines 103-107, and `node/packages/broker/src/telemetry/telemetry.types.ts:5-41`.

### Existing private provider telemetry channel

Providers can call `transport.broker.span(span)`. The frame is a private `broker/telemetry` notification with `{ version: 1, signal: "traces", span }`. The broker consumes it and does not broadcast it to MCP clients. This is not a substitute for generic OTLP ingestion.

`ProviderTelemetryDispatcher` uses an asynchronous bounded queue. Defaults: 64 KiB frame limit, 256 queued spans, batches of 32 spans, 64 attributes, and 32 span events. Failed exporter batches are dropped and counted. The queue is volatile; it supplies neither durable acknowledgement nor retry persistence. Shutdown attempts to flush.

Configuration already supports `telemetry.otlpHttpEndpoint`, headers and queue limits, `OTEL_EXPORTER_OTLP_TRACES_ENDPOINT`, `OTEL_EXPORTER_OTLP_HEADERS`, `withOtlpHttpTelemetry(...)`, and an injected exporter through `withTelemetry({ exporter })`.

Evidence:

- [Provider span emission](https://github.com/pandaGaume/mcp-broker/blob/17d6efb91b3f882c5ca53f913565bac2bd88ab42/node/packages/provider/src/broker.client.ts#L458).
- Broker `node/packages/broker/src/ws/ws.tunnel.ts:3722-3723` consumes telemetry.
- [Telemetry dispatcher](https://github.com/pandaGaume/mcp-broker/blob/17d6efb91b3f882c5ca53f913565bac2bd88ab42/node/packages/broker/src/telemetry/telemetry.dispatcher.ts#L111), defaults at lines 7-11, admission at 137, and failed-batch accounting at 216-218.
- Broker `node/packages/broker/src/config.ts:141`, `src/bin.ts:254`, `src/bin.ts:276`, `src/ws/ws.tunnel.builder.ts:266`, and `docs/telemetry.md`.
- `node/packages/broker/tests/telemetry.test.ts`: private routing at 46, invalid frames at 75, saturation at 86, diagnosis at 102, and JSON mapping at 132.

## Trace correlation

The broker validates W3C version 00 `traceparent`, rejects all-zero trace and span identifiers, preserves valid caller contexts, and creates a sampled context when missing or malformed. It writes the resulting context to `params._meta.traceparent` on addressed MCP requests.

Provider helpers already export `traceparentOf`, `withTraceparent`, `childTraceparent`, `parseTraceparent`, and `formatTraceparent`. The audit correlation ID and W3C trace ID are distinct fields that can be joined through broker metadata. Native OTLP trace and span identifiers must retain their original values.

Evidence: [broker trace-context implementation](https://github.com/pandaGaume/mcp-broker/blob/17d6efb91b3f882c5ca53f913565bac2bd88ab42/node/packages/broker/src/telemetry/trace.context.ts#L16), `ensureTraceparent` at line 42, `ws.tunnel.ts:1800,1834`, and provider `broker.client.ts:57-81`.

## Authentication and authorization

Reuse broker provider credentials and the existing `declare`, `authorize`, `reportResult`, `callerReferenceOf`, and `callerSubjectOf` contracts for MCP queries. Provider-table authentication gives each provider a stable identity; a shared secret alone does not provide the declaration ownership required by those contracts.

Caller references are scoped to a slot and a pending request. Broker routing strips forged caller metadata from client frames. Subject disclosure requires an operator rule naming the authenticated provider. Service resource attributes remain descriptive telemetry, not authenticated tenant or caller identities.

The new OTLP receiver is a separate network ingress. Broker authentication does not secure `/v1/logs`, `/v1/metrics`, or `/v1/traces`. Source credentials, tenant assignment, payload limits, decompression limits, and admission controls must be implemented or supplied at that ingress independently.

Evidence:

- Provider `broker.client.ts:137` for caller references, line 177 for disclosed subjects, line 393 for declaration, line 437 for authorization, and line 446 for result reports.
- [Provider authentication](https://github.com/pandaGaume/mcp-broker/blob/17d6efb91b3f882c5ca53f913565bac2bd88ab42/node/packages/broker/src/auth/provider.auth.ts#L182), provider table implementation at line 264.
- Broker `node/packages/broker/src/authority/disclosure.ts`, `src/ws/ws.tunnel.ts:335-336`, and `tests/provider.authorization.test.ts`.

## Existing Protobuf implementation

The neighboring `cyan-protobuf` repository contains `@cyanmycelium/protobuf` 0.1.0, a private package exposing reader, writer, numeric, and stream utilities. No OpenTelemetry or OTLP types were found in its inspected sources. Its manifest declares `SEE LICENSE IN LICENSE`. Both the repository and package license files contain Business Source License 1.1 text whose Licensed Work names SpikyPanda packages under the `@spiky-panda` scope. This metadata mismatch does not establish an Apache-2.0 license for the Protobuf package. The applicable package licensing must be clarified before making publication or production compatibility claims.

It is a wire library, not an official OTLP binding. The operator selected this local package for Protobuf integration. Official message definitions must therefore be bound to the existing reader and writer, preserving the full data model and integer precision. The need to audit those bindings and the package license remains explicit.

Evidence: `../cyan-protobuf/packages/protobuf/package.json` and `src/{reader,writer,numeric,stream,index}.ts`.

## Reusable integration-test infrastructure

`@cyanmycelium/mcp-broker/testing` exposes `startTestBroker()` with a real loopback broker, caller identities, provider identities, policy, protected slots, caller disclosure and an optional in-memory telemetry exporter. It needs no external authorization server. The handle exposes endpoint URLs, generated provider secrets and a snapshot of accepted spans.

Use it for provider publication, bounded MCP queries, resource discovery and subscriptions, access refusals, and reconnection. Unit and protocol fixtures must remain separate from real Claude Code and Codex connectivity evidence.

Evidence: [testing infrastructure](https://github.com/pandaGaume/mcp-broker/blob/17d6efb91b3f882c5ca53f913565bac2bd88ab42/node/packages/broker/src/testing/index.ts#L68), `startTestBroker` at line 164 and span snapshots at line 239.

## Remaining gaps and verification plan

| Area               | Existing reusable capability                       | Remaining work for MCP OpenTelemetry                                              |
| ------------------ | -------------------------------------------------- | --------------------------------------------------------------------------------- |
| MCP endpoint       | Core behaviors, adapters, transports               | Bounded signal query and discovery contracts                                      |
| Provider lifecycle | Provider transports and broker test kit            | Application-owned lifecycle and verified reconnect behavior                       |
| Live state         | Resource subscriptions and standard notifications  | Coalescing and bounded resource projections                                       |
| Events             | Bounded Core event log and stateless extension     | Explicit replay/loss policy; durable replay needs storage integration             |
| Trace correlation  | W3C metadata and audit references                  | Preserve native OTLP IDs and join only verified correlation fields                |
| MCP security       | Broker identities and authorization decisions      | Per-tenant query paths and tests, without shared sensitive root caches            |
| OTLP security      | No receiver authentication supplied by broker      | Independent source credentials and admission controls                             |
| OTLP protocol      | Existing JSON trace exporter as a source           | Official logs, metrics and traces codecs, responses and rejection semantics       |
| Storage            | No generic OTLP storage provided by Core or broker | Audit and adapt History, Cache, Persistence and Vault contracts                   |
| Signal semantics   | Compact trace export                               | Full OTLP preservation, correct metrics handling and partial trace reconstruction |

Before claiming M1 validation, exercise official Protobuf messages for all three signals, gzip, invalid payloads, overload, partial success, precision and tenant boundaries. Then exercise the provider through the real broker test kit. For M2, record actual native agent emissions, observed content coverage and export latency, with original authentication preserved. For M4, use the existing JSON trace exporter or a verified Collector path and document its compact source model.

The inspected test files are evidence that reusable contracts have tests. Their presence is not a claim that those suites passed during this audit.
