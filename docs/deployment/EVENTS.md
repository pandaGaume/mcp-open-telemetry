# Permanent MCP Events Beta publication

The gateway publishes `io.modelcontextprotocol/events` on its broker slot by default. This implements the user-approved Beta integration using the installed Core API. It does not start a second daemon or install another runtime.

The named event is `telemetry.observations.available`. It reports that accepted telemetry can be queried for the authenticated tenant. The payload retains `agentState: "unknown"`: ingestion alone does not establish that an agent is running, waiting, finished or offline. Original native lifecycle evidence remains available through the existing guarded telemetry tools.

## Enable and consume

Both example gateway configurations explicitly enable Events:

```json
{
    "events": {
        "enabled": true
    }
}
```

Set `events.enabled` to false to opt out. Broker publication is required; a standalone receiver creates no event publisher. Legacy MCP clients keep the existing tools, while protocol 2026-07-28 clients discover Events with `server/discover` and `events/list`.

A service in another slot opens its own authenticated MCP client to the telemetry slot. It consumes `events/stream`, receiving `notifications/events/event`, and applies its own policy before republishing any observations. An authenticated consumer hosted with the broker uses the same Streamable HTTP endpoint. The reserved `_broker` slot remains broker introspection.

For a race-aware initial snapshot:

1. Poll the named event with `{ "tenantId": "your-tenant" }` and a null cursor to obtain the current checkpoint.
2. Fetch the authorized telemetry snapshot using the existing query tools.
3. Open an event stream from that checkpoint. On an occurrence, refresh the relevant bounded query.
4. On `truncated: true`, refresh the snapshot because retained events were lost. A cursor rejected with `data.resetRequired: true` requires a fresh bootstrap rather than repeated retries with the old cursor.

The installed `McpEventsClient` reconnects after normal stream completion using its last received cursor. The gateway deliberately uses finite renewable leases and output budgets, so a permanent feed consists of bounded streams. Refusal or authorization termination is final; a client must regain rights before subscribing again. Network/provider failures require the consuming service's retry policy.

## Broker rights and the 1.16 compatibility fix

Two independent grants are required: the broker's `mcp.events.read` on the slot's configured policy resource, and `telemetry.read` on `/tenants/<encodedTenantId>`. Tenant arguments only select data. The source checks the actual pending broker caller reference, never a caller identity supplied in a request body or telemetry attribute.

**Broker 1.16.0 requires the notification mapping below.** Its built-in resolver originally checked the opening Events request but omitted the Events notification methods. A compiled policy could therefore revoke only the slot grant while an existing stream continued forwarding. The sibling broker source now contains the resolver fix and a real open-stream revocation regression test. The installed npm artifact was not changed or published.

Until that fix is released and installed separately, merge `auth.methodCapabilities` from [broker.events.fragment.json](../../configs/broker.events.fragment.json) into the broker's existing security configuration. It is an additive fragment, not a replacement authentication file:

```json
{
    "auth": {
        "methodCapabilities": {
            "notifications/events/active": "mcp.events.read",
            "notifications/events/event": "mcp.events.read",
            "notifications/events/heartbeat": "mcp.events.read",
            "notifications/events/error": "mcp.events.read",
            "notifications/events/terminated": "mcp.events.read"
        }
    }
}
```

This mapping is under `auth`, not `authorization`, and does not grant any permission. Preserve the deployment's existing validators, identities and policy. Query the running broker's guide for its effective slot resource. Do not copy test identities or tokens into production.

The gateway reauthorizes before every notification and also checks idle streams, by default every second. Authorization has a two-second deadline and fails closed on denial, timeout or transport failure. A noncooperative authorization operation continues occupying its concurrency reservation until it actually settles, even if its client request has timed out. This prevents a sequence of timeouts from creating unbounded pending work.

Removing tenant rights ends the source stream. Removing only the slot right is enforced by the corrected broker resolver or the compatibility mapping; no later payload is forwarded, and the bounded source lease releases its remaining resources. Data already transmitted cannot be recalled.

## Tenant cursors and retention

Each tenant has its own existing Core `McpEventLog`, local sequence and random epoch. Cursor tokens are AES-256-GCM encrypted and authenticated, binding the process epoch, tenant, event name, tenant epoch and local position. They do not expose a shared global head or another tenant's position. Event identifiers are unique across tenant epochs.

Foreign-tenant, modified and future-position cursors are rejected. The default encryption key lives only for the gateway instance: tokens from a previous gateway process return invalid parameters with `resetRequired: true`. This is explicit resynchronization, not durable replay or proof that a token was authentic before the restart. Within an instance, a tenant epoch change produces a gap-aware reset.

Broker reconnection replaces the transport and extension, while keeping the service-owned journal and cursor key. Existing streams stop during replacement; consumers resubscribe according to their retry policy. Journal eviction or gateway restart requires snapshot recovery as described above.

The journal bounds tenant count, events per tenant, encoded retained bytes, retention time and pending coalesced signals. Reads can admit an empty namespace only within capacity and cannot evict published data. Trusted ingestion can evict an empty namespace first, then an older tenant if required. Because the installed Core log cannot physically prune an old prefix, time/byte eviction rotates the whole tenant journal and notifies its active streams. No other tenant's record is returned.

## Slow consumers and finite resource use

The publisher maintains bounded per-stream notification queues and byte counts. A queue overflow, unavailable output or exhausted budget ends that stream. Its checkpoint advances only after a notification is forwarded; an active/heartbeat cursor cannot acknowledge an unseen backlog. Consumers can resume retained observations, or refresh a snapshot if they fell behind retention.

Default limits:

| Setting                                       |       Default |
| --------------------------------------------- | ------------: |
| Tenant journals                               |           256 |
| Retained events per tenant                    |            64 |
| Encoded retained event bytes, global          |         8 MiB |
| Journal retention                             |     5 minutes |
| Coalescing interval                           |        100 ms |
| Payload bytes                                 |         2 KiB |
| Concurrent streams, global / per tenant       |        64 / 8 |
| Concurrent authorization operations           |           128 |
| Poll page events / bytes                      |   100 / 1 MiB |
| Pending notifications / bytes per stream      | 128 / 512 KiB |
| Notifications / notification bytes per stream |   512 / 1 MiB |
| Stream lease                                  |    30 seconds |
| Idle authorization interval / timeout         | 1 / 2 seconds |

These are producer bounds. `ctx.notify` reports that a frame was handed to the transport, not a TCP delivery acknowledgement. SSE framing, final RPC responses and broker/proxy buffers are separate. Normal HTTP connection, response-buffer and request limits remain the broker/operator's responsibility; this package does not claim end-to-end TCP backpressure detection. The slow-consumer test pauses a real HTTP response, forces a finite output-budget closure, drains it to verify bounded notification JSON and confirms a fresh consumer remains usable.

All settings are under `events` in [the configuration schema](../../configs/schema.json). `gateway.eventsStatus()` exposes journal and stream counters to trusted embedding code. The existing operational MCP statistics include them under the global `telemetry.operations.read` guard; tenant queries do not expose global counters.

## Verification

The runtime has meaningful coverage for tenant bootstrap/isolation, cryptographic cursor tampering and restart, retention and byte eviction, bounded coalescing, actual gateway publication, legacy negotiation and opt-out, periodic/per-delivery revocation, authorization deadlines, noncooperative guards, queue/byte/notification limits, safe backlog checkpoints, stopped transports and cleanup.

Integration tests replace the running broker's compiled policy engine while streams are open. This proves live authorization changes, not a configuration-file hot-reload API. A real paused `node:http` response exercises the finite output path. The sibling broker's focused test separately proves its corrected notification classification.

```sh
npm run check
```

No dependency installation is part of verification. No native model invocation is needed for these protocol/security tests. The [native Events validation](../integrations/NATIVE_EVENTS_VALIDATION.md) also verifies actual Claude and Codex exporters through the permanent runtime, a dedicated configured test broker and another published slot. The earlier [routing proof](../integrations/EVENT_ROUTING_VALIDATION.md) remains a historical synthetic transport capture; the permanent implementation is tested directly against `TelemetryGateway`.

## Protocol source

[MCP Events Beta specification](https://github.com/modelcontextprotocol/ext-events/blob/main/specification/beta/events/events.mdx). The implementation reuses Core's event logs and streaming extension, adding tenant scoping, authorization and resource bounds without proprietary MCP methods. Durable replay, webhooks and inferred agent state are not advertised.
