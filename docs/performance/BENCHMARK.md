# Controlled HTTP receiver benchmark

Recorded at 2026-12-10T17:31:14.161Z. These are synthetic log emitters, not Claude Code or Codex sessions. This run does not satisfy native-agent live validation or establish durable storage.

## Measured result

The receiver acknowledged 20,000 of 20,000 log records in 3.040 seconds: **6,578.66 accepted records/second**. The initial 1,000-record/second target was met in this short controlled run. All recorded admission and accounting invariants passed.

| Scenario                 | Sent records | Acknowledged | Permanent rejections | Retryable unacknowledged | Accepted records/s | HTTP p50 ms | HTTP p95 ms |
| ------------------------ | -----------: | -----------: | -------------------: | -----------------------: | -----------------: | ----------: | ----------: |
| throughput               |        20000 |        20000 |                    0 |                        0 |            6578.66 |      137.65 |     282.302 |
| record-capacity-overload |         2400 |          100 |                   20 |                     2280 |             470.41 |     102.622 |     114.021 |
| byte-capacity-overload   |          200 |            5 |                    5 |                      190 |              88.21 |       51.54 |      52.721 |
| concurrency-overload     |           20 |            4 |                    0 |                       16 |             135.66 |      25.109 |      28.656 |

HTTP latency covers request start through the complete response, including local transport. It is not source event-to-export latency. Throughput-case pipeline p50/p95 were 5.252/14.144 ms. Encoding occurs before the timed load. Each source sends one batch at a time; the aggregate concurrency is 20. This is a saturated closed-loop capacity probe, not a paced arrival-rate or long-duration soak test.

## Workload and environment

- 20 separately authenticated synthetic sources and service instances, all within a synthetic benchmark tenant.
- Separate 1,000-record warmup with its own store, followed by 400 requests containing 50 logs each, totaling 20,000 measured logs.
- Incoming batch sizes 7707-7708 bytes. Each log includes a nanosecond timestamp, event name, body and a 32-byte attribute. Default privacy processing removes log bodies before storage.
- Main store limits: 50,000 records and 32 MiB; receiver admission limit: 32 simultaneous requests. No automatic retries are performed by the benchmark client.
- v22.20.0, win32/x64, 10.0.26300; 16 logical CPUs, Intel(R) Core(TM) Ultra 7 255H; 63.5 GiB system memory.
- The emitter and receiver share one Node process on a shared workstation. No external SDK or new package installation is used. Only log throughput is measured.

## Bounded overload

The 100-record scenario retained 100 records and 83572 bytes. It returned {"200":2,"503":38} HTTP responses; partial successes report permanent record rejection, and full capacity rejection returns retryable HTTP 503.

The larger-payload scenario uses 2,048-byte attributes and a 16 KiB store limit. It retained 5 records using 14250 bytes, within both its byte and 100-record limits. Record-size and capacity refusals are represented in the HTTP accounting.

The concurrency probe deliberately holds admitted ingestion calls while 20 clients send requests. With a limit of 4, the observed peak was 4; 16 records received retryable refusal. Requests finish with no outstanding admissions. Every attempted record across these scenarios is classified as acknowledged, permanently rejected, retryable unacknowledged, or transport-unknown. Transport-unknown records: 0.

Receiver record-rejection counters cover decoded records. Admission refusals before decoding are counted as HTTP refusals; the benchmark client accounts for their known batch record counts separately.

## Memory and MCP sample

For the main workload, shared-process RSS delta was 85.85 MiB and heap delta 72.43 MiB; sampled RSS/heap peaks were 163.43/91.87 MiB. These include client payloads, HTTP clients, decoded batches and runtime allocation. They are noisy process observations, not the store's configured byte accounting or proof of a fixed RSS ceiling. The store's retained serialized-record size was 16784894 bytes.

After the timed load, an MCP query through Core's loopback transport retrieved 3 records in 8.362 ms. Tenant/source identities and string timestamps were verified. This is an MCP API sample, not a network-broker or native-agent latency measurement.

## Reproduction and limits

After an approved dependency installation and a successful build, run:

```powershell
npm run build
node --expose-gc scripts/benchmark.mjs
```

The script writes this report and [results.json](results.json), which includes exact configuration, response counts, operational counters, memory samples, environment and SHA-256 hashes of the built JavaScript. The source is an uncommitted local working tree without a verified commit ID. Built artifacts changed during this run: false. Metrics/traces performance, long-duration stability, remote TLS transport, external storage and native exporter coverage remain unmeasured. No exactly-once or durability guarantee is claimed.
