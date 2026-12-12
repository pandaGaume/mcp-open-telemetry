# M3 persistent storage validation

M3 is implemented and the controlled proof passes. The gateway reuses MCP Persistence's opt-in indexed collections with SQLite and the existing cache.v1 service. The primary commit precedes ingestion acknowledgement. This is the personal/small-organization profile authorized on 2026-12-12, not an npm release or production rollout.

## Evidence and provenance

The [machine report](M3_PERSISTENT_STORAGE_RESULTS.json) records the final run, versions, selected executable/runtime hashes, pseudonymized process identities, assertions and cleanup. The [runner](../../scripts/m3/validate-m3.mjs) and [cache helper](../../scripts/m3/cache-worker.mjs) are copied byte for byte from the executed files; their hashes match the report. Persistence hashes include the new compiled collection/store/guard modules, rather than only its export barrel.

Run started: 2026-12-12T21:53:11.284Z. Finished: 2026-12-12T21:53:35.865Z. Duration: 24581 ms. Result: **18 checks PASS**. These include repeated backend readiness checks as processes restart, rather than 18 independent failure scenarios.

The inputs are synthetic official OTLP/JSON sent to the real Gateway CLI. Persistence's real CLI and SQLite database run in a separate process. A third process publishes the existing cache.v1 MemoryCacheStore. A real authenticated test broker mediates MCP and authorization. No native Claude Code/Codex model run or SDK installation was performed for this storage proof. Earlier native/SDK reports remain separate evidence.

| Verification                                                 | Result                                                                                                                                                                                                            |
| ------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Gateway `npm run check`                                      | 344 tests in 20 files; protocol generation, formatting, source/test types, build and repository checks pass                                                                                                       |
| Persistence typecheck, build, contract export and full tests | 53 pass, 6 external SQL tests skipped because their services are not configured                                                                                                                                   |
| Three signals and two tenants                                | Eight acknowledged records, including logs, metrics and traces                                                                                                                                                    |
| Abrupt stop and restart                                      | Gateway, Persistence and Cache are forcibly terminated and replaced with distinct processes, reusing the same SQLite directory and a new empty cache                                                              |
| Exact recovery                                               | All eight IDs, payload hashes and exact decimal nanoseconds match the acknowledged data; eight cold-cache misses fetch the primary records                                                                        |
| Cache behavior                                               | Four observed cache hits before restart; cache outage remains visible while four new records are durably accepted and read from the primary                                                                       |
| Tenant and cursor boundary                                   | A reader cannot read another tenant with a warm cache; page two works before restart, then that old gateway cursor is refused after restart                                                                       |
| Primary outage                                               | Controlled request receives HTTP 503 rather than optimistic HTTP 200; its disconnected-primary attempt is absent after recovery                                                                                   |
| Retention across downtime                                    | With 20-second retention and cohorts six seconds apart, four old records first recover, then become invisible after admission age expires; explicit admin prune deletes four rows while four fresh records remain |
| Privacy fixture                                              | Private body/prompt/argument sentinels are absent from returned records, logical SQLite payloads and available database/WAL bytes                                                                                 |
| Persistent broker monitoring                                 | One handshake span plus one business-call span are stored; accepted/exported stay at two over 300 ms, queue stays zero and no backend/query span appears with the actual slot exclusions                          |
| Cleanup                                                      | No owned child process, active broker request/stream or queued span remains; clients disconnect and the isolated broker stops                                                                                     |

## Reproduce with existing builds

Use Node 22.20 or a compatible version supported by Persistence, and the already-installed dependencies in the four repositories. Build the M3 gateway and indexed-collections Persistence branch first. The recorded proof used pre-release indexed-collections sources labelled 0.3.0. Their release version is 0.4.0; the older published 0.3.0 artifact lacks this extension. The report and executed scripts retain their original versions and hashes. No installation command is part of this runner.

From the gateway checkout, set the built Persistence checkout explicitly. Broker and Cache default to sibling repositories; override `MCP_OTEL_BROKER_ROOT` and `MCP_OTEL_CACHE_ROOT` when necessary.

```powershell
$env:MCP_OTEL_PERSISTENCE_ROOT = "C:\path\to\built\mcp-persistence"
$env:MCP_OTEL_VALIDATION_DIR = Join-Path (Get-Location) ".local\m3-validation"
node scripts/m3/validate-m3.mjs
```

The runner uses only its own ephemeral ports and refuses 3000/3001. Its default output also stays under ignored `.local/m3-validation`. Generated fixture profiles and databases remain local; only the redacted machine report is retained in this documentation. An optional `MCP_OTEL_CACHE_WORKER` path can select the copied helper. No running user broker, agent settings or authentication file is changed.

## Practical limits

An ingestion ACK proves primary admission, not successful tool execution or business outcome. A timeout after submission can be indeterminate; OTLP resubmission is not exactly once. Cache is disposable and every hit follows authoritative tenant-scoped metadata checks. Reads cannot use stale cached payloads to conceal an unavailable primary.

Forced process termination is not a power-loss test. On Windows the explicitly enabled file-sync mode does not promise directory-entry synchronization or arbitrary host-failure durability. The broker remains alive in the three-worker restart scenario. Throughput, multi-host failover and production stress acceptance were not established.

The example has no automatic expiry. Finite retention hides expired records but physical deletion requires bounded administrative prune; expired physical rows still consume quota until then. SQLite logical quotas do not measure all filesystem/WAL bytes. Back up the entire stopped Persistence data directory before enabling the schema 3 extension, because the older binary cannot read it.

The privacy checks cover the fixture sentinels, not encryption or complete detection of personal data. Gateway cursors are boot bound, and the MCP Events journal remains volatile. The 300 ms feedback test validates the exercised exclusion policy; it is not a long-duration stress guarantee.

MCP History remains the selected future service for metric curves. No History projection or graph UI was implemented in M3. See [the projection plan](../architecture/METRIC_HISTORY_PROJECTION.md), which keeps exact OTLP originals in Persistence and requires explicit millisecond/counter/histogram semantics.

See [deployment and service permissions](../deployment/PERSISTENT_STORAGE.md) for operational configuration, credentials, retention and tracing exclusions.
