# SQL collections validation

PostgreSQL and MySQL collection integration passes, including cold-cache recovery after forced process stop and SQL service restart. The gateway accesses both engines through MCP Persistence, without adding a SQL driver. The original [M3 SQLite proof](M3_PERSISTENT_STORAGE_VALIDATION.md) remains unchanged.

## Executed evidence

The [machine report](SQL_COLLECTIONS_RESULTS.json) is copied unchanged from artifact `sql-telemetry-results` (ID 16646702812) of the [successful private CI run](https://github.com/pandaGaume/cyan-protobuf/actions/runs/49044944645). Its archive SHA-256 was verified against GitHub: `8d6644227c1633804c42525fc98b65ac5671841d008bbaf194e4e9f4a063f1dc`.

Run: 13 December 2026, 01:20:29 to 01:20:48 Paris time (00:20 UTC). Duration: 18,774 ms. Result: **26 checks PASS**, thirteen per engine. These checks cover one controlled scenario per engine, including readiness and repeated recovery assertions; they are not 26 independent fault scenarios.

| Engine in the isolated CI | Initial records restored after restart | Cold primary reads | Total committed after Cache outage | Primary unavailable                   |
| ------------------------- | -------------------------------------- | ------------------ | ---------------------------------- | ------------------------------------- |
| PostgreSQL 17             | 8, identical IDs/hashes/nanoseconds    | 8 Cache misses     | 12                                 | HTTP 503; input absent after recovery |
| MySQL 8.0                 | 8, identical IDs/hashes/nanoseconds    | 8 Cache misses     | 12                                 | HTTP 503; input absent after recovery |

For each engine, two authenticated tenants emit two logs, one metric and one span each. The actual Gateway CLI, a SQL Persistence provider and the existing MemoryCacheStore run in separate child processes behind a real authenticated Broker and sealed Vault. These are controlled official OTLP/JSON interoperability fixtures, not newly captured native Claude/Codex sessions.

The proof verifies uint64 nanoseconds and metric integer `9007199254740993`, unchanged payload hashes and IDs, actual warm Cache hits, denied cross-tenant access with a warm Cache, privacy sentinels absent from returned records and logical SQL payloads, and an unusable old Gateway cursor after restart.

Gateway, Persistence and Cache are killed, then the job-owned SQL container restarts with its existing data. The runner verifies a changed container `StartedAt`, healthy state, distinct new process identities and an empty Cache before rereading the same records. The Broker and Vault remain alive during recovery. Cache unavailability still permits primary writes and reads; confirmed primary disconnection yields HTTP 503 without optimistic acceptance.

Cleanup: all 18 owned child processes stopped, zero child termination failures, 19 client disconnects, Broker and Vault stopped at completion.

## Source and build provenance

| Source                      | Executed revision                          |
| --------------------------- | ------------------------------------------ |
| Persistence working branch  | `5e07282e3a6704de08096699f6cc2e9aeecdc06c` |
| Gateway working branch      | `d1661adba23c0158c262e20c7364530990d3e289` |
| Cyan Protobuf source        | `a6993988e69b284104f0f747662ddb8083db0f86` |
| Existing Cache source       | `e8c43cb0a1b7bc55fcba18687dab6f59e089d4f9` |
| Private validation workflow | `fa6763a47156769bbffc13c0114cbc63e48219a2` |

The [runner and workers](https://github.com/pandaGaume/mcp-persistence/tree/5e07282e3a6704de08096699f6cc2e9aeecdc06c/scripts/sql-telemetry) remain in Persistence. The report records their hashes, compiled SQL implementations, Gateway runtime chunks, Cache implementation and peer versions. Runtime labels still say Persistence 0.5.0 because this branch has not been released; the published 0.5.0 package does not implement SQL collections. Node was v22.23.5, Gateway Core 1.6.0/provider 0.6.0 and Broker 1.16.0.

Cyan Protobuf is private, so integration runs in its own CI without adding cross-repository secrets or copying private source into a public repository. Only locked Persistence and Gateway dependencies are installed with `npm ci --ignore-scripts`. Protobuf compiles with the Gateway TypeScript compiler. No Cache/Cyan installation, Python installation or local package installation is performed for this proof.

| Verification             | Actual result                                                                                                                           |
| ------------------------ | --------------------------------------------------------------------------------------------------------------------------------------- |
| Persistence public CI    | [120 tests PASS](https://github.com/pandaGaume/mcp-persistence/actions/runs/49044765753), including both real SQL engines               |
| Private integration CI   | 120 Persistence tests PASS again; 85 targeted Gateway tests PASS; typecheck, generated protocol check, build and repository checks PASS |
| Gateway local full check | 367 tests in 20 files PASS; format, typecheck, protocol generation, build and repository checks PASS                                    |
| SQL end to end           | 26 checks PASS across PostgreSQL/MySQL; required mode cannot pass with missing SQL fixtures or builds                                   |

The targeted Gateway CI suites cover persistent storage, persistent configuration, Cache and initialization. The full local suite additionally uses existing Google Protobuf Python oracles; no new Python dependency was installed in SQL CI.

## Guarantee boundaries

An ingestion ACK establishes committed storage admission. MCP response and observed execution/business result remain separate evidence. SQL status remains `server-configured`; this test does not establish server fsync settings, host power-loss, disk-loss, failover, backup restoration or production throughput. Broker/Vault restart and native agent capture are outside this storage proof.

The record store is durable; the Cache, Gateway cursors and MCP Events replay journal remain volatile. Retention/physical pruning and SQL collection quota/profile/cursor behavior are covered by the real-engine conformance tests. Logical expiry is not a legal-erasure guarantee.
