# Metric projections through MCP History

Direction confirmed by the user on 2026-12-12: reuse mcp-history for metric curves. M3 durable admission does not yet publish these projections or implement a graphing interface.

| Service                     | Role                                                                              |
| --------------------------- | --------------------------------------------------------------------------------- |
| MCP Persistence with SQLite | Durable normalized OTLP records, exact timestamps, indexed trace/signal queries   |
| MCP Cache                   | Bounded, disposable immutable-record reads after primary metadata validation      |
| MCP History                 | Future numerical series, time windows and curve-friendly processed/columnar reads |

The inspected repository is mcp-history at e20d579c69acb687a071bac3bd6ce4cc8adb87ef. Its existing [IHistoryStore](https://github.com/pandaGaume/mcp-history/blob/e20d579c69acb687a071bac3bd6ce4cc8adb87ef/packages/mcp-history/src/contract/history.store.ts), [types](https://github.com/pandaGaume/mcp-history/blob/e20d579c69acb687a071bac3bd6ce4cc8adb87ef/packages/mcp-history/src/contract/history.types.ts) and [SQLite backend](https://github.com/pandaGaume/mcp-history/blob/e20d579c69acb687a071bac3bd6ce4cc8adb87ef/packages/mcp-history-sqlite/src/sqlite.history.store.ts) provide the intended reuse points. This is source inspection, not a live History integration result.

The proposed projection should use HistorySlotStore/history.append in batches and read_raw/read_processed with bounded pages or columns. Series identity must include tenant, authenticated source, service/instance, scope, metric name, unit, kind, temporality and canonical point attributes. Keep a mapping/version and a primary-record reference so projections can be audited and rebuilt. Cache and projection failure must not undo the primary commit. Authorization remains broker controlled per UNS series.

The current History sample axis normalizes to epoch milliseconds. Append deduplicates (id,time,receivedTimestamp). Two distinct nanosecond OTLP records can therefore collide if mapped naively into the same series/millisecond/reception. Define and test an explicit downsampling/collision policy, or extend that service contract, before claiming a lossless raw-series projection. Do not fabricate timestamps to avoid a collision. Persistence remains the source for exact originals.

| Metric kind                     | Required projection semantics                                                                                                |
| ------------------------------- | ---------------------------------------------------------------------------------------------------------------------------- |
| Gauge                           | Preserve observed value, unit, quality and missing samples; no invented zero fill                                            |
| Cumulative sum                  | Keep instance identity, start time, monotonicity and resets; do not sum cumulative samples as interval work                  |
| Delta sum                       | Preserve each measured interval and gaps; rate conversion requires the actual interval                                       |
| Histogram/exponential histogram | Preserve count, sum and bucket schema; combine only compatible intervals/boundaries before computing distribution statistics |
| Summary                         | Preserve reported quantiles without pretending they are mergeable histogram buckets                                          |

Admission evidence, observed metric values, derived curves and execution/business outcomes remain distinct. A History curve is a projection of observations, not proof that all activity was observed. This work remains a later explicitly scoped implementation after the M3 restart/storage proof.
