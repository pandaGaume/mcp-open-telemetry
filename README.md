[![Stage: M1](docs/assets/status-badge.svg)](docs/architecture/IMPLEMENTATION_PLAN.md)
[![MCP Broker](docs/assets/mcp-broker-badge.svg)](https://github.com/pandaGaume/mcp-broker)
[![License](https://img.shields.io/badge/license-Apache--2.0-blue)](LICENSE)

<p align="center">
  <img src="docs/assets/logo.png" alt="MCP OpenTelemetry: the cyan panda carrying a telemetry display with logs, metrics and trace spans" width="180" />
  <img src="docs/assets/mcp-broker-family.png" alt="MCP Broker Family" width="64" height="64" />
</p>

# mcp-open-telemetry

Generic OpenTelemetry ingestion and bounded MCP observability for the Cyan Mycelium ecosystem.

Package: `@cyanmycelium/mcp-open-telemetry`. TypeScript, ESM, Node.js 22 or later.

```text
Native OTLP exporters
    |
    v
OTLP/HTTP :4318 --> validation and redaction --> ITelemetryStore
                                                     |
                                      memory or MCP Persistence / SQLite, PostgreSQL, MySQL
                                                     |
                                                     v
                                             MCP provider
                                                     |
                                     MCP Broker /opentelemetry/mcp
                                                     |
                                             MCP consumers
```

## Current status

The gateway implements binary Protobuf and JSON OTLP/HTTP ingestion for logs, metrics and traces, gzip, a deterministic privacy pipeline, bounded memory or optional persistent storage, service discovery and paginated MCP queries. The payload model is generated from pinned official OpenTelemetry Protobuf definitions and encoded with the local Cyan Protobuf runtime.

The default store remains volatile. M3 adds an opt-in adapter to MCP Persistence's indexed collections (SQLite, plus opt-in PostgreSQL/MySQL on the SQL working branch), with MCP Cache for immutable reads and acknowledgement after durable commit. See [persistent deployment](docs/deployment/PERSISTENT_STORAGE.md). gRPC, metric aggregation and dataset export remain deferred. Metric curves will reuse [MCP History](docs/architecture/METRIC_HISTORY_PROJECTION.md). The package stays private and has not been published.

Native Claude Code and Codex connectivity is tracked separately in [live validation](docs/integrations/LIVE_VALIDATION.md), with [lifecycle and subagent scenarios](docs/integrations/LIFECYCLE_VALIDATION.md) covering native delegation, controlled test failure, interruption and continuation. [Saved-session resume after process restart](docs/integrations/RESTART_VALIDATION.md) is verified separately on both clients. Automated protocol fixtures do not establish live agent coverage. [Permanent MCP Events Beta publication](docs/deployment/EVENTS.md) now provides tenant-scoped cursors, live authorization checks and bounded renewable streams. Broker 1.16 deployments require the documented notification-capability mapping. The [native Events validation](docs/integrations/NATIVE_EVENTS_VALIDATION.md) verifies real Claude and Codex telemetry through another published slot using an isolated broker configuration. The [earlier routing proof](docs/integrations/EVENT_ROUTING_VALIDATION.md) is preserved separately. M2 was accepted by the user on 2026-12-12 with its documented source visibility limits. OTLP/JSON and broker self-monitoring have controlled validation evidence. M3 persistent storage is now authorized, with [restart validation](docs/integrations/M3_PERSISTENT_STORAGE_VALIDATION.md) tracked separately.

## Run locally

Dependencies have been installed after approval. The runtime dependency `@cyanmycelium/protobuf` uses the neighbouring `../cyan-protobuf/packages/protobuf` checkout; all other package dependencies come from npm. Its built output must exist. See the [dependency matrix](docs/research/DEPENDENCY_MATRIX.md).

Build and start an explicitly anonymous, loopback-only development receiver:

```sh
npm run build
npm start -- --dev
```

The receiver listens on `http://127.0.0.1:4318`:

| Endpoint           | Purpose                    |
| ------------------ | -------------------------- |
| `POST /v1/logs`    | OTLP Protobuf/JSON logs    |
| `POST /v1/metrics` | OTLP Protobuf/JSON metrics |
| `POST /v1/traces`  | OTLP Protobuf/JSON traces  |
| `GET /health`      | Minimal receiver liveness  |

Exports use `Content-Type: application/x-protobuf` or `application/json`, with optional `Content-Encoding: gzip`. Responses and standard errors use the request encoding. JSON ingestion preserves numeric 64-bit tokens exactly and follows the pinned OTLP schemas. An export ACK covers admission to telemetry storage, not the success of the application described by those records. See [broker monitoring and acknowledgement semantics](docs/deployment/BROKER_MONITORING.md).

To publish the same service through an existing local broker on port 3000:

```sh
npm start -- --dev --config configs/development.json
```

The provider uses `ws://127.0.0.1:3000/provider/opentelemetry`; MCP clients use `http://127.0.0.1:3000/opentelemetry/mcp`. The slot name is configurable. The receiver can run while broker publication reconnects.

For authenticated ingestion and broker queries, use [authenticated.example.json](configs/authenticated.example.json) with separately provisioned ingestion/provider credentials and broker policy. See [deployment](docs/deployment/README.md).

## Persistent mode

Use [persistent.example.json](configs/persistent.example.json) after enabling the new indexed-collection build of MCP Persistence and provisioning the optional existing Cache slot. Backend capabilities and policy are checked before the receiver starts. [Deployment](docs/deployment/PERSISTENT_STORAGE.md) describes primary quotas, SQL target selection, backup, manual retention pruning, credentials and broker self-monitoring exclusions.

## MCP interface

| Tools                                                                                                      | Behavior                                                      |
| ---------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------- |
| `otel_get_capabilities`                                                                                    | Actual protocol, query, storage and subscription capabilities |
| `otel_list_sources`, `otel_list_services`, `otel_get_service`                                              | Tenant-scoped discovery and observation freshness             |
| `otel_query_logs`, `otel_query_metrics`, `otel_query_traces`                                               | Bounded typed filters, required time range and pagination     |
| `otel_get_latest_logs`, `otel_get_latest_metrics`, `otel_get_latest_traces`                                | Newest records first in a bounded window                      |
| `otel_get_trace`, `otel_get_span`                                                                          | Observed spans, missing parents and explicit completeness     |
| `otel_get_health`, `otel_get_ingestion_statistics`, `otel_get_storage_status`, `otel_get_retention_policy` | Operations requiring a separate global permission             |

Data operations require `tenantId`; signal queries also require inclusive `from` and exclusive `to`. Time values accept RFC3339 with nanosecond fractions or decimal epoch nanoseconds. Payload 64-bit integers remain decimal strings. Metric records retain their official metric kind and one data point.

Example arguments for `otel_query_logs`:

```json
{
    "tenantId": "default",
    "from": "2026-12-10T00:00:00Z",
    "to": "2026-12-11T00:00:00Z",
    "limit": 20
}
```

`otel://capabilities` is public static metadata. Tenant resource templates and coalesced updates are available only in explicit local development mode. They are disabled for authenticated broker publication because the current Core subscription path cannot enforce tenant-level authorization safely. Authenticated tools remain guarded by broker decisions.

Latest-query responses include the effective `from` and `to` time bounds. To continue with `nextCursor`, pass those same bounds, limit and filters back with the cursor. This keeps pagination stable while the current time advances.

## Privacy and identity

Source credentials determine trusted source and tenant identity. OpenTelemetry resource attributes describe services and never grant access to a tenant.

By default, the pipeline removes arbitrary log bodies and known prompt, response, argument, output and credential content attributes before storage. Identifiers, event names and useful non-content attributes remain available. This cannot identify every sensitive string placed under an arbitrary attribute name. Operators should disable source content collection and configure an attribute allowlist for their deployment.

## Develop

```sh
npm run check
```

Individual checks are available through `npm run check:proto`, `npm run format`, `npm run typecheck`, `npm test`, `npm run build` and `npm run check:repository`. Protocol tests include independent Google Python Protobuf wire interoperability; that local oracle requires its existing Python runtime.

The repository follows mcp-cache's contract/store/behavior organization in one strict TypeScript ESM package. `package-lock.json` records installed versions. The local `.npmrc` sets `legacy-peer-deps=true` to avoid an npm 10 optional-peer resolver crash observed during the approved installation. It does not install missing dependencies automatically. Further installations or package updates require approval under [AGENTS.md](AGENTS.md).

## Documentation

| Document                                                        | Purpose                                                                  |
| --------------------------------------------------------------- | ------------------------------------------------------------------------ |
| [Architecture](docs/architecture/ARCHITECTURE.md)               | Implemented M1 boundaries and guarantees                                 |
| [Telemetry stores](docs/architecture/TELEMETRY_STORES.md)       | Store contract, memory limits, existing backends and otlp-mcp comparison |
| [Implementation plan](docs/architecture/IMPLEMENTATION_PLAN.md) | Milestones through the mandatory M2 gate                                 |
| [Existing capabilities](docs/research/EXISTING_CAPABILITIES.md) | Source and test audit of Cyan services                                   |
| [Dependency matrix](docs/research/DEPENDENCY_MATRIX.md)         | Installed versions, provenance and deferred dependencies                 |
| [Architectural gaps](docs/research/ARCHITECTURAL_GAPS.md)       | Audit findings and remaining integration boundaries                      |
| [Broker and Core audit](docs/research/BROKER_CORE_AUDIT.md)     | Tracing, publication, authorization and subscriptions                    |
| [Receiver options](docs/research/RECEIVER_OPTIONS.md)           | Embedded receiver, Collector and prior implementations                   |
| [Deployment](docs/deployment/README.md)                         | Configuration, credentials and operating limits                          |
| [Live validation](docs/integrations/LIVE_VALIDATION.md)         | Native agent evidence and coverage                                       |
| [Protocol sources](proto/README.md)                             | Pinned schemas, licenses, checksums and generation                       |
| [Original specification](docs/SPECIFICATION.md)                 | User requirements and corrected package name                             |

## License

New project material is Apache-2.0. Upstream schemas retain their licenses. The local Cyan Protobuf dependency retains its existing source license and private publication status. See [third-party notices](THIRD_PARTY_NOTICES.md).
