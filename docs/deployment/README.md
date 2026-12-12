# Run and configure the telemetry gateway

Default M1 mode uses bounded process memory and loses records on restart. M3 offers explicit [Persistence/SQLite and Cache mode](PERSISTENT_STORAGE.md); the selected store determines the ingestion acknowledgement. See [Telemetry stores](../architecture/TELEMETRY_STORES.md) for exact acknowledgement and retention semantics.

## Prerequisites and verification

Use Node.js 22 or later and the approved installed dependencies. `@cyanmycelium/protobuf` is linked from the neighbouring `../cyan-protobuf/packages/protobuf` checkout and requires its built output. All other package dependencies are recorded from npm in `package-lock.json`.

```sh
npm run check
```

This runs schema generation verification, formatting, strict source/test typechecking, automated tests, build and repository checks. The protocol interoperability oracle uses the existing Google Python Protobuf runtime. No command installs missing tools automatically.

For a fresh installation, obtain the approval required by AGENTS.md before running npm install or npm ci. The checked-in `.npmrc` uses `legacy-peer-deps=true` because npm 10 encountered an optional-peer resolver crash during the approved installation. It changes peer resolution, not the gateway's runtime authentication.

## Standalone local development

```sh
npm run build
npm start -- --dev
```

The receiver listens at `http://127.0.0.1:4318`, with `POST /v1/logs`, `POST /v1/metrics` and `POST /v1/traces`. Use `application/x-protobuf` or `application/json` and optional gzip. `GET /health` is minimal liveness and does not prove a broker session or durable storage.

This explicit mode accepts anonymous loopback telemetry as source `local-development`, tenant `default`. Starting without `--dev` and without configured source credentials fails before listening.

## Existing local broker

Start your existing broker separately, then:

```sh
npm start -- --dev --config configs/development.json
```

The example publishes to `ws://127.0.0.1:3000/provider/opentelemetry`. Consumers reach `http://127.0.0.1:3000/opentelemetry/mcp`. Do not point DirectTransport at `/providers` and do not use `_all`.

Receiver ingestion continues within its configured memory bounds while broker publication reconnects. Startup output distinguishes the receiver address and broker state. An open provider socket alone is not proof of acceptance or a serving MCP session.

Tenant resource templates and coalesced resource updates are available only in this explicit local mode. They are disabled for authenticated publication because current Core subscription authorization cannot safely enforce each tenant. Authenticated data access uses guarded tools. [MCP Events Beta](EVENTS.md) supplies separately guarded tenant notifications, encrypted tenant cursors and bounded renewable streams. Apply the documented broker notification-capability mapping on Broker 1.16 before enabling production Events.

## Authenticated sources and broker publication

Use `configs/authenticated.example.json` without `--dev`:

```sh
npm start -- --config configs/authenticated.example.json
```

Provision the named environment variables through your existing secret-management workflow:

| Setting              | Meaning                                                          |
| -------------------- | ---------------------------------------------------------------- |
| `sources[].sourceId` | Authenticated source identity attached by the receiver           |
| `sources[].tenantId` | Trusted tenant assigned to that source                           |
| `sources[].tokenEnv` | Environment-variable name holding its ingestion bearer token     |
| `broker.secretEnv`   | Environment-variable name holding a separate provider credential |
| `broker.url`         | Broker WebSocket origin, without a provider path                 |
| `broker.slotName`    | Configurable publication slot                                    |

The example references `MCP_OTEL_INGEST_TOKEN` and `MCP_OTEL_PROVIDER_SECRET`. Missing credentials fail configuration validation. Native exporters send `Authorization: Bearer <ingestion token>` using their supported header configuration. Service attributes cannot override the configured source/tenant.

Broker policy must recognize the provider identity and allow its telemetry declaration. Callers need normal MCP tool permissions and `telemetry.read` on `/tenants/<percent-encoded-tenant>`. Operational tools require a separate `telemetry.operations.read` grant on `/tenants`. The declaration grants no rights, and the gateway does not fall back to development access.

The receiver binds numeric loopback addresses only. Remote access needs a properly configured authenticated TLS reverse proxy preserving the credential boundary. Native TLS/mTLS termination is not implemented. A remote broker URL must use `wss://`. Broker authentication does not secure OTLP ingress automatically.

## Configurable bounds and privacy

JSON configuration rejects unknown keys before starting listeners:

| Section    | Supported settings                                                                                                                            |
| ---------- | --------------------------------------------------------------------------------------------------------------------------------------------- |
| `receiver` | host, port, maxPayloadBytes, maxDecompressedBytes, maxConcurrentRequests, maxRecordsPerBatch, requestTimeoutMs, maxRequestsPerSourcePerMinute |
| `storage`  | backend, maxRecords, maxBytes, maxServices, maxSources, maxQueryResults, retentionMs, persistence, cache, namespacePrefix, tenants            |
| `privacy`  | storeLogBodies, storeSensitiveContent, allowedAttributeKeys, deniedAttributeKeys, maxAttributes, maxAttributeLength, maxDepth                 |
| `broker`   | url, slotName, secretEnv, reconnectDelayMs, maxReconnectDelayMs                                                                               |

HTTP defaults are 1 MiB compressed bytes, 8 MiB decompressed bytes, 8 active exports, 10,000 records per batch, a 10-second deadline and 600 requests per source per minute. Store defaults are documented in [Telemetry stores](../architecture/TELEMETRY_STORES.md). Time ranges and result ceilings remain enforced through MCP.

Default privacy removes arbitrary log bodies and known sensitive attributes before storage. Source-side collection controls and an operator attribute allowlist are required to minimize unknown sensitive strings. Enabling either content opt-in changes what can be stored, including conversations or tool output; configure these explicitly for a concrete need.

Full temporary capacity rejection returns a retryable OTLP error; partial success returns rejected counts and must not trigger replay of already accepted records. Counters expose failures and rejection without logging raw rejected payloads or authentication headers.

After ingestion starts, a deadline, disconnect or failed/invalid store acknowledgement can leave the write outcome unknown. An in-flight processor/store that ignores cancellation may commit after the HTTP response fails. Such decoded records appear in the receiver's `indeterminate` counters rather than confirmed `rejected` counts. A later successful store write does not rewrite that response-time observation. Retrying may duplicate records; no exactly-once guarantee is claimed.

## Shutdown and deferred production work

Use Ctrl+C or SIGTERM for graceful shutdown. The gateway stops ingestion, closes publication and releases its clients. Memory mode loses records; persistent mode retains committed primary records and can start with an empty cache.

M3 adds the Persistence/SQLite and Cache adapter with a controlled restart proof. History curve projections, Vault integration, specialized observability backends, gRPC, datasets, durable Events replay and production performance/power-loss acceptance remain separate work. Native agent evidence is tracked in [live validation](../integrations/LIVE_VALIDATION.md). The user accepted M2 on 2026-12-12 with the documented limitations. See [broker monitoring](BROKER_MONITORING.md) for the next deployment and the distinction between ingestion ACK and execution result.

## Development broker boundary

Anonymous development mode requires the broker itself to be restricted to loopback or otherwise isolated for a single operator. A loopback provider URL does not prove that the broker has no external listeners. Use authenticated configuration and tenant policy for shared deployments.

## Dependency audit snapshot

The approved installation reported one low-severity advisory in transitive development dependency esbuild (GHSA-g7r4-m6w7-qqqr). This project uses its build path and does not start the esbuild development server described by that advisory. No automatic dependency update was performed.
