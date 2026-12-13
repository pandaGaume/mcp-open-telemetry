import { request as httpRequest, type IncomingMessage } from "node:http";
import { afterEach, describe, expect, it, vi } from "vitest";
import { McpClient, McpEventsClient, type McpEventOccurrence } from "@cyanmycelium/mcp-core";
import { StreamableHttpTransport } from "@cyanmycelium/mcp-core/node";
import { compileAuthorizationPolicy, type IAuthorizationPolicyConfig, type IPolicyEngine, type IDenyPolicy } from "@cyanmycelium/mcp-broker";
import { startTestBroker, TestTokenValidator, TEST_ISSUER, type ITestBroker } from "@cyanmycelium/mcp-broker/testing";
import { TelemetryGateway, type ITelemetryGatewayOptions } from "../../src/gateway.js";
import { TELEMETRY_OBSERVATIONS_AVAILABLE_EVENT as EVENT } from "../../src/events/telemetry.event.journal.js";
import { encodeExportRequest } from "../../src/protocol/index.js";
import { DEFAULT_TELEMETRY_EVENTS_EXTENSION_LIMITS } from "../../src/events/telemetry.events.extension.js";

const SLOT = "events-runtime-test";
const SLOT_RESOURCE = "/telemetry/events";
const cleanups: (() => void | Promise<void>)[] = [];
afterEach(async () => {
    for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});
const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const faultEvents = {
    enabled: true,
    capacityPerTenant: 4,
    maxTenants: 4,
    maxBytes: 65536,
    retentionMs: 60000,
    maxPayloadBytes: 1024,
    coalesceMs: 0,
    maxStreams: 4,
    maxStreamsPerTenant: 2,
    maxPollEvents: 2,
    maxPollBytes: 8192,
    authorizationTimeoutMs: 200,
    authorizationIntervalMs: 25,
    heartbeatMs: 50,
    streamLeaseMs: 1000,
    maxPendingNotifications: 8,
    maxPendingBytes: 8192,
    maxStreamNotifications: 32,
    maxStreamBytes: 8192,
};
// Ordinary delivery uses production time and output budgets; short budgets belong to fault scenarios.
const nominalEvents = {
    ...faultEvents,
    authorizationTimeoutMs: DEFAULT_TELEMETRY_EVENTS_EXTENSION_LIMITS.authorizationTimeoutMs,
    authorizationIntervalMs: DEFAULT_TELEMETRY_EVENTS_EXTENSION_LIMITS.authorizationIntervalMs,
    heartbeatMs: DEFAULT_TELEMETRY_EVENTS_EXTENSION_LIMITS.heartbeatMs,
    streamLeaseMs: DEFAULT_TELEMETRY_EVENTS_EXTENSION_LIMITS.streamLeaseMs,
    maxStreamNotifications: DEFAULT_TELEMETRY_EVENTS_EXTENSION_LIMITS.maxStreamNotifications,
    maxStreamBytes: DEFAULT_TELEMETRY_EVENTS_EXTENSION_LIMITS.maxStreamBytes,
};

async function liveBroker() {
    const callers = { reader: {}, both: {}, outsider: {} };
    const policy: IAuthorizationPolicyConfig = {
        roles: {
            transport: { capabilities: ["mcp.events.read", "mcp.tools.call", "mcp.tools.list"] },
            tenant: { capabilities: ["telemetry.read"] },
        },
        assignments: [
            ...["reader", "both"].map((name) => ({ subject: `user:${name}`, role: "transport", resource: SLOT_RESOURCE })),
            ...["reader", "both"].map((name) => ({ subject: `user:${name}`, role: "tenant", resource: "/tenants/red" })),
            { subject: "user:both", role: "tenant", resource: "/tenants/blue" },
        ],
        slotResources: { [SLOT]: SLOT_RESOURCE },
        subjectMapping: { userClaim: "sub" },
        // Installed broker 1.16 needs these explicit mappings until its built-in fix is released.
        methodCapabilities: Object.fromEntries(["active", "event", "heartbeat", "error", "terminated"].map((name) => [`notifications/events/${name}`, "mcp.events.read"])),
    };
    const compiled = compileAuthorizationPolicy(policy);
    let current = compiled.engine;
    const decisions: { capability: string; resource: string; allowed: boolean }[] = [];
    const engine: IPolicyEngine = {
        authorize(request) {
            const decision = current.authorize(request);
            decisions.push({ capability: request.capability, resource: request.resource.value, allowed: decision.allowed });
            if (decisions.length > 2000) decisions.splice(0, 1000);
            return decision;
        },
    };
    const authorization = { ...compiled, engine };
    const broker = await startTestBroker({
        callers,
        providers: { telemetry: { allowedResources: [SLOT_RESOURCE, "/tenants/**"] } },
        policy,
        configure: (builder) =>
            builder.withAuth({
                publicBaseUrl: "http://127.0.0.1",
                authorizationServers: [TEST_ISSUER],
                validator: new TestTokenValidator(callers),
                authorization,
                slotResourceResolver: authorization.slotResourceResolver,
            }),
    });
    cleanups.push(() => broker.stop());
    return {
        broker,
        decisions,
        replaceDenies(denies: readonly IDenyPolicy[]) {
            current = compileAuthorizationPolicy({ ...policy, denies }).engine;
        },
    };
}

async function startGateway(broker: ITestBroker, events: ITelemetryGatewayOptions["events"] = nominalEvents) {
    const gateway = new TelemetryGateway({
        receiver: {
            port: 0,
            sources: [
                { sourceId: "red-source", tenantId: "red", token: "red-ingestion-test-token" },
                { sourceId: "blue-source", tenantId: "blue", token: "blue-ingestion-test-token" },
            ],
        },
        broker: { url: broker.wsUrl, slotName: SLOT, secret: broker.providerSecret("telemetry"), reconnectDelayMs: 50 },
        events,
    });
    cleanups.push(() => gateway.stop());
    await gateway.start();
    await vi.waitFor(() => expect(["declared", "serving"]).toContain(gateway.brokerStatus().state), { timeout: 8000, interval: 25 });
    return gateway;
}

async function connect(broker: ITestBroker, caller = "reader", protocol: "stateless" | "legacy" = "stateless") {
    const client = new McpClient(
        { name: "events-runtime-integration", version: "1" },
        new StreamableHttpTransport(broker.mcpUrl(SLOT), { headers: broker.bearer(caller), enableGetStream: false }),
        2000,
        { protocol }
    );
    cleanups.push(() => client.disconnect());
    await client.connect();
    return { client, events: new McpEventsClient(client) };
}

async function ingest(gateway: TelemetryGateway, tenant = "red") {
    const payload = encodeExportRequest("logs", {
        resourceLogs: [
            {
                resource: { attributes: [{ key: "tenantId", value: { stringValue: "untrusted-resource-tenant" } }] },
                scopeLogs: [{ logRecords: [{ timeUnixNano: String(BigInt(Date.now()) * 1000000n), eventName: "synthetic.events.runtime", severityNumber: 9 }] }],
            },
        ],
    });
    const response = await fetch(`${gateway.receiver.address}/v1/logs`, {
        method: "POST",
        headers: { authorization: `Bearer ${tenant}-ingestion-test-token`, "content-type": "application/x-protobuf" },
        body: new Uint8Array(payload).buffer,
        signal: AbortSignal.timeout(2000),
    });
    expect(response.status).toBe(200);
    await response.arrayBuffer();
}

async function openStream(events: McpEventsClient, tenantId = "red") {
    const received: McpEventOccurrence[] = [];
    let active = false;
    let closed = false;
    const stream = events.stream(
        EVENT,
        { tenantId },
        { onActive: () => (active = true), onEvent: (event) => received.push(event), onClosed: () => (closed = true) },
        { reconnect: false, heartbeatMs: nominalEvents.heartbeatMs }
    );
    cleanups.push(() => stream.close());
    await vi.waitFor(() => expect(active).toBe(true), { timeout: 2000 });
    return { received, isClosed: () => closed, close: () => stream.close() };
}

function streamState(gateway: TelemetryGateway) {
    const status = gateway.eventsStatus().streams;
    if (!status) throw new Error("Gateway Events extension is unavailable");
    return status;
}

function streamDiagnostics(gateway: TelemetryGateway, stream: { received: readonly McpEventOccurrence[]; isClosed(): boolean }): string {
    const journal = gateway.eventsStatus().journal;
    return JSON.stringify({
        closed: stream.isClosed(),
        receivedEvents: stream.received.length,
        streams: streamState(gateway),
        journal: journal ? { retainedEvents: journal.retainedEvents, pendingEvents: journal.pendingEvents, dropped: journal.dropped } : null,
    });
}

describe("permanent authenticated gateway Events", () => {
    it("publishes across nominal scheduling delays with tenant guards and preserves legacy negotiation", async () => {
        const { broker } = await liveBroker();
        const gateway = await startGateway(broker);
        const { events, client } = await connect(broker);
        expect(events.supported).toBe(true);
        expect((await client.callTool("otel_get_capabilities", {})).structuredContent).toMatchObject({ subscriptions: { events: true } });
        expect((await events.list()).some((descriptor) => descriptor.name === EVENT)).toBe(true);
        const stream = await openStream(events);
        // A nominal stream must remain usable after the deliberately short fault lease would have elapsed.
        await pause(faultEvents.streamLeaseMs + 100);
        expect(streamState(gateway), streamDiagnostics(gateway, stream)).toMatchObject({
            activeStreams: 1,
            completedLeases: 0,
            authorizationFailures: 0,
            outputBudgetClosures: 0,
            queueOverflows: 0,
        });
        await ingest(gateway);
        await vi.waitFor(() => expect(stream.received.length, streamDiagnostics(gateway, stream)).toBe(1), {
            timeout: nominalEvents.authorizationTimeoutMs + 1000,
        });
        expect(stream.received[0]!.data).toMatchObject({ tenantId: "red", signal: "logs", observationsAvailable: true, agentState: "unknown", durability: "memory" });
        const query = await client.callTool("otel_get_latest_logs", { tenantId: "red", limit: 1 });
        expect(query.isError).not.toBe(true);
        expect(query.structuredContent?.items).toHaveLength(1);
        await ingest(gateway, "blue");
        await pause(75);
        expect(stream.received).toHaveLength(1);
        await expect(events.poll(EVENT, { tenantId: "blue" })).rejects.toMatchObject({ code: -32024 });
        const outsider = await connect(broker, "outsider");
        await expect(outsider.events.poll(EVENT, { tenantId: "red" })).rejects.toMatchObject({ code: -32001 });
        const legacy = await connect(broker, "reader", "legacy");
        expect(legacy.events.supported).toBe(false);
        await expect(legacy.client.request("events/list", {})).rejects.toMatchObject({ code: -32601 });
        stream.close();
        await vi.waitFor(() => expect(streamState(gateway).activeStreams).toBe(0));
    });

    it("advertises Events only when enabled while preserving telemetry queries after opt-out", async () => {
        const { broker } = await liveBroker();
        const gateway = await startGateway(broker, { enabled: false });
        const { client, events } = await connect(broker);
        expect(events.supported).toBe(false);
        expect(gateway.eventsStatus()).toEqual({ enabled: false, journal: null, streams: null });
        expect((await client.callTool("otel_get_capabilities", {})).structuredContent).toMatchObject({ subscriptions: { events: false } });
        await expect(client.request("events/list", {})).rejects.toMatchObject({ code: -32601 });
        await ingest(gateway);
        expect((await client.callTool("otel_get_latest_logs", { tenantId: "red", limit: 1 })).structuredContent?.items).toHaveLength(1);
    });

    it("rejects cursors from another authorized tenant and another gateway instance", async () => {
        const { broker } = await liveBroker();
        const first = await startGateway(broker);
        const firstClient = await connect(broker, "both");
        const beginning = await firstClient.events.poll(EVENT, { tenantId: "red" });
        await ingest(first);
        const page = await firstClient.events.poll(EVENT, { tenantId: "red" }, beginning.cursor);
        expect(page.events).toHaveLength(1);
        expect(page.cursor).not.toMatch(/^\d+$/);
        await expect(firstClient.events.poll(EVENT, { tenantId: "blue" }, page.cursor)).rejects.toMatchObject({ code: -32602, data: { resetRequired: true } });
        const tampered = `${page.cursor.slice(0, -1)}${page.cursor.endsWith("A") ? "B" : "A"}`;
        await expect(firstClient.events.poll(EVENT, { tenantId: "red" }, tampered)).rejects.toMatchObject({ code: -32602, data: { resetRequired: true } });
        firstClient.client.disconnect();
        await first.stop();
        const second = await startGateway(broker);
        const nextClient = await connect(broker, "both");
        await expect(nextClient.events.poll(EVENT, { tenantId: "red" }, page.cursor)).rejects.toMatchObject({ code: -32602, data: { resetRequired: true } });
        expect(second.eventsStatus().enabled).toBe(true);
    });

    it("revokes tenant rights on a still-pending idle stream and refuses later data", async () => {
        const live = await liveBroker();
        const gateway = await startGateway(live.broker, faultEvents);
        const { events } = await connect(live.broker);
        const stream = await openStream(events);
        await ingest(gateway);
        await vi.waitFor(() => expect(stream.received).toHaveLength(1));
        live.replaceDenies([{ subject: "user:reader", capabilities: ["telemetry.read"], resource: "/tenants/red" }]);
        await vi.waitFor(() => expect(stream.isClosed()).toBe(true), { timeout: 1500 });
        await vi.waitFor(() => expect(streamState(gateway).activeStreams).toBe(0));
        expect(streamState(gateway).authorizationFailures).toBeGreaterThan(0);
        await ingest(gateway);
        await expect(events.poll(EVENT, { tenantId: "red" })).rejects.toMatchObject({ code: -32024 });
        expect(stream.received).toHaveLength(1);
        expect(live.decisions.some((decision) => decision.capability === "telemetry.read" && !decision.allowed)).toBe(true);
    });

    it("blocks later push notifications when only the broker slot event grant is revoked", async () => {
        const live = await liveBroker();
        const gateway = await startGateway(live.broker, { ...faultEvents, heartbeatMs: 1000, streamLeaseMs: 600 });
        const { events } = await connect(live.broker);
        const stream = await openStream(events);
        await ingest(gateway);
        await vi.waitFor(() => expect(stream.received).toHaveLength(1));
        live.replaceDenies([{ subject: "user:reader", capabilities: ["mcp.events.read"], resource: SLOT_RESOURCE }]);
        const before = live.decisions.length;
        await ingest(gateway);
        await vi.waitFor(() => expect(live.decisions.slice(before).some((decision) => decision.capability === "mcp.events.read" && !decision.allowed)).toBe(true));
        await vi.waitFor(() => expect(stream.isClosed()).toBe(true), { timeout: 1500 });
        expect(stream.received).toHaveLength(1);
        expect(streamState(gateway).activeStreams).toBe(0);
        expect(live.decisions.slice(before).some((decision) => decision.capability === "telemetry.read" && decision.allowed)).toBe(true);
        await expect(events.poll(EVENT, { tenantId: "red" })).rejects.toMatchObject({ code: -32001 });
    });

    it("bounds output and releases a real HTTP consumer that pauses reading, while another consumer remains usable", async () => {
        const { broker } = await liveBroker();
        const gateway = await startGateway(broker, { ...faultEvents, heartbeatMs: 1000, streamLeaseMs: 2000, maxStreamBytes: 2400, maxStreamNotifications: 1000 });
        const body = JSON.stringify({
            jsonrpc: "2.0",
            id: "paused-consumer",
            method: "events/stream",
            params: {
                name: EVENT,
                arguments: { tenantId: "red" },
                _meta: { "io.modelcontextprotocol/protocolVersion": "2026-07-28", "io.modelcontextprotocol/clientCapabilities": {} },
            },
        });
        const response = await new Promise<IncomingMessage>((resolve, reject) => {
            const request = httpRequest(broker.mcpUrl(SLOT), {
                method: "POST",
                headers: {
                    ...broker.bearer("reader"),
                    "content-type": "application/json",
                    accept: "application/json, text/event-stream",
                    "content-length": Buffer.byteLength(body),
                    "Mcp-Protocol-Version": "2026-07-28",
                    "Mcp-Method": "events/stream",
                    "Mcp-Name": EVENT,
                },
            });
            request.once("error", reject);
            request.once("response", (incoming) => {
                incoming.pause();
                cleanups.push(() => {
                    incoming.destroy();
                    request.destroy();
                });
                resolve(incoming);
            });
            request.end(body);
        });
        expect(response.statusCode).toBe(200);
        expect(response.readableFlowing).toBe(false);
        await vi.waitFor(() => expect(streamState(gateway).activeStreams).toBe(1));
        for (let index = 0; index < 12; index++) await ingest(gateway);
        await vi.waitFor(() => expect(streamState(gateway).outputBudgetClosures).toBeGreaterThan(0), { timeout: 1500 });
        await vi.waitFor(() => expect(streamState(gateway)).toMatchObject({ activeStreams: 0, pendingNotifications: 0, pendingBytes: 0 }));
        expect(streamState(gateway).queueOverflows).toBe(0);
        expect(gateway.receiver.statistics().accepted.logs).toBe(12);
        const chunks: Buffer[] = [];
        await new Promise<void>((resolve, reject) => {
            const timeout = setTimeout(() => reject(new Error("Bounded paused response did not end after resuming reads")), 2000);
            let bytes = 0;
            response.on("data", (chunk: Buffer) => {
                bytes += chunk.length;
                if (bytes > 65536) {
                    response.destroy();
                    clearTimeout(timeout);
                    reject(new Error("Paused consumer received unbounded output"));
                }
                chunks.push(chunk);
            });
            response.once("end", () => {
                clearTimeout(timeout);
                resolve();
            });
            response.once("error", (error) => {
                clearTimeout(timeout);
                reject(error);
            });
            response.resume();
        });
        const delivered = Buffer.concat(chunks)
            .toString("utf8")
            .split(/\r?\n/)
            .filter((line) => line.startsWith("data: "))
            .map((line) => line.slice(6));
        const notifications = delivered.filter((line) => {
            const frame: unknown = JSON.parse(line);
            return typeof frame === "object" && frame !== null && "method" in frame && typeof frame.method === "string" && frame.method.startsWith("notifications/events/");
        });
        expect(notifications.length).toBeGreaterThan(0);
        expect(notifications.reduce((bytes, frame) => bytes + Buffer.byteLength(frame), 0)).toBeLessThanOrEqual(2400);
        const healthy = await connect(broker);
        expect((await healthy.events.poll(EVENT, { tenantId: "red" })).events.length).toBeLessThanOrEqual(faultEvents.maxPollEvents);
        const healthyStream = await openStream(healthy.events);
        await ingest(gateway);
        await vi.waitFor(() => expect(healthyStream.received).toHaveLength(1));
        healthyStream.close();
    });
});
