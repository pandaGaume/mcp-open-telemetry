# Official OpenTelemetry SDK end-to-end validation

Date: 2026-12-12. The user explicitly authorized installing the official SDK in an isolated test directory. Eight direct packages and twelve resolved packages were installed from the official npm registry with exact versions and lifecycle scripts disabled. The gateway and broker package manifests and lockfiles were not changed. No global installation, native agent/model call, package publication or production deployment is part of this proof.

## Installed environment

| Packages                                                                                     | Version |
| -------------------------------------------------------------------------------------------- | ------- |
| @opentelemetry/api                                                                           | 1.10.0  |
| @opentelemetry/resources, sdk-trace, sdk-metrics, sdk-logs                                   | 3.1.2   |
| @opentelemetry/exporter-trace-otlp-http, exporter-metrics-otlp-http, exporter-logs-otlp-http | 0.302.0 |

Node 22.20.0 and npm 10.9.3 were used. SDK/exporter packages require Node >=22.15.0. All twelve resolved packages declare Apache-2.0. [Standalone manifest](OFFICIAL_SDK_PACKAGE.json) and [lock snapshot](OFFICIAL_SDK_PACKAGE_LOCK.json) are evidence/reproduction inputs, not dependencies of the gateway package. The report records their provenance together with the actual runner and local build hashes.

The three official HTTP exporters emit OTLP/JSON. The loopback observation proxy forwards their request bytes to the real receiver without parsing and re-encoding the transmitted payload. SDK callbacks, wire acknowledgements and authorized MCP reads are checked separately.

## Results

**PASS: 13 checks, independently reviewed.** These are measured results for one controlled loopback run.

| Observation                   | Result                                                                                                  |
| ----------------------------- | ------------------------------------------------------------------------------------------------------- |
| Normal SDK admission window   | 3/3 spans, 1/1 log and 3/3 metric data points emitted and read via MCP                                  |
| Real call chain               | 3 SDK spans plus 2 correlated broker call spans in the controlled trace                                 |
| Parent arriving late          | 1 missing parent before arrival, 0 afterwards; completeness remains unknown                             |
| Partial admission             | 2 SDK spans sent, 1 admitted and 1 rejected; HTTP 200 and SDK callback SUCCESS                          |
| Access and privacy            | Invalid credential HTTP 401, explicit cross-tenant read denial, sensitive fields removed before storage |
| Flush start to MCP visibility | 6.947 to 23.567 ms over 5 phases; not an end-to-end source-latency or performance benchmark             |
| Cleanup                       | No active receiver requests, broker requests/streams or queued spans; proxy closed                      |

## Controlled end-to-end proof

The runner uses genuine SDK trace, log and metric pipelines. It verifies exact SDK IDs and timestamps, resource/scope identity, log correlation, metric point semantics, credential-derived source/tenant identity and privacy before storage. An SDK child is exported before its still-open parent. MCP reads first show the missing parent and later the actual parent, while completeness remains honest about observations outside this fixture.

Two authenticated MCP slots form a real call chain: a request to slot A causes an MCP call from A to B. The SDK context is propagated explicitly and the broker's own spans for both slots are read through MCP in that same trace. The fixture providers are controlled test services; this is not a native agent lifecycle test.

A separate receiver with a one-record store admits a genuine SDK batch containing two spans only partially. The proof checks HTTP 200, rejectedSpans=1 and exactly one admitted span through MCP. A successful export callback does not establish that both spans were admitted. A rejected source credential and cross-tenant read are checked independently, and operation error status remains separate from the successful ingestion acknowledgement.

The [sanitized report](OFFICIAL_SDK_RESULTS.json) contains the actual checks, per-signal counts, measured visibility timing, hashes and cleanup state. It is the authoritative run result. Counts use data points rather than metric names; measurement windows distinguish deliberate late arrival, missing data and cumulative metric exports during shutdown.

Gate A interoperability is PASS for these controlled SDK, broker, chain, precision, security, partial-admission and observation-quality checks. This does not establish production throughput, durable replay, exactly-once delivery, host-failure isolation or business-effect verification. Other SDKs/languages, every metric family, SDK binary encoding and gRPC are outside this HTTP/JSON proof. The store remains bounded process memory. [Broker validation](BROKER_OTLP_VALIDATION.md) preserves the separate request/reply/provider-result proof and runtime failure checks.

## Reproduce

Use the existing builds and dependencies of both repositories. Set MCP_OTEL_GATEWAY_ROOT and MCP_OTEL_BROKER_ROOT when they are not the current gateway and its sibling broker. MCP_OTEL_SDK_ROOT must point to a standalone directory containing the pinned packages above. The validator does not install dependencies itself.

To recreate the isolated SDK environment from the evidence snapshots, installation remains subject to your environment's approval rules:

```powershell
$env:MCP_OTEL_SDK_ROOT = Join-Path $env:TEMP "cyan-otel-sdk-validation"
New-Item -ItemType Directory -Force $env:MCP_OTEL_SDK_ROOT | Out-Null
Copy-Item docs/integrations/OFFICIAL_SDK_PACKAGE.json (Join-Path $env:MCP_OTEL_SDK_ROOT "package.json")
Copy-Item docs/integrations/OFFICIAL_SDK_PACKAGE_LOCK.json (Join-Path $env:MCP_OTEL_SDK_ROOT "package-lock.json")
npm ci --prefix $env:MCP_OTEL_SDK_ROOT --ignore-scripts --no-audit --no-fund --registry=https://registry.npmjs.org
$env:MCP_OTEL_VALIDATION_DIR = Join-Path $env:TEMP "mcp-otel-validation"
node scripts/validate-official-sdk.mjs
```

The [runner](../../scripts/validate-official-sdk.mjs) uses dedicated ephemeral loopback ports and closes its fixtures. Existing brokers on ports 3000/3001 are not contacted. Sensitive sentinels and raw wire payloads are not retained in the report.

## Official references

- [OpenTelemetry JavaScript repository](https://github.com/open-telemetry/opentelemetry-js).
- [JavaScript exporter documentation](https://opentelemetry.io/docs/languages/js/exporters/).
- [SDK trace 3.1.2 registry metadata](https://registry.npmjs.org/@opentelemetry%2Fsdk-trace/3.1.2).
- [Trace HTTP JSON exporter source](https://github.com/open-telemetry/opentelemetry-js/blob/v3.1.2/experimental/packages/exporter-trace-otlp-http/src/platform/node/OTLPTraceExporter.ts).
- [Metric HTTP JSON exporter source](https://github.com/open-telemetry/opentelemetry-js/blob/v3.1.2/experimental/packages/opentelemetry-exporter-metrics-otlp-http/src/platform/node/OTLPMetricExporter.ts).
- [Log HTTP JSON exporter source](https://github.com/open-telemetry/opentelemetry-js/blob/v3.1.2/experimental/packages/exporter-logs-otlp-http/src/platform/node/OTLPLogExporter.ts).
