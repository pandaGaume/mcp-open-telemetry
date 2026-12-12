import { randomUUID } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import { LoopbackTransport, McpClient, McpServerBuilder, type McpToolResult } from "@cyanmycelium/mcp-core";
import { StreamableHttpTransport } from "@cyanmycelium/mcp-core/node";
import { DirectTransport, type BrokerClient } from "@cyanmycelium/mcp-broker-provider";
import { startTestBroker } from "@cyanmycelium/mcp-broker/testing";
import { MemoryTelemetryStore } from "../../src/storage/memory.telemetry.store.js";
import type { ITelemetryEnvelope, ITelemetryStoreStatus } from "../../src/contract/index.js";
import { createTelemetryBehavior, createBrokerTelemetryGuard, createDevelopmentTelemetryGuard, TELEMETRY_DECLARATION } from "../../src/mcp/index.js";

const cleanups: (() => void | Promise<void>)[] = [];
afterEach(async () => {
    for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

function logs(tenantId: string, values = ["1000000000000000001", "1000000000000000002"]): ITelemetryEnvelope {
    return {
        ingestionId: randomUUID(),
        receivedAt: "2026-12-10T09:00:00Z",
        tenantId,
        sourceId: `source-${tenantId}`,
        signal: "logs",
        transport: "otlp-http",
        payload: {
            resourceLogs: [
                {
                    resource: { attributes: [{ key: "service.name", value: { stringValue: "same-service" } }] },
                    scopeLogs: [
                        {
                            scope: { name: "integration-test" },
                            logRecords: values.map((value) => ({ timeUnixNano: value, severityNumber: 9, body: { stringValue: `event-${tenantId}-${value}` } })),
                        },
                    ],
                },
            ],
        },
    };
}

function resultOf(result: McpToolResult): Record<string, unknown> {
    expect(result.isError).not.toBe(true);
    return result.structuredContent ?? JSON.parse(result.content[0]?.type === "text" ? result.content[0].text : "{}");
}

async function localRig(store = new MemoryTelemetryStore(), now?: () => number) {
    const behavior = createTelemetryBehavior({
        store,
        guard: createDevelopmentTelemetryGuard({ loopbackOnly: true }),
        notificationIntervalMs: 5,
        enableTenantResources: true,
        ...(now ? { now } : {}),
    });
    const [serverEnd, clientEnd] = LoopbackTransport.createPair();
    const server = new McpServerBuilder().withName("telemetry-test").withTransport(serverEnd).register(behavior).build();
    await server.start();
    const client = new McpClient({ name: "test", version: "1" }, clientEnd, 2_000);
    await client.connect();
    cleanups.push(async () => {
        client.disconnect();
        await server.stop();
        behavior.dispose();
        await store.close();
    });
    return { client, store, behavior };
}

describe("telemetry MCP behavior", () => {
    it.each(["memory", "local-disk", "server"] as const)("reports the selected store durability consistently: %s", async (durability) => {
        // This fixture tests metadata propagation only; real SQLite recovery has a separate process test.
        class ReportedStore extends MemoryTelemetryStore {
            override status(tenantId?: string): ITelemetryStoreStatus {
                return {
                    ...super.status(tenantId),
                    store: durability === "memory" ? "memory" : "reported-primary-fixture",
                    durability,
                    acknowledgement: "synthetic metadata acknowledgement",
                };
            }
        }
        const { client } = await localRig(new ReportedStore());
        const durable = durability !== "memory";
        const capabilities = resultOf(await client.callTool("otel_get_capabilities", {}));
        expect(capabilities.storage).toEqual({ durable, acknowledgement: "synthetic metadata acknowledgement" });
        expect(capabilities.unavailable).toContain("durable event replay");
        expect((capabilities.unavailable as string[]).includes("durable storage adapters")).toBe(!durable);
        const retention = resultOf(await client.callTool("otel_get_retention_policy", { tenantId: "red" }));
        expect(retention.durable).toBe(durable);
        const status = resultOf(await client.callTool("otel_get_storage_status", { tenantId: "red" }));
        expect(status.durability).toBe(durability);
    });
    it("returns reusable latest-query bounds and keeps pagination stable when the clock advances", async () => {
        let now = Date.now();
        const { client, store } = await localRig(new MemoryTelemetryStore(), () => now);
        const newest = BigInt(now) * 1_000_000n;
        await store.append(logs("red", [(newest - 3n).toString(), (newest - 2n).toString(), (newest - 1n).toString()]));
        const first = resultOf(await client.callTool("otel_get_latest_logs", { tenantId: "red", limit: 1 }));
        expect(first.from).toEqual(expect.any(String));
        expect(first.to).toEqual(expect.any(String));
        expect(first.items).toMatchObject([{ timeUnixNano: (newest - 1n).toString() }]);
        now += 1_000;
        const missingBounds = await client.callTool("otel_get_latest_logs", { tenantId: "red", limit: 1, cursor: first.nextCursor });
        expect(missingBounds.isError).toBe(true);
        expect(missingBounds.content[0]?.type === "text" ? missingBounds.content[0].text : "").toContain("from and to bounds returned");
        const second = resultOf(await client.callTool("otel_get_latest_logs", { tenantId: "red", limit: 1, cursor: first.nextCursor, from: first.from, to: first.to }));
        expect(second.items).toMatchObject([{ timeUnixNano: (newest - 2n).toString() }]);
        expect(second.from).toBe(first.from);
        expect(second.to).toBe(first.to);
    });

    it("reports and applies the configured store ceiling when callers omit a result limit", async () => {
        const { client, store } = await localRig(new MemoryTelemetryStore({ maxQueryResults: 2 }));
        await store.append(logs("red", ["1", "2", "3"]));
        const capabilities = resultOf(await client.callTool("otel_get_capabilities", {}));
        expect(capabilities.query).toMatchObject({ maximumResults: 2 });
        const tools = await client.listTools();
        const queryTool = tools.find((entry) => entry.name === "otel_query_logs");
        expect(queryTool?.inputSchema).toMatchObject({ properties: { limit: { default: 2, maximum: 2 } } });
        const args = { tenantId: "red", from: "0", to: "18446744073709551615" };
        const page = resultOf(await client.callTool("otel_query_logs", args));
        expect(page.items).toHaveLength(2);
        expect(page.nextCursor).toEqual(expect.any(String));
        expect(resultOf(await client.callTool("otel_list_services", { tenantId: "red" })).items).toHaveLength(1);
        expect(resultOf(await client.callTool("otel_list_sources", { tenantId: "red" })).items).toHaveLength(1);
        expect(resultOf(await client.callTool("otel_get_latest_logs", args)).items).toHaveLength(2);
        expect((await client.callTool("otel_query_logs", { ...args, limit: 3 })).isError).toBe(true);
    });

    it("discovers bounded tools and returns paginated original data with exact timestamps", async () => {
        const { client, store } = await localRig();
        await store.append(logs("red"));
        await store.append(logs("blue"));
        const names = (await client.listTools()).map((tool) => tool.name);
        expect(names).toContain("otel_query_logs");
        expect(names).toContain("otel_query_metrics");
        expect(names).toContain("otel_query_traces");
        expect(names).not.toContain("otel_create_dataset");
        const args = { tenantId: "red", from: "0", to: "18446744073709551615", limit: 1 };
        const first = resultOf(await client.callTool("otel_query_logs", args));
        expect(first.items).toMatchObject([{ tenantId: "red", timeUnixNano: "1000000000000000001" }]);
        expect(first.nextCursor).toEqual(expect.any(String));
        const next = resultOf(await client.callTool("otel_query_logs", { ...args, cursor: first.nextCursor }));
        expect(next.items).toMatchObject([{ tenantId: "red", timeUnixNano: "1000000000000000002" }]);
        const services = resultOf(await client.callTool("otel_list_services", { tenantId: "red" }));
        expect(services.items).toMatchObject([{ tenantId: "red", serviceName: "same-service" }]);
        expect((await client.callTool("otel_query_logs", { ...args, limit: 0 })).isError).toBe(true);
        expect((await client.callTool("otel_query_logs", { ...args, limit: 501 })).isError).toBe(true);
        expect((await client.callTool("otel_query_logs", { ...args, rawQuery: "SELECT *" })).isError).toBe(true);
        const latest = resultOf(await client.callTool("otel_get_latest_logs", args));
        expect(latest.items).toMatchObject([{ timeUnixNano: "1000000000000000002" }]);
    });

    it("does not return sensitive tenant data from Core's shared root cache", async () => {
        const { client, store } = await localRig();
        await store.append(logs("red"));
        const capabilities = await client.readResource("otel://capabilities");
        expect(capabilities.text).toContain('"tenantRequired":true');
        expect(capabilities.text).not.toContain("source-red");
    });

    it("coalesces development resource updates without carrying telemetry payloads", async () => {
        const { client, store } = await localRig();
        const uri = "otel://tenants/red/services";
        await client.subscribeResource(uri);
        const updated = vi.fn();
        const unsubscribe = client.onResourceUpdated.subscribe(updated);
        cleanups.push(unsubscribe);
        await store.append(logs("red"));
        await store.append(logs("red"));
        await store.append(logs("blue"));
        await vi.waitFor(() => expect(updated).toHaveBeenCalledOnce());
        expect(updated).toHaveBeenCalledWith(uri);
    });

    it("rejects broker queries with missing caller references and constrained decisions", async () => {
        const authorize = vi.fn<BrokerClient["authorize"]>().mockResolvedValue({
            policyVersion: "test",
            decisions: [{ decisionId: "d", effect: "allow-with-constraints", allowed: false, reason: "constraints", obligations: { constraints: { maxValue: 1 } } }],
        });
        const guard = createBrokerTelemetryGuard({ authorize });
        await expect(guard("red", undefined)).rejects.toThrow("caller reference");
        expect(authorize).not.toHaveBeenCalled();
        const request = { sequence: 1, requestId: 1, method: "tools/call", meta: { "io.cyanmycelium/caller": { ref: "pending", correlationId: "test" } } };
        await expect(guard("red", request)).rejects.toThrow("denied");
        expect(authorize).toHaveBeenLastCalledWith({
            principal: { type: "caller-ref", ref: "pending" },
            checks: [{ capability: "telemetry.read", resource: "otel:/tenants/red", resourcePath: "/tenants/red" }],
        });
        await expect(guard("red", request, "telemetry.operations.read")).rejects.toThrow("denied");
        expect(authorize.mock.calls[1]?.[0].checks[0]?.resourcePath).toBe("/tenants");
    });
});

describe("telemetry through a real MCP Broker", () => {
    it("publishes its slot, allows its tenant and refuses cross-tenant and global operational reads", async () => {
        const broker = await startTestBroker({
            callers: { reader: {}, stranger: {} },
            providers: { telemetry: { allowedResources: ["/slots/**", "/tenants/**"] } },
            policy: {
                roles: {
                    transport: { capabilities: ["mcp.tools.call", "mcp.resources.read"] },
                    reader: { capabilities: ["telemetry.read"] },
                },
                assignments: [
                    { subject: "user:reader", role: "transport", resource: "/slots/opentelemetry" },
                    { subject: "user:stranger", role: "transport", resource: "/slots/opentelemetry" },
                    { subject: "user:reader", role: "reader", resource: "/tenants/red" },
                ],
                slotResources: { opentelemetry: "/slots/opentelemetry" },
            },
        });
        cleanups.push(() => broker.stop());
        const store = new MemoryTelemetryStore();
        await store.append(logs("red"));
        await store.append(logs("blue"));
        const transport = new DirectTransport(broker.providerUrl("opentelemetry"), { secret: broker.providerSecret("telemetry"), brokerRequestTimeoutMs: 2_000 });
        const behavior = createTelemetryBehavior({ store, guard: createBrokerTelemetryGuard(transport.broker) });
        const server = new McpServerBuilder().withName("telemetry-test").withTransport(transport).register(behavior).build();
        await server.start();
        await transport.broker.declare(TELEMETRY_DECLARATION);
        cleanups.push(async () => {
            await server.stop();
            behavior.dispose();
            await store.close();
        });
        const client = new McpClient(
            { name: "test", version: "1" },
            new StreamableHttpTransport(broker.mcpUrl("opentelemetry"), { headers: broker.bearer("reader"), enableGetStream: false }),
            3_000
        );
        await client.connect();
        cleanups.push(() => client.disconnect());
        expect(behavior.getResourceTemplates()).toEqual([]);
        await expect(client.subscribeResource("otel://tenants/blue/services")).rejects.toThrow();
        const capabilities = resultOf(await client.callTool("otel_get_capabilities", {}));
        expect(capabilities.tenantResources).toBe(false);
        const args = { tenantId: "red", from: "0", to: "18446744073709551615", limit: 1 };
        expect(resultOf(await client.callTool("otel_query_logs", args)).items).toMatchObject([{ tenantId: "red" }]);
        expect((await client.callTool("otel_query_logs", { ...args, tenantId: "blue" })).isError).toBe(true);
        expect((await client.callTool("otel_get_ingestion_statistics", { tenantId: "red" })).isError).toBe(true);
        const other = new McpClient(
            { name: "other", version: "1" },
            new StreamableHttpTransport(broker.mcpUrl("opentelemetry"), { headers: broker.bearer("stranger"), enableGetStream: false }),
            3_000
        );
        await other.connect();
        cleanups.push(() => other.disconnect());
        expect((await other.callTool("otel_query_logs", args)).isError).toBe(true);
    }, 15_000);
});
