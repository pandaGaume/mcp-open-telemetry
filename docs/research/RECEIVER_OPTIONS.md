# Receiver implementation decision

M0 decision, 2026-12-10: implement a small Node.js OTLP/HTTP receiver using cyan-protobuf with bindings derived from official opentelemetry-proto v1.12.0 schemas. Keep a standard OTLP ingress so a Collector can forward to the same receiver later.

## Alternatives examined

| Option                             | Reuse and dependencies                                     | Compliance and maintenance                                                                         | Deployment decision                                       |
| ---------------------------------- | ---------------------------------------------------------- | -------------------------------------------------------------------------------------------------- | --------------------------------------------------------- |
| Embedded Node HTTP + cyan-protobuf | Existing exact wire primitives; no new Protobuf runtime    | Project owns official-schema bindings, HTTP admission and compliance tests                         | Selected for M1                                           |
| Official Collector                 | Maintained OTLP HTTP/gRPC receiver, established processors | Lower protocol implementation burden; extra server process/configuration                           | Optional server deployment after the first gate           |
| Official JavaScript SDK packages   | Exporter serializers and instrumentation APIs              | SDK export serializers are not a complete generic ingestion server API                             | Reference and conventional emitter test, not the receiver |
| otel-interceptor                   | Bun, Hono, protobufjs, gRPC and NDJSON                     | Its HTTP handler returns text errors rather than the required Status message in inspected branches | Reference only                                            |
| otlp-mcp                           | Go server, gRPC receiver and in-memory buffers             | Reusable deployment concept; not a Cyan TypeScript library                                         | Reference only                                            |
| Grafana MCP / SigNoz MCP           | Existing backend query connectors                          | Requires their separate storage platforms                                                          | Evaluate future optional backends independently           |

Sources: [Collector receiver](https://github.com/open-telemetry/opentelemetry-collector/blob/main/receiver/otlpreceiver/README.md), [JS transformer exports](https://github.com/open-telemetry/opentelemetry-js/blob/main/experimental/packages/otlp-transformer/src/index.ts), [otel-interceptor HTTP](https://github.com/context-labs/otel-interceptor/blob/main/src/http.ts), [otel-interceptor Protobuf](https://github.com/context-labs/otel-interceptor/blob/main/src/protobuf.ts), [otlp-mcp](https://github.com/tobert/otlp-mcp), [Grafana MCP](https://github.com/grafana/mcp-grafana), [SigNoz MCP](https://github.com/SigNoz/signoz-mcp-server).

External implementation inspections used their main branches on the audit date and are comparative observations, not pinned dependencies. No code from these alternatives has been copied.

## Official schemas

Vendor, with upstream license and checksums, these files at commit `ecc4a208ffff407fe3d29740ae7cc7f998e4a9d0`:

- opentelemetry/proto/common/v1/common.proto
- opentelemetry/proto/resource/v1/resource.proto
- opentelemetry/proto/logs/v1/logs.proto
- opentelemetry/proto/metrics/v1/metrics.proto
- opentelemetry/proto/trace/v1/trace.proto
- opentelemetry/proto/collector/logs/v1/logs_service.proto
- opentelemetry/proto/collector/metrics/v1/metrics_service.proto
- opentelemetry/proto/collector/trace/v1/trace_service.proto

Use the official google.rpc.Status error definition and its dependencies as needed. Record its provenance separately. Schema vendoring and binding generation are M1 work, not completed by this M0 report.

The library must remain unchanged: code generation belongs in this project, not inside cyan-protobuf. If a limited build-time generator is used, reject unsupported grammar and compare generated messages against an independent official runtime. Python Protobuf 4.25.8 is available, but protoc and grpc_tools are absent. Do not install either without approval.

## HTTP contract

The baseline is [OTLP 1.12.0](https://opentelemetry.io/docs/specs/otlp/), for all three signals:

- POST /v1/logs, /v1/metrics and /v1/traces.
- Protobuf requests and responses with application/x-protobuf.
- Uncompressed and gzip requests, bounded before and after decompression.
- Full success: 200 and the signal's ExportResponse, without partial_success.
- Partial success: 200 with a rejected-record count and explanation. Clients must not retry the partial response.
- Error: appropriate 4xx/5xx and an official google.rpc.Status message rather than an arbitrary REST object.
- Retryable HTTP codes in this version: 408, 429, 502, 503 and 504. Respect Retry-After when supplied.
- Invalid payloads and permanent rejection must not be presented as transient overload.
- Preserve exact uint64/fixed64 timestamps and resource/scope context.

Add explicit tests for empty requests, malformed encodings, packed and unpacked fields, oneof replacement and message merging, invalid UTF-8, concurrent exports, aborted requests, timeout, compressed limits, unknown fields and response decode interoperability.

## OTLP/JSON compatibility

The existing broker exporter produces traces with application/json. Supporting its current export requires standards-compliant OTLP/JSON or a Collector conversion deployment. Plan OTLP/JSON before M4; do not call a proprietary JSON structure OTLP.

The JSON implementation must follow OTLP-specific rules for hex trace/span IDs, numeric enums, lowerCamelCase keys and lossless 64-bit values. The binary and JSON forms must converge on the same official message model.

## Acknowledgement and storage

M1 acknowledges only a completed bounded in-memory append and states that storage is non-durable. There is no durable queue and no survival guarantee after restart. A failed append must not be acknowledged as accepted. Saturation is visible through rejection/drop counters, never unlimited buffering.

Do not claim exactly-once ingestion. OTLP retries may duplicate logs and metric points. Reliable span identifiers permit limited deduplication, but do not imply end-to-end deduplication for all signals.
