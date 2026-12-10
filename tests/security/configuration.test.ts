import { randomUUID } from "node:crypto";
import { writeFile, unlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { parseGatewayConfiguration, loadGatewayConfiguration } from "../../src/configuration/index.js";
import { TelemetryGateway } from "../../src/gateway.js";

const temporaryFiles: string[] = [];
afterEach(async () => {
    for (const file of temporaryFiles.splice(0)) await unlink(file);
});

function configured(value: unknown, development = false, environment: NodeJS.ProcessEnv = {}): TelemetryGateway {
    return new TelemetryGateway(parseGatewayConfiguration(value, development, environment));
}

describe("fail-closed gateway configuration", () => {
    it("requires explicit development or authenticated source configuration", async () => {
        expect(() => configured({})).toThrow("sources");
        expect(() => configured({ sources: [] })).toThrow("sources");
        const gateway = configured({ receiver: { port: 0 } }, true);
        expect(gateway.brokerStatus()).toEqual({ state: "disabled", attempts: 0 });
        await gateway.stop();
    });

    it("resolves distinct ingestion and provider secrets only from named environment variables", async () => {
        const options = parseGatewayConfiguration(
            {
                receiver: { host: "127.0.0.1", port: 0 },
                sources: [{ sourceId: "workstation-a", tenantId: "tenant-a", tokenEnv: "INGESTION_TEST_TOKEN" }],
                broker: { url: "wss://telemetry.example.invalid", secretEnv: "PROVIDER_TEST_TOKEN", slotName: "otel-test" },
            },
            false,
            { INGESTION_TEST_TOKEN: "source-credential", PROVIDER_TEST_TOKEN: "provider-credential" }
        );
        expect(options.receiver?.sources).toEqual([{ sourceId: "workstation-a", tenantId: "tenant-a", token: "source-credential" }]);
        expect(options.broker?.secret).toBe("provider-credential");
        const gateway = new TelemetryGateway(options);
        expect(JSON.stringify(gateway.brokerStatus())).not.toContain("credential");
        await gateway.stop();
    });

    it("rejects missing credentials, duplicate sources and shared source tokens", () => {
        const source = { sourceId: "a", tenantId: "red", tokenEnv: "TOKEN_A" };
        expect(() => configured({ sources: [source] })).toThrow("Missing source credential");
        expect(() => configured({ sources: [source, source] }, false, { TOKEN_A: "distinct-token" })).toThrow("duplicate");
        expect(() =>
            configured({ sources: [source, { sourceId: "b", tenantId: "blue", tokenEnv: "TOKEN_B" }] }, false, { TOKEN_A: "shared-token", TOKEN_B: "shared-token" })
        ).toThrow("duplicate");
        expect(() => configured({ sources: [{ ...source, tenantId: "red\nblue" }] }, false, { TOKEN_A: "token" })).toThrow();
    });

    it.each([
        { unexpected: true },
        { receiver: { sources: [] } },
        { receiver: { requireAuthentication: false } },
        { storage: { database: "sqlite" } },
        { privacy: { unknown: true } },
        { broker: { url: "ws://127.0.0.1:3000", secret: "inline-provider-secret" } },
        { sources: [{ sourceId: "a", tenantId: "a", tokenEnv: "TOKEN", token: "inline-ingestion-secret" }] },
    ])("rejects unrecognized settings before opening listeners: %j", (input) => {
        expect(() => parseGatewayConfiguration(input, true, { TOKEN: "valid" })).toThrow("Unknown");
    });

    it.each([null, [], "config", 1, { receiver: null }, { storage: [] }, { sources: "all" }, { sources: [null] }])("rejects malformed configuration objects: %j", (input) => {
        expect(() => parseGatewayConfiguration(input, true)).toThrow();
    });

    it.each([
        { receiver: { port: -1 } },
        { receiver: { port: 65536 } },
        { receiver: { maxConcurrentRequests: 0 } },
        { receiver: { maxDecompressedBytes: 1.5 } },
        { storage: { maxRecords: 0 } },
        { privacy: { storeLogBodies: "false" } },
        { privacy: { allowedAttributeKeys: [2] } },
        { broker: { url: "ws://127.0.0.1:3000", reconnectDelayMs: 49 } },
        { broker: { url: "ws://127.0.0.1:3000", reconnectDelayMs: 100, maxReconnectDelayMs: 50 } },
    ])("rejects invalid limits and option types: %j", (input) => {
        expect(() => configured(input, true)).toThrow();
    });

    it.each(["0.0.0.0", "192.0.2.1", "localhost", "127.0.0.1.example.invalid"])("keeps development receiver binding numeric and local: %s", (host) => {
        expect(() => configured({ receiver: { host } }, true)).toThrow();
    });

    it.each(["ws://192.0.2.1:3000", "wss://remote.example.invalid", "ws://localhost:3000"])("rejects remote or DNS-based development broker publication: %s", (url) => {
        expect(() => configured({ broker: { url } }, true)).toThrow("loopback");
    });

    it.each([
        "http://127.0.0.1:3000",
        "ws://127.0.0.1:3000/provider/opentelemetry",
        "ws://127.0.0.1:3000/providers",
        "ws://operator:do-not-disclose@127.0.0.1:3000",
        "ws://127.0.0.1:3000?token=do-not-disclose",
        "ws://127.0.0.1:3000#fragment",
    ])("validates broker origins without echoing credentials: %s", (url) => {
        let failure = "";
        try {
            configured({ broker: { url } }, true);
        } catch (error) {
            failure = (error as Error).message;
        }
        expect(failure).toContain("WebSocket origin");
        expect(failure).not.toContain("do-not-disclose");
    });

    it.each(["_broker", "_all", "a/b", "", "x".repeat(129)])("rejects invalid or reserved slots: %s", (slotName) => {
        expect(() => configured({ broker: { url: "ws://127.0.0.1:3000", slotName } }, true)).toThrow();
    });

    it("requires a provider secret and encrypted remote broker transport in authenticated mode", () => {
        const source = { sources: [{ sourceId: "a", tenantId: "red", tokenEnv: "TOKEN" }] };
        expect(() => configured({ ...source, broker: { url: "ws://127.0.0.1:3000" } }, false, { TOKEN: "source" })).toThrow("provider secret");
        expect(() => configured({ ...source, broker: { url: "ws://192.0.2.1:3000", secretEnv: "PROVIDER" } }, false, { TOKEN: "source", PROVIDER: "provider" })).toThrow("TLS");
    });

    it("validates Events limits before any publication and supports explicit opt-out", async () => {
        const options = parseGatewayConfiguration({ receiver: { port: 0 }, events: { enabled: false } }, true);
        expect(options.events?.enabled).toBe(false);
        const gateway = new TelemetryGateway(options);
        expect(gateway.eventsStatus()).toEqual({ enabled: false, journal: null, streams: null });
        await gateway.stop();
        for (const events of [
            [],
            { unknown: true },
            { enabled: "true" },
            { maxStreams: 0 },
            { heartbeatMs: 300001 },
            { capacityPerTenant: 1.5 },
            { maxStreamNotifications: 2 },
            { maxPendingBytes: 10 },
            { maxPollBytes: 255 },
            { maxStreams: 1, maxStreamsPerTenant: 2 },
            { maxBytes: 100, maxPayloadBytes: 101 },
        ]) {
            expect(() => parseGatewayConfiguration({ events }, true)).toThrow();
        }
        expect(parseGatewayConfiguration({ events: { coalesceMs: 0 } }, true).events?.coalesceMs).toBe(0);
    });

    it("rejects invalid JSON and oversized configuration files without logging contents", async () => {
        const invalid = join(tmpdir(), `mcp-otel-config-${randomUUID()}.json`);
        const oversized = join(tmpdir(), `mcp-otel-config-${randomUUID()}.json`);
        temporaryFiles.push(invalid, oversized);
        await writeFile(invalid, "private-credential-not-json", "utf8");
        await writeFile(oversized, " ".repeat(1024 * 1024 + 1), "utf8");
        await expect(loadGatewayConfiguration(invalid)).rejects.toThrow();
        await expect(loadGatewayConfiguration(invalid)).rejects.not.toThrow("private-cr");
        await expect(loadGatewayConfiguration(oversized)).rejects.toThrow("exceeds 1 MiB");
    });
});
