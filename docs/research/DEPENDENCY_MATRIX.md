# Dependency matrix

Updated 2026-12-10 for the implemented M1 prototype. Versions below were read from this checkout's installed `package-lock.json`, not inferred from manifest ranges.

## Installed packages

The user selected npm for every package except Cyan Protobuf, which is linked locally. Package name: `@cyanmycelium/mcp-open-telemetry`.

| Component                         | Resolved version | Source/license                               | Role                                                   |
| --------------------------------- | ---------------- | -------------------------------------------- | ------------------------------------------------------ |
| @cyanmycelium/mcp-core            | 1.6.0            | npm, Apache-2.0                              | MCP server, behavior, adapters, tools and resources    |
| @cyanmycelium/mcp-broker-provider | 0.6.0            | npm, Apache-2.0                              | Provider transport and broker authorization client     |
| @cyanmycelium/protobuf            | 0.1.0            | Local cyan-protobuf, existing source license | Lossless binary wire reader/writer                     |
| @cyanmycelium/mcp-broker          | 1.16.0           | npm, Apache-2.0                              | Development-only real-broker test infrastructure       |
| TypeScript                        | 5.9.3            | npm, Apache-2.0                              | Strict source and test typechecking                    |
| @types/node                       | 22.20.8          | npm, MIT                                     | Node 22 types                                          |
| tsup                              | 8.5.1            | npm, MIT                                     | ESM and declaration build                              |
| Vitest                            | 4.1.12           | npm, MIT                                     | Protocol, receiver, storage, security and broker tests |
| Prettier                          | 3.10.2           | npm, MIT                                     | Repository formatting                                  |

Runtime and development dependencies are separated in `package.json`. Compatible manifest ranges remain distinct from the resolved lockfile versions. Node 22.20.0 and npm 10.9.3 were already installed; no tool upgrade was required.

Dependency installation was approved and completed. `package-lock.json` exists as a repository file; this statement does not imply a Git commit or remote push. The local `.npmrc` sets `legacy-peer-deps=true` to avoid the npm 10 optional-peer resolver crash observed during installation. A future fresh install must account for that peer-resolution choice and the separate local Protobuf checkout.

No Redis, SQLite, new database driver, additional Protobuf runtime, OpenTelemetry SDK or native workstation binary was added for this receiver.

## Local Cyan Protobuf

The runtime dependency is:

```json
{
    "@cyanmycelium/protobuf": "file:../cyan-protobuf/packages/protobuf"
}
```

Audited source commit: `a6993988e69b284104f0f747662ddb8083db0f86`. Its existing build, wire tests and Python Protobuf interoperability were inspected during M0. The installed local dependency requires its built output.

The gateway uses its bigint scalar methods, bounded submessage readers, packed scalar support and explicit wire errors. Official telemetry schemas remain authoritative. No protobufjs, long, @bufbuild/protobuf, protoc download or new Protobuf runtime was installed for M1.

The source package is still private. This gateway does not change its license or publication status. See [third-party notices](../../THIRD_PARTY_NOTICES.md).

## Protocol provenance

| Reference                   | Pinned version                                        | Source                                                                                        |
| --------------------------- | ----------------------------------------------------- | --------------------------------------------------------------------------------------------- |
| OTLP / opentelemetry-proto  | v1.12.0, `ecc4a208ffff407fe3d29740ae7cc7f998e4a9d0`   | [Release](https://github.com/open-telemetry/opentelemetry-proto/releases/tag/v1.12.0)         |
| OpenTelemetry specification | v1.63.0                                               | [Release](https://github.com/open-telemetry/opentelemetry-specification/releases/tag/v1.63.0) |
| Semantic conventions        | v1.45.0, `fb30ca17193b551473b1f43c315482918ab6987c`   | [Release](https://github.com/open-telemetry/semantic-conventions/releases/tag/v1.45.0)        |
| GenAI semantic conventions  | v0.1.0, `d0e74ba6c48bcc4ded473b1828a8212f06b23753`    | [Release](https://github.com/open-telemetry/semantic-conventions-genai/releases/tag/v0.1.0)   |
| OpenTelemetry JavaScript    | v3.1.2, `612ab77be06833732005165ed9184329dbfec6cd`    | [Release](https://github.com/open-telemetry/opentelemetry-js/releases/tag/v3.1.2)             |
| Collector                   | v0.167.0, stable modules v1.73.0                      | [Release](https://github.com/open-telemetry/opentelemetry-collector/releases/tag/v0.167.0)    |
| MCP                         | 2026-07-28, with supported legacy initialize fallback | [Specification](https://modelcontextprotocol.io/specification/2026-07-28)                     |

Pinned schema files and source SHA-256 hashes are in `proto/manifest.json`. Google RPC Status definitions and their Any dependency also have recorded source/license provenance. See [protocol sources](../../proto/README.md).

The offline `scripts/generate-proto.mjs` verifies source hashes and generates interfaces/descriptors for all pinned logs, metrics and traces messages. It supports the grammar of these pinned files and rejects unsupported schema declarations. It is not a general-purpose replacement for a Protobuf compiler.

Protocol tests compare binary decoding and encoding with the independently implemented existing Google Python Protobuf runtime. The oracle shares the pinned schema descriptors, so it checks wire interoperability rather than independently proving schema extraction. Generation checks source hashes separately. Neither check establishes live agent connectivity.

GenAI conventions supply a versioned vocabulary. The generic receiver does not impose an unversioned provider-specific interpretation.

## Existing services reserved for later integration

| Service         | Audited local version | Appropriate role and prerequisite                                                          |
| --------------- | --------------------- | ------------------------------------------------------------------------------------------ |
| mcp-history     | 0.1.0                 | Batch history, subject to millisecond precision, deduplication collision and indexing gaps |
| mcp-cache       | 0.1.0                 | Latest projections and TTL-backed presence through its existing contract                   |
| mcp-persistence | 0.3.0                 | Durable configuration, dataset metadata and binary artifacts                               |
| mcp-vault       | 0.1.0                 | Server-side ingestion secrets and credential workflows                                     |
| mcp-uns         | 0.1.0                 | Optional addressing and existing broker access guard conventions                           |

These service integrations were not added as runtime storage adapters in M1. Presence of their source repositories does not establish a running or compatible backend. Compare their verified contracts with a maintained observability backend before choosing durable storage. See [Telemetry stores](../architecture/TELEMETRY_STORES.md) and [architectural gaps](ARCHITECTURAL_GAPS.md).

The prior implementation `tobert/otlp-mcp` was read at commit `0498ed0c6abb1f1cb54cf698c921082b5c826c9f`. It is a design/test reference, not an installed dependency.

## Verification and release

Use `npm run check` for generation, formatting, strict source/test typechecking, tests, build and repository checks. `npm run pack:check` is a dry-run package inspection. No command silently installs unavailable tooling.

Additional installations/updates require explicit approval under AGENTS.md. The gateway package remains private; no npm publication, public release, Git commit or remote push is implied. Publishing the gateway and publishing Cyan Protobuf are separate actions requiring explicit authorization.
