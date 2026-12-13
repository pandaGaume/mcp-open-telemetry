# SQL collections validation

This change extends the existing persistent telemetry adapter to configured PostgreSQL/MySQL collection targets. It preserves the original [M3 SQLite proof](M3_PERSISTENT_STORAGE_VALIDATION.md). Results below must be updated from actual execution before claiming end-to-end success.

The new runner lives in the Persistence working branch under `scripts/sql-telemetry/`. CI checks out pinned Gateway, Cyan Protobuf and Cache source revisions. It installs only the Gateway dependencies already locked in its checkout, with `npm ci --ignore-scripts`, under the user's explicit CI-only approval. No local package or driver installation is required.

For each real SQL engine, the proof uses a real authenticated broker and Vault, a separate Persistence provider process, the actual Gateway CLI and a separate existing Cache process. It ingests controlled official OTLP/JSON logs, metrics and traces for two tenants. These are interoperability fixtures, not newly captured native Claude/Codex sessions.

Assertions cover exact records, IDs, canonical hashes and uint64 nanoseconds after forced process stop and cold-cache restart, tenant isolation with a warm cache, unusable old Gateway cursors, Cache outage fallback and primary failure without an optimistic ingestion ACK. In GitHub Actions only, the runner can restart the exact SQL service container owned by the job and compare its start timestamp before testing actual collection reads again. It never starts Docker or touches the shared local MySQL service.

An ingestion ACK establishes committed storage admission. MCP response and observed execution/business result remain separate evidence. Process/container recovery with preserved data does not prove host-loss, disk-loss, failover or arbitrary power-loss durability. SQL durability remains `server-configured`.

Execution status: pending the SQL working-branch CI run. The report artifact is `sql-telemetry-results`; runtime hashes and cleanup are recorded per engine. Missing SQL fixtures or compiled runtimes fail the required CI proof instead of passing as skipped.
