# SQL telemetry integration CI

The [SQL telemetry workflow](../../.github/workflows/sql-telemetry.yml) runs the complete Gateway check, the real PostgreSQL/MySQL Persistence tests and the bounded telemetry recovery proof. It moved here from the Cyan Protobuf repository on 17 December 2026, once `@cyanmycelium/protobuf` was public on npm.

## Triggers and source selection

The workflow runs on pushes to `main` and pull requests targeting `main` when the workflow, Gateway source, tests, schemas, scripts or package and build configuration change. It also supports `workflow_dispatch` from the Actions page.

| Component          | Default source                                                              |
| ------------------ | --------------------------------------------------------------------------- |
| MCP OpenTelemetry  | This workflow run's `github.sha`, including the pull-request merge revision |
| Cyan Protobuf      | npm package `@cyanmycelium/protobuf` 0.1.0, verified by SHA-512             |
| MCP Persistence    | Released tag `v0.6.0`                                                       |
| Existing MCP Cache | Commit `e8c43cb0a1b7bc55fcba18687dab6f59e089d4f9`                           |

The Gateway manifest and lockfile still link Protobuf to `../cyan-protobuf/packages/protobuf`. The job unpacks the published package at that path, so no private source is read and the manifest is unchanged. The package already contains its compiled output.

The optional dispatch input `persistence_ref` selects another tag or commit for that run. It is passed directly to a checkout action input, never interpolated into a shell command. Defaults remain pinned so changes in another repository do not silently change the tested stack. A Persistence update does not trigger this workflow automatically.

```sh
gh workflow run sql-telemetry.yml --repo pandaGaume/mcp-open-telemetry --ref main
```

To test another Persistence revision, add `-f persistence_ref=<tag-or-commit>`. The workflow file must already be on `main` for manual dispatch. No repository secret or variable is required; the database passwords in the workflow belong only to its disposable service containers.

## Verification and evidence

The job owns isolated PostgreSQL 17 and MySQL 8.0 services. It installs the locked Persistence/Gateway dependencies with `npm ci --ignore-scripts` and runs all Persistence tests, contract regeneration and the complete Gateway `npm run check`. Python 3.12 with pinned `protobuf==4.25.8` supplies the existing Google protocol oracles used by the full Gateway suite. These installations happen only in isolated CI. Local installations and package publication remain separately gated.

The required SQL runner tests two tenants and all three OTLP signals. It verifies exact IDs, hashes and nanoseconds after forced process and database-container restart with empty Cache, plus tenant isolation, Cache outage fallback and primary failure without an optimistic ingestion ACK. Missing fixtures or builds fail the required proof instead of passing as skipped.

Download artifact `sql-telemetry-results` for the sanitized machine report, runtime hashes and cleanup assertions. It contains no database credential or full telemetry payload. The Broker and Vault remain alive during the recovery phase; the proof covers restart with preserved SQL data, not host loss, failover or backup restoration.
