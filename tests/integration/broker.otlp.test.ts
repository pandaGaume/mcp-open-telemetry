import { randomBytes } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import { McpClient, McpServerBuilder } from "@cyanmycelium/mcp-core";
import { StreamableHttpTransport } from "@cyanmycelium/mcp-core/node";
import { DirectTransport } from "@cyanmycelium/mcp-broker-provider";
import { OtlpHttpTraceExporter, type IProviderTelemetryRecord, type ITelemetrySpan } from "@cyanmycelium/mcp-broker";
import { startTestBroker, type ITestBroker } from "@cyanmycelium/mcp-broker/testing";
import { TelemetryGateway } from "../../src/gateway.js";
import type { ITelemetryRecord, ITraceResult } from "../../src/contract/index.js";
import { attributesOf } from "../../src/storage/otlp.records.js";

const SLOT = "broker-otlp-gateway";
const RESOURCE = "/telemetry/broker-otlp";
const TENANT = "broker-tenant";
const OTHER_TENANT = "other-tenant";
const SOURCE = "authenticated-broker-export";
const PRECISE_TIME = "1796904000000000001";
const cleanups: (() => void | Promise<void>)[] = [];

afterEach(async () => {
    const errors: unknown[] = [];
    for (const cleanup of cleanups.splice(0).reverse()) {
        try {
            await cleanup();
        } catch (error) {
            errors.push(error);
        }
    }
    if (errors.length) throw new AggregateError(errors, "Broker OTLP test cleanup failed");
});

interface Receipt {
    status: number;
    contentType: string;
    body?: unknown;
}

async function clientFor(broker: ITestBroker, slot: string, caller = "reader"): Promise<McpClient> {
    const client = new McpClient(
        { name: "broker-otlp-protocol-test", version: "1" },
        new StreamableHttpTransport(broker.mcpUrl(slot), { headers: broker.bearer(caller), enableGetStream: false }),
        5000
    );
    cleanups.push(() => client.disconnect());
    await client.connect();
    return client;
}

async function content<T>(client: McpClient, tool: string, args: Record<string, unknown>): Promise<T> {
    const result = await client.callTool(tool, args);
    expect(result.isError).not.toBe(true);
    expect(result.structuredContent).toBeDefined();
    return result.structuredContent as T;
}

function syntheticSpan(traceId: string, spanId: string, parentSpanId?: string): ITelemetrySpan {
    // Controlled protocol fixtures, not a native agent capture or a business outcome.
    return {
        traceId,
        spanId,
        ...(parentSpanId ? { parentSpanId } : {}),
        name: "synthetic.provider.operation",
        kind: parentSpanId ? 3 : 2,
        startTimeUnixNano: PRECISE_TIME,
        endTimeUnixNano: (BigInt(PRECISE_TIME) + 10n).toString(),
        attributes: { "tenant.id": OTHER_TENANT, "synthetic.fixture": true },
        status: { code: 2 },
    };
}

async function harness(options: { wrongCredential?: boolean; maxRecords?: number } = {}) {
    const token = randomBytes(24).toString("hex");
    const receipts: Receipt[] = [];
    let exporter: OtlpHttpTraceExporter | undefined;
    const broker = await startTestBroker({
        callers: { reader: {}, inspector: {} },
        providers: {
            telemetry: { allowedResources: [RESOURCE, "/tenants/**"] },
            "provider-a": {},
            "provider-b": {},
        },
        policy: {
            roles: {
                transport: { capabilities: ["mcp.tools.call", "mcp.tools.list"] },
                tenant: { capabilities: ["telemetry.read"] },
                inspection: { capabilities: ["broker.providers.read", "mcp.tools.call", "mcp.tools.list"] },
            },
            assignments: [
                { subject: "user:reader", role: "transport", resource: RESOURCE },
                { subject: "user:reader", role: "tenant", resource: "/tenants/" + TENANT },
                { subject: "user:inspector", role: "inspection", resource: "/**" },
            ],
            slotResources: { [SLOT]: RESOURCE },
        },
        configure: (builder) =>
            builder.withTelemetry({
                exporter: {
                    export(records) {
                        if (!exporter) throw new Error("OTLP exporter not ready");
                        return exporter.export(records);
                    },
                },
                queueCapacity: 8,
                batchSize: 4,
            }),
    });
    cleanups.push(() => broker.stop());

    // Inspect only this newly created broker, never unrelated workstation services.
    const inspector = await clientFor(broker, "_broker", "inspector");
    for (const [tool, args] of [
        ["broker_info", {}],
        ["broker_guide", { topic: "index" }],
        ["broker_diagnose", {}],
        ["providers_list", {}],
    ] as const) {
        expect((await inspector.callTool(tool, args)).isError).not.toBe(true);
    }

    const gateway = new TelemetryGateway({
        receiver: { port: 0, sources: [{ sourceId: SOURCE, tenantId: TENANT, token }] },
        ...(options.maxRecords === undefined ? {} : { storage: { maxRecords: options.maxRecords } }),
        broker: { url: broker.wsUrl, slotName: SLOT, secret: broker.providerSecret("telemetry"), reconnectDelayMs: 50 },
        events: { enabled: false },
    });
    cleanups.push(() => gateway.stop());
    await gateway.start();
    await vi.waitFor(() => expect(["declared", "serving"]).toContain(gateway.brokerStatus().state), { timeout: 8000, interval: 25 });

    const actualFetch = globalThis.fetch;
    exporter = new OtlpHttpTraceExporter({
        endpoint: gateway.receiver.address + "/v1/traces",
        headers: { authorization: "Bearer " + (options.wrongCredential ? "wrong-test-credential" : token) },
        timeoutMs: 3000,
        fetch: async (input, init) => {
            const response = await actualFetch(input, init);
            const contentType = response.headers.get("content-type") ?? "";
            receipts.push({
                status: response.status,
                contentType,
                ...(contentType.includes("application/json") ? { body: await response.clone().json() } : {}),
            });
            return response;
        },
    });
    const reader = await clientFor(broker, SLOT);
    return { broker, gateway, reader, exporter, receipts };
}

async function provider(broker: ITestBroker, slot: string, identity: string): Promise<DirectTransport> {
    const transport = new DirectTransport(broker.providerUrl(slot), { secret: broker.providerSecret(identity) });
    const server = new McpServerBuilder().withName(slot).withTransport(transport).build();
    cleanups.push(async () => {
        await server.stop();
        transport.close();
    });
    await server.start();
    await vi.waitFor(() => expect(broker.tunnel.getProviderInfo(slot)?.connected).toBe(true), { timeout: 5000, interval: 25 });
    return transport;
}

const traceArgs = (traceId: string) => ({ tenantId: TENANT, traceId, limit: 10 });
const queryArgs = { tenantId: TENANT, sourceId: SOURCE, from: "0", to: "18446744073709551615", limit: 10 };

describe("installed broker OTLP/HTTP JSON interoperability", () => {
    it("preserves two authenticated provider slots, nanoseconds and a late parent through guarded MCP reads", async () => {
        const { broker, gateway, reader, receipts } = await harness();
        const first = await provider(broker, "synthetic-slot-a", "provider-a");
        const second = await provider(broker, "synthetic-slot-b", "provider-b");
        const traceId = randomBytes(16).toString("hex");
        const parentId = "1111111111111111";
        const childId = "2222222222222222";

        expect(first.broker.span(syntheticSpan(traceId, childId, parentId))).toBe(true);
        await vi.waitFor(() => expect(broker.tunnel.getTelemetryStats().exported).toBe(1), { timeout: 5000, interval: 25 });
        expect(receipts).toHaveLength(1);
        expect(receipts[0]).toMatchObject({ status: 200, contentType: expect.stringContaining("application/json") });
        expect(gateway.store.status(TENANT).accepted).toBe(1);

        const partial = await content<ITraceResult>(reader, "otel_get_trace", traceArgs(traceId));
        expect(partial).toMatchObject({ traceId, completeness: "partial", missingParentSpanIds: [parentId], truncated: false });
        expect(partial.spans).toHaveLength(1);
        const child = partial.spans[0]!;
        expect(child).toMatchObject({
            sourceId: SOURCE,
            tenantId: TENANT,
            timeUnixNano: PRECISE_TIME,
            payload: { traceId, spanId: childId, parentSpanId: parentId, startTimeUnixNano: PRECISE_TIME, status: { code: 2 } },
        });
        expect(attributesOf(child.resource.attributes)).toMatchObject({
            "service.name": "provider-a",
            "service.namespace": "mcp-broker.provider",
            "service.instance.id": "synthetic-slot-a",
            "mcp.provider.slot": "synthetic-slot-a",
            "mcp.provider.principal": "provider-a",
        });
        // HTTP 200 acknowledged telemetry admission even though this span reports an error.
        expect(child.payload.status).toMatchObject({ code: 2 });

        expect(second.broker.span(syntheticSpan(traceId, parentId))).toBe(true);
        await vi.waitFor(() => expect(broker.tunnel.getTelemetryStats().exported).toBe(2), { timeout: 5000, interval: 25 });
        const reconstructed = await content<ITraceResult>(reader, "otel_get_trace", traceArgs(traceId));
        expect(reconstructed.missingParentSpanIds).toEqual([]);
        expect(reconstructed.completeness).toBe("unknown");
        expect(reconstructed.spans).toHaveLength(2);
        const parent = reconstructed.spans.find((record) => record.payload.spanId === parentId)!;
        expect(parent.payload).toMatchObject({ traceId, spanId: parentId, startTimeUnixNano: PRECISE_TIME, endTimeUnixNano: (BigInt(PRECISE_TIME) + 10n).toString() });
        expect(attributesOf(parent.resource.attributes)).toMatchObject({
            "service.name": "provider-b",
            "service.instance.id": "synthetic-slot-b",
            "mcp.provider.principal": "provider-b",
        });
        expect(parent.serviceId).not.toBe(child.serviceId);

        const page = await content<{ items: ITelemetryRecord[] }>(reader, "otel_query_traces", { ...queryArgs, traceId });
        expect(page.items.map((record) => record.payload.spanId).sort()).toEqual([parentId, childId].sort());
        expect(page.items.every((record) => record.tenantId === TENANT && record.sourceId === SOURCE)).toBe(true);
        const denied = await reader.callTool("otel_query_traces", { ...queryArgs, tenantId: OTHER_TENANT });
        expect(denied.isError).toBe(true);
        expect(denied.structuredContent).toBeUndefined();
        expect(broker.tunnel.getTelemetryStats()).toMatchObject({ exported: 2, droppedInvalid: 0, droppedExporter: 0, exportErrors: 0, queued: 0 });
    }, 20_000);

    it("rejects a wrong ingestion credential without retrying or admitting provider telemetry", async () => {
        const { broker, gateway, receipts } = await harness({ wrongCredential: true });
        const source = await provider(broker, "synthetic-slot-a", "provider-a");
        expect(source.broker.span(syntheticSpan(randomBytes(16).toString("hex"), "3333333333333333"))).toBe(true);
        await vi.waitFor(() => expect(broker.tunnel.getTelemetryStats().exportErrors).toBe(1), { timeout: 5000, interval: 25 });
        expect(receipts.map((receipt) => receipt.status)).toEqual([401]);
        expect(gateway.store.status(TENANT).records).toBe(0);
        expect(gateway.store.status(TENANT).accepted).toBe(0);
        expect(broker.tunnel.getTelemetryStats()).toMatchObject({ accepted: 1, exported: 0, droppedExporter: 1, exportErrors: 1, queued: 0 });
    }, 20_000);

    it("checks rejectedSpans and stored records separately from the installed exporter's HTTP-200 success", async () => {
        const { gateway, reader, exporter, receipts } = await harness({ maxRecords: 1 });
        const traceId = randomBytes(16).toString("hex");
        const records: IProviderTelemetryRecord[] = ["4444444444444444", "5555555555555555"].map((spanId) => ({
            slot: "synthetic-direct-export",
            principal: "provider-a",
            receivedAtUnixNano: PRECISE_TIME,
            span: syntheticSpan(traceId, spanId),
        }));
        // This is a controlled exporter batch, separate from the provider-to-broker case above.
        // Installed broker 1.16 checks response.ok only; it does not inspect partialSuccess.
        await exporter.export(records);
        expect(receipts).toHaveLength(1);
        expect(receipts[0]).toMatchObject({ status: 200, body: { partialSuccess: { rejectedSpans: "1" } } });
        expect(gateway.store.status(TENANT)).toMatchObject({ durability: "memory", records: 1, accepted: 1, rejected: 1 });
        const page = await content<{ items: ITelemetryRecord[] }>(reader, "otel_query_traces", { ...queryArgs, traceId });
        expect(page.items).toHaveLength(1);
        expect(page.items[0]!.payload.spanId).toBe(records[0]!.span.spanId);
    }, 20_000);
});
