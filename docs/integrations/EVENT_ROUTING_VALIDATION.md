# MCP Events Beta routing validation

The user selected MCP Events Beta on 2026-12-10. The validated extension is **io.modelcontextprotocol/events**, negotiated with protocol revision **2026-07-28**. Delivery uses **events/stream** and **notifications/events/event**. The application event name in this proof is **telemetry.observations.available**.

The [machine-readable routing result](event-routing-results.json) records actual protocol tests against a real authenticated broker. The source data is explicitly synthetic OTLP, separate from the [native lifecycle](LIFECYCLE_VALIDATION.md) and [native process restart](RESTART_VALIDATION.md) captures. No native agent was invoked for the routing proof.

The [permanent gateway implementation](../deployment/EVENTS.md) is now integrated and tested with tenant-isolated cursors, live authorization checks and bounded consumers. The [native Events validation](NATIVE_EVENTS_VALIDATION.md) separately proves delivery from actual Claude and Codex exporters through another published slot. This page and its JSON preserve the earlier proof-of-concept scope and limitations; they are not the current runtime configuration.

## Event type and meaning

| Layer                   | Name                             | Purpose                                                                          |
| ----------------------- | -------------------------------- | -------------------------------------------------------------------------------- |
| Extension               | io.modelcontextprotocol/events   | Negotiated MCP Events Beta capability                                            |
| Discovery               | events/list                      | Describes event names, subscription arguments, payload schema and delivery modes |
| Push subscription       | events/stream                    | Opens a response stream for a named event and authorized tenant                  |
| Occurrence notification | notifications/events/event       | Carries eventId, name, timestamp, data and cursor                                |
| Application event       | telemetry.observations.available | Reports a completed accepted store change                                        |
| Secondary retrieval     | events/poll                      | Retrieves retained occurrences using a cursor                                    |

An illustrative occurrence, using the payload actually exercised by the proof:

```json
{
    "eventId": "example-occurrence",
    "name": "telemetry.observations.available",
    "timestamp": "2026-12-10T00:00:00.000Z",
    "data": {
        "tenantId": "tenant-a",
        "signal": "logs",
        "observationsAvailable": true,
        "agentState": "unknown",
        "basis": "accepted-store-change",
        "durability": "memory"
    },
    "cursor": "1"
}
```

This signals that authorized observations can be fetched. It does not assert that an agent is running, waiting, finished or offline. Consumers can query original native events and trace evidence through existing tools. A future state connector must define its own mapping and preserve an unknown state when source evidence is missing. MCP Events transports those facts; it does not fill the native lifecycle gaps found earlier.

notifications/events/active and heartbeat messages describe the subscription transport. subscriptions/listen and notifications/events/list_changed concern event-catalog changes, not individual business occurrences. The existing notifications/resources/updated mechanism is a resource reread hint and is not the event envelope used here.

## Path to another slot or a broker-hosted consumer

```mermaid
flowchart LR
    O[OTLP source] --> G[Receiver and bounded store]
    G -->|Accepted store change| S[Source MCP event slot]
    S -->|Events push| B[Broker routing and policy]
    B --> C[Authenticated client in destination service]
    C --> D[Destination MCP slot]
    B --> H[Authenticated client hosted with broker]
```

A provider in another slot also creates an ordinary authenticated MCP client connected to the source slot's Streamable HTTP endpoint. It discovers Events, opens its own authorized subscription and processes occurrences. Its published slot can expose the resulting observation under its own API and access policy. Simply publishing two providers does not connect their data flows.

The proof publishes separate source and destination providers. Authenticated OTLP ingestion commits a synthetic log into the real gateway store. An external validation listener on store.onChange publishes the occurrence through the existing Core Events implementation. The destination service receives it through its own client, and a normal MCP tool on its destination slot returns the same payload. That consumer also successfully fetches the source's authorized telemetry snapshot.

The process hosting the broker can consume events using the same authenticated Streamable HTTP client pattern and an explicit service identity; this was tested. The reserved _broker slot serves broker introspection and has no generic application-state ingestion endpoint. The existing internal broker client handle rejected modern discovery with -32601 in this version, so it was not used to bypass Events negotiation.

## Authorization and exercised checks

The test uses the installed Core 1.6.0, Broker 1.16.0 and Provider 0.6.0, with no dependency change. The broker was queried through broker_info, broker_guide, broker_diagnose and providers_list before provider setup.

The broker checks mcp.events.read for the source slot. The source additionally checks telemetry.read for the requested tenant through createBrokerTelemetryGuard and a pending broker caller reference. Filter arguments and Core matches only select data; they do not grant rights. Each notification is reauthorized before delivery within the bounded stream lifetime.

| Check                                                         | Result     |
| ------------------------------------------------------------- | ---------- |
| Events capability and type discovery                          | PASS       |
| Accepted OTLP write produces a real push occurrence           | PASS       |
| Other slot receives and republishes the same test payload     | PASS       |
| Push and poll identify the same occurrence                    | PASS       |
| Subscriber fetches an authorized telemetry snapshot           | PASS       |
| Authorized tenant payload isolation                           | PASS       |
| Cross-tenant poll and push refused                            | PASS       |
| Missing slot capability and anonymous request refused         | PASS       |
| Spoofed client caller reference grants no access              | PASS       |
| Malformed arguments, excessive poll and future cursor refused | PASS       |
| Stream cancellation releases its subscription                 | PASS       |
| Retention loss is reported with truncated=true                | PASS       |
| Broker-hosted authenticated HTTP consumer                     | PASS       |
| Legacy client negotiates no Events capability                 | PASS       |
| Live policy revocation during a stream                        | NOT TESTED |
| Stalled network consumer and sustained backpressure           | NOT TESTED |
| Event replay after producer process restart                   | NOT TESTED |

The destination's own policy must authorize any republished observations. Source permissions do not automatically grant access to users of the destination slot.

## Bounds and remaining implementation work

The harness limits the event ring to four occurrences, each payload to 2 KiB, poll pages to two events, stream lifetime to three seconds, simultaneous streams to two and pending notifications to eight. These are small validation limits, not recommended production sizing. Payload isolation is tested; the current global decimal cursor can expose aggregate event activity across tenants and is not bound to a tenant or process epoch.

The log is volatile. An event receipt establishes delivery of an occurrence, not durable storage or exactly-once processing. Consumers must deduplicate by eventId and refresh their authorized snapshot when retention reports a gap. Restart-safe replay, tenant/epoch-bound cursors, policy revocation, slow-client behavior and production resource limits require separate implementation and validation.

This proof does not enable Events in the production gateway. It adds a validation harness around existing public Core and broker APIs, with no product runtime change, custom JSON-RPC method, database, daemon, new binary or agent hook. The current authenticated gateway keeps its existing query-only publication behavior. The concrete event path is validated; permanent production publication remains separate from the M2 evidence review.

## Reproduction

With the already installed dependencies and build:

```sh
node scripts/event-routing-validation.mjs
```

This local test uses temporary loopback ports, random source credentials and synthetic observations. It creates no inference requests, contacts no destination outside the test broker, and stops its clients, providers, receiver and broker afterward.

## Sources

[MCP Events Beta specification and SEP-3415](https://github.com/modelcontextprotocol/ext-events/blob/main/specification/beta/events/events.mdx). The tested APIs are in the installed Core source files src/extensions/events.ts and src/interfaces/mcp.events.interfaces.ts, and the installed broker routing/authorization implementation. The machine-readable result records the actual protocol outcomes separately from design requirements.
