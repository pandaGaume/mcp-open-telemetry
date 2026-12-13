# Persistent telemetry with Persistence and Cache

M3 adds an opt-in durable adapter behind ITelemetryStore for personal and small-organization deployments. SQLite, PostgreSQL or MySQL stays behind the existing MCP Persistence service. SQL collections require Persistence 0.6.0 or later with the extension explicitly enabled; Persistence 0.5.0 alone cannot provide them. The gateway uses standard MCP clients and opens no database itself. MCP Cache accelerates immutable record reads. [Configuration example](../../configs/persistent.example.json).

This requires mcp-persistence 0.4.0 or a compatible later build with indexed collections. The older published 0.3.0 artifact lacks this capability and cannot acquire it from configuration alone. The gateway verifies primary read access, durable collection capabilities and compatible limits before binding its receiver. Write authorization is exercised on append; broker publication connects asynchronously and can still fail after receiver startup. It never silently selects memory after a durable-mode failure.

## Data path and acknowledgement

```text
OTLP JSON / Protobuf
  -> authentication and privacy
  -> normalized immutable records and typed indexes
  -> MCP Persistence collection batch
  -> primary transaction: data, indexes, counters and idempotence receipt
  -> COMMIT
  -> OTLP ingestion ACK and observation availability

authorized MCP read
  -> tenant-scoped primary metadata / expiry / cursor
  -> verified immutable Cache values
  -> batch primary fetch for misses
```

The ACK attests storage admission after the primary commit. It does not attest operation success or an independently verified business effect. The cache and MCP Events journal never establish durable admission. Transport failure or timeout after submission can still leave the result indeterminate; retrying OTLP can duplicate observations. Primary RPC retries/idempotence receipts are not a universal exactly-once OTLP guarantee.

The primary stores sanitized official-shaped payloads and application-owned indexes in Persistence's own database. Nanoseconds are preserved as decimal strings; ordered keys have twenty digits so unsigned 64-bit time is not coerced into signed SQLite integers or JavaScript numbers. Persistent admission sequences and IDs retain their meaning after restart. A gateway cursor is signed for its boot, tenant, signal and query; an old gateway cursor is intentionally invalid after restart. Events replay remains volatile.

## Configure existing services

Use a dedicated authenticated broker/profile. Example ports 65001/65002 are placeholders: verify availability before use. Ports 3000/3001 belong to unrelated sessions and are not changed by the validation runner.

Start the new Persistence build with its normal provider identity and operator-owned data directory. Enable only the optional collection contract:

```powershell
$env:MCP_PERSISTENCE_COLLECTIONS_ENABLED = "1"
$env:MCP_PERSISTENCE_COLLECTIONS_RETENTION_MS = "null"
$env:MCP_PERSISTENCE_COLLECTIONS_LIMITS = '{"maxCollectionEntries":100000,"maxCollectionBytes":1073741824}'
$env:MCP_PERSISTENCE_COLLECTIONS_CARDINALITY_LIMITS = '{"serviceId":1000,"sourceKey":1000}'
```

The normal Persistence settings still provide its broker URL, resource root, provider secret and data directory. On Windows its existing explicit MCP_PERSISTENCE_ALLOW_FILE_SYNC_ONLY=1 setting is required. SQLite transactions use WAL and synchronous=FULL; the file-sync mode does not promise directory-entry synchronization or survival of an arbitrary power failure. Collections must be explicitly enabled to upgrade schema 2 to schema 3. Back up the entire stopped data directory before upgrade; an older binary cannot read schema 3.

Publish an existing cache.v1 MemoryCacheStore or another compatible cache backend. Set its maximum entries, value bytes and TTL explicitly. The initial profile needs no Redis. Cache data may be lost at any time: missing, evicted, corrupt, expired or unavailable values become primary reads. Cached identity and payload hash must match primary metadata; cache values never confer authorization. A cache outage does not cancel a committed write. Statistics expose hits, misses and errors separately.

The gateway receives three distinct kinds of credentials: OTLP ingestion, provider publication and service-to-service MCP clients. Configure the environment variables named in the example through your existing secret mechanism. Backend tokens are private to the gateway and must not be handed to data readers. Normal mode requires bearer configuration; remote service MCP endpoints require HTTPS. The CLI reports the actual store and its acknowledgement policy after successful initialization.

## PostgreSQL and MySQL targets

Persistence 0.6.0 implements the same indexed-collection contract on PostgreSQL and MySQL. Enable collections with the operator settings above and declare the allowlisted SQL endpoint/database through Persistence, using Vault credential references. No SQL driver, DSN or database password is added to the gateway. See [the SQL configuration example](../../configs/persistent.sql.example.json).

Set `storage.persistence.databaseId` to the registered alias, for example `archive`. Omit it to use the slot's native target. An explicit `default` also selects that native target. Initialization discovers its canonical alias and required operation support, then sends that target on every collection RPC. A mismatched or unsupported target refuses startup. Legacy SQLite 0.4 descriptors without a target remain supported when no explicit target is requested.

For a named SQL target, grant the service `persistence.read` on `<persistenceRoot>/databases/archive` and read/write on `<persistenceRoot>/databases/archive/namespaces/otel/collections/telemetry`. The service credential remains private. Cache identities include the canonical target in addition to endpoint, namespace, collection, immutable ID and payload hash.

SQL collection status reports `server-configured`; the public telemetry store reports `server` even when its MCP broker is on loopback. Acceptance follows transaction COMMIT and does not attest server fsync, replication or high availability. Use database-native backups for all primary tables, receipts and cursor keys, plus the operator registry and Vault backup procedures. A local SQLite-directory backup alone does not include SQL records.

Admission age uses the SQL server clock. Original OTLP nanoseconds remain exact strings. Reopening the gateway with an empty Cache rebuilds bounded discovery from primary groups and reads data from the same SQL target. Gateway cursors remain boot-specific. The dedicated SQL CI proof checks process and database-container restart separately; it does not establish host power-loss recovery. Read [SQL validation](../integrations/SQL_COLLECTIONS_VALIDATION.md) for results and limits.

## Authorization and limits

The gateway service principal needs ordinary MCP tools permissions and persistence.read/write on the selected collection, for example `<persistenceRoot>/namespaces/otel/collections/telemetry`. Administrative prune requires persistence.admin separately; normal ingestion does not require that grant. Cache operations need cache.read/write on /opentelemetry/records/**. Provider identities must be allowed to publish and declare their own service namespaces.

Data readers receive telemetry.read on their allowed `/tenants/<encodedTenantId>` paths, rather than the gateway's backend credentials or backend collection grants. Operational tools additionally require the existing global telemetry.operations.read grant. These guards run before every cache access. All primary data lookups and discovery groups include the trusted tenant index; descriptive resource attributes cannot choose that identity.

Persistence owns the atomic global collection row/byte quotas and distinct serviceId/sourceKey ceilings. The gateway adopts their effective values. An explicitly stricter gateway quota or a conflicting retention policy refuses initialization, so local checks do not claim a stronger multi-client guarantee than the primary. Query limits remain bounded locally and by backend page/byte limits. Ingestion uses bounded batches, without one MCP request per record or a full-history bootstrap replay.

Operational status is a cached metadata snapshot, labelled fresh or stale with its refresh time. Filtered counters describe retained data; primary lifetime counters and gateway-process rejection counters are distinct. Cache statistics are global operational diagnostics. Stored byte quotas count logical content and index accounting, not every SQLite page, WAL, filesystem or runtime allocation.

## Retention and maintenance

The initial example keeps retention null: accepted records remain until explicit administrative pruning. Reaching capacity refuses new writes without deleting existing records. A finite admission-age policy belongs to Persistence. Set the same optional retentionMs in gateway configuration if you want startup to verify that exact policy. Original OTLP timestamps do not reset admission age, and restart does not reset it either.

Finite retention excludes expired records from reads immediately. It is not physical deletion: no new periodic purge service is introduced by this adapter. Expired rows continue to consume physical collection quota until an authorized operator calls persistence.collections.prune in bounded batches. Follow hasMore with a new idempotency key for each new batch, reusing a key only when retrying the identical operation after an uncertain response. Once capacity is exhausted, ingestion can remain refused until maintenance frees space. Do not equate TTL visibility with erasure, compaction, guaranteed disk-space reclamation or legal compliance.

Stop Persistence cleanly before backup and copy its complete data directory, including SQLite/WAL state and cursor key as documented by that service. Cache contents need not be backed up. The gateway can restart with an empty cache and read the primary again. Backend unavailability produces no optimistic ingestion ACK; the receiver's /health endpoint still means receiver liveness only.

## Broker self-monitoring

The fragment contains no ingestion secret. Supply the configured source bearer to both trace and metric exports through `OTEL_EXPORTER_OTLP_HEADERS` or their explicit per-signal settings, following [the authenticated monitoring setup](BROKER_MONITORING.md). Without matching headers, the authenticated receiver refuses exports with HTTP 401.

If the observed broker also fronts the persistence and cache slots, exclude their actual slot names and the telemetry query slot from broker request tracing. The [broker fragment](../../configs/broker-self-observability.fragment.json) now excludes persistence, cache and broker-observability. Rename these entries when your endpoints use other slots. Otherwise recording the broker's own storage calls can generate more storage calls recursively.

This first profile excludes those slots completely from broker request spans. It does not measure their individual client-call latencies. Existing runtime/state diagnostics remain separate. Apply the existing [MCP Events mapping and limits](EVENTS.md) when enabling Events; durable record storage does not make the event journal durable.

## Metric curves use MCP History

The user explicitly selected mcp-history as the future temporal-series and curve service. It already provides IHistoryStore, HistorySlotStore, read_raw/read_processed/read_at_time, columnar reads and a SQLite backend. Keep the durable OTLP records in Persistence, recent immutable reads in Cache, and build rebuildable numerical projections in History when curves are implemented. No new time-series engine or chart backend is introduced here.

The inspected history.v1 axis and deduplication are millisecond based, whereas OTLP remains nanosecond based. Define a tested mapping and collision policy before enabling projections; never silently merge independent same-millisecond observations. Gauges, cumulative and delta sums, resets, units, resource/attribute identity, histogram boundaries and exemplars must retain their semantics. Generic History sum/avg is not automatically a valid counter rate or histogram percentile. Missing observations remain missing. See [the projection plan](../architecture/METRIC_HISTORY_PROJECTION.md).

The controlled restart proof and limits are recorded in [M3 validation](../integrations/M3_PERSISTENT_STORAGE_VALIDATION.md).
