# Pinned protocol definitions

The OpenTelemetry files are copied from the official `opentelemetry-proto` release `v1.12.0`, commit `ecc4a208ffff407fe3d29740ae7cc7f998e4a9d0`. They cover all stable logs, metrics and traces messages, including their resource and instrumentation scope context. Profiles are outside the current project scope.

`google/rpc/status.proto` comes from `googleapis/googleapis` commit `ebd1d23ac613b177828dad42ad8dfb13ba498279`. Its `google/protobuf/any.proto` dependency comes from Protocol Buffers `v33.2`.

`manifest.json` records each exact source URL and SHA-256 checksum. Upstream license texts are retained as `OTEL-LICENSE`, `GOOGLE-RPC-LICENSE` and `PROTOBUF-LICENSE`. The definitions remain under their respective upstream licenses.

Run the dependency-free, offline generation step from the repository root:

```sh
node scripts/generate-proto.mjs
node scripts/generate-proto.mjs --check
```

The script verifies source hashes before generating all interfaces and descriptors in `src/protocol/generated/otlp.generated.ts` and `proto/descriptors.json`. It accepts the schema grammar used by these pinned files and rejects unsupported declarations. It does not fetch files, install a compiler or change `cyan-protobuf`.

The generated interfaces use official lower camel case JSON field names. Integer fields with 64 bits use decimal strings; byte fields use strings. The codec boundary uses OTLP hexadecimal identifiers for trace and span identifiers and Base64 for other bytes. Protobuf floating point special values have their standard JSON string representation.

`src/protocol/otlp.codec.ts` reads and writes binary requests using these descriptors and cyan-protobuf. The protocol tests compare both directions with the independently implemented Google Python protobuf runtime. The oracle uses the same pinned schema descriptors, so it checks wire interoperability rather than independently proving schema extraction. Generation checks source hashes and rejects unsupported schema grammar. Live agent connectivity is validated separately.
