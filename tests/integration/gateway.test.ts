import { createServer } from "node:net";
import { afterEach, describe, expect, it, vi } from "vitest";
import { McpClient } from "@cyanmycelium/mcp-core";
import { StreamableHttpTransport } from "@cyanmycelium/mcp-core/node";
import { startTestBroker, type ITestBroker } from "@cyanmycelium/mcp-broker/testing";
import { TelemetryGateway } from "../../src/gateway.js";
import { encodeExportRequest } from "../../src/protocol/index.js";

const cleanups: (() => void | Promise<void>)[] = [];
afterEach(async () => {
    for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

const payload = {
    resourceLogs: [
        {
            resource: { attributes: [{ key: "service.name", value: { stringValue: "gateway-test" } }] },
            scopeLogs: [{ logRecords: [{ timeUnixNano: "1796904000000000001", severityNumber: 9, eventName: "synthetic.gateway.event" }] }],
        },
    ],
};
const query = { tenantId: "red", from: "0", to: "18446744073709551615" };

async function ingest(gateway: TelemetryGateway, token?: string): Promise<Response> {
    return fetch(`${gateway.receiver.address}/v1/logs`, {
        method: "POST",
        headers: { "content-type": "application/x-protobuf", ...(token ? { authorization: `Bearer ${token}` } : {}) },
        body: new Uint8Array(encodeExportRequest("logs", payload)).buffer,
    });
}

async function clientFor(broker: ITestBroker, slot: string): Promise<McpClient> {
    const client = new McpClient(
        { name: "gateway-test", version: "1" },
        new StreamableHttpTransport(broker.mcpUrl(slot), { headers: broker.bearer("reader"), enableGetStream: false }),
        3000
    );
    await client.connect();
    cleanups.push(() => client.disconnect());
    return client;
}

async function declared(gateway: TelemetryGateway): Promise<void> {
    await vi.waitFor(() => expect(["declared", "serving"]).toContain(gateway.brokerStatus().state), { timeout: 8000, interval: 25 });
}

async function unusedPort(): Promise<number> {
    const server = createServer();
    await new Promise<void>((resolve, reject) => {
        server.once("error", reject);
        server.listen(0, "127.0.0.1", resolve);
    });
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("Missing test port");
    await new Promise<void>((resolve, reject) => server.close((error) => (error ? reject(error) : resolve())));
    return address.port;
}

describe("gateway lifecycle and broker publication", () => {
    it("allows start after a harmless stop-before-start and closes an in-progress start", async () => {
        const gateway = new TelemetryGateway({ development: true, receiver: { port: 0 } });
        cleanups.push(() => gateway.stop());
        await gateway.stop();
        await gateway.start();
        expect((await ingest(gateway)).status).toBe(200);
        await gateway.stop();

        const racing = new TelemetryGateway({ development: true, receiver: { port: 0 }, broker: { url: `ws://127.0.0.1:${await unusedPort()}`, reconnectDelayMs: 50 } });
        cleanups.push(() => racing.stop());
        const starting = racing.start();
        const stopping = racing.stop();
        await Promise.all([starting, stopping]);
        expect(racing.receiver.address).toBeUndefined();
        expect(racing.brokerStatus()).toMatchObject({ state: "disconnected", attempts: 0 });
    });

    it("runs standalone and closes its receiver and volatile store on shutdown", async () => {
        const gateway = new TelemetryGateway({ development: true, receiver: { port: 0 } });
        cleanups.push(() => gateway.stop());
        await gateway.start();
        const address = gateway.receiver.address!;
        expect(gateway.brokerStatus()).toEqual({ state: "disabled", attempts: 0 });
        expect((await ingest(gateway)).status).toBe(200);
        expect((await gateway.store.query("logs", { ...query, tenantId: "default" })).items).toHaveLength(1);
        await expect(gateway.start()).rejects.toThrow("only be started once");
        await gateway.stop();
        expect(gateway.receiver.address).toBeUndefined();
        await expect(fetch(`${address}/health`)).rejects.toThrow();
        await expect(gateway.store.query("logs", { ...query, tenantId: "default" })).rejects.toThrow("closed");
        await gateway.stop();
    });

    it("continues ingestion while the broker is unavailable and cancels reconnect on stop", async () => {
        const port = await unusedPort();
        const gateway = new TelemetryGateway({
            development: true,
            receiver: { port: 0 },
            broker: { url: `ws://127.0.0.1:${port}`, reconnectDelayMs: 50, maxReconnectDelayMs: 100 },
        });
        cleanups.push(() => gateway.stop());
        await gateway.start();
        await vi.waitFor(() => expect(gateway.brokerStatus().attempts).toBeGreaterThanOrEqual(2), { timeout: 3000, interval: 25 });
        expect((await ingest(gateway)).status).toBe(200);
        expect((await gateway.store.query("logs", { ...query, tenantId: "default" })).items).toHaveLength(1);
        await gateway.stop();
        const attempts = gateway.brokerStatus().attempts;
        await new Promise((resolve) => setTimeout(resolve, 200));
        expect(gateway.brokerStatus()).toMatchObject({ state: "disconnected", attempts });
    });

    it("publishes authenticated data and withdraws domain ownership before another provider takes over", async () => {
        const broker = await startTestBroker({
            callers: { reader: {} },
            providers: { telemetry: { allowedResources: ["/gateway-integration", "/tenants/**"] }, successor: { allowedResources: ["/gateway-integration", "/tenants/**"] } },
        });
        cleanups.push(() => broker.stop());
        const first = new TelemetryGateway({
            receiver: { port: 0, sources: [{ sourceId: "test-source", tenantId: "red", token: "ingest-test-secret" }] },
            broker: { url: broker.wsUrl, slotName: "gateway-integration", secret: broker.providerSecret("telemetry"), reconnectDelayMs: 50 },
        });
        cleanups.push(() => first.stop());
        await first.start();
        await declared(first);
        expect((await ingest(first, "ingest-test-secret")).status).toBe(200);
        const client = await clientFor(broker, "gateway-integration");
        expect((await client.listTools()).map((tool) => tool.name)).toContain("otel_query_logs");
        const result = await client.callTool("otel_query_logs", query);
        expect(result.isError).not.toBe(true);
        expect(result.structuredContent?.items).toMatchObject([{ tenantId: "red", payload: { eventName: "synthetic.gateway.event" } }]);
        await first.stop();
        const successor = new TelemetryGateway({
            receiver: { port: 0, sources: [{ sourceId: "next-source", tenantId: "red", token: "next-ingestion-token" }] },
            broker: { url: broker.wsUrl, slotName: "gateway-integration", secret: broker.providerSecret("successor"), reconnectDelayMs: 50 },
        });
        cleanups.push(() => successor.stop());
        await successor.start();
        await declared(successor);
        const nextClient = await clientFor(broker, "gateway-integration");
        expect((await nextClient.callTool("otel_get_capabilities", {})).isError).not.toBe(true);
        expect(JSON.stringify(successor.brokerStatus())).not.toContain("secret");
    }, 20_000);

    it("reconnects after a broker restart without losing accepted process-memory records", async () => {
        const options = { callers: { reader: {} }, providers: { telemetry: { allowedResources: ["/gateway-reconnect", "/tenants/**"] } } };
        let broker: ITestBroker | undefined = await startTestBroker(options);
        cleanups.push(async () => {
            if (broker) await broker.stop();
        });
        const gateway = new TelemetryGateway({
            receiver: { port: 0, sources: [{ sourceId: "source-a", tenantId: "red", token: "ingestion-only-token" }] },
            broker: { url: broker.wsUrl, slotName: "gateway-reconnect", secret: broker.providerSecret("telemetry"), reconnectDelayMs: 50, maxReconnectDelayMs: 100 },
        });
        cleanups.push(() => gateway.stop());
        await gateway.start();
        await declared(gateway);
        expect((await ingest(gateway, "ingestion-only-token")).status).toBe(200);
        const originalPort = Number(new URL(broker.url).port);
        await broker.stop();
        broker = undefined;
        expect((await ingest(gateway, "ingestion-only-token")).status).toBe(200);
        broker = await startTestBroker({
            ...options,
            configure: (builder) => {
                builder.withPort(originalPort);
            },
        });
        await vi.waitFor(() => expect(gateway.brokerStatus().attempts).toBeGreaterThan(1), { timeout: 8000, interval: 25 });
        await declared(gateway);
        const client = await clientFor(broker, "gateway-reconnect");
        const result = await client.callTool("otel_query_logs", query);
        expect(result.isError).not.toBe(true);
        expect(result.structuredContent?.items).toHaveLength(2);
    }, 20_000);
});
