# Third-party notices

## MCP Broker Family branding

`docs/assets/mcp-broker-family.png` is reused unchanged from the local `pandaGaume/mcp-cache` repository, commit `e8c43cb0a1b7bc55fcba18687dab6f59e089d4f9`. That repository declares Apache-2.0.

`docs/assets/logo.png` is an imagegen variant of the mcp-cache mascot created for this repository at the user's request. Its source reference and generation prompt are documented in `docs/assets/README.md`.

## Cyan Protobuf

The dependency `@cyanmycelium/protobuf` is sourced from `../cyan-protobuf/packages/protobuf`, version 0.1.0, audited commit `a6993988e69b284104f0f747662ddb8083db0f86`.

It remains `private: true`, with manifest license `SEE LICENSE IN LICENSE`. Its existing LICENSE records the source's BSL terms. This repository does not replace those terms, copy its implementation, remove its private flag or authorize its publication.

Local reuse is requested by the user. Independent publication of that dependency remains subject to the human rights/license confirmation documented in its own README, AGENTS.md and extraction audit.

## OpenTelemetry schemas

The project vendors official opentelemetry-proto v1.12.0 schemas at commit `ecc4a208ffff407fe3d29740ae7cc7f998e4a9d0`, retaining upstream license notices. Google RPC and Protobuf dependencies retain their respective notices under proto/. Checksums and source provenance are recorded in proto/manifest.json. TypeScript interfaces and descriptors are generated locally from these pinned definitions.
