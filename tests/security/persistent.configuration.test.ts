import { describe, expect, it } from "vitest";
import { parseGatewayConfiguration } from "../../src/configuration/index.js";
import { TelemetryGateway } from "../../src/gateway.js";

const environment = { INGEST: "ingest-only-credential", PERSIST: "persistence-only-credential", CACHE: "cache-only-credential" };
const sources = [{ sourceId: "workstation", tenantId: "red", tokenEnv: "INGEST" }];
const persistence = { url: "http://127.0.0.1:65001/persistence/mcp", tokenEnv: "PERSIST" };

describe("persistent storage configuration", () => {
    it("resolves distinct backend credentials and derives managed tenants without connecting", async () => {
        const options = parseGatewayConfiguration(
            {
                sources,
                receiver: { port: 0 },
                storage: {
                    backend: "persistence",
                    persistence,
                    cache: { url: "http://127.0.0.1:65001/cache/mcp", tokenEnv: "CACHE", ttlMs: 1000 },
                },
            },
            false,
            environment
        );
        expect(options.storage).toMatchObject({
            backend: "persistence",
            tenants: ["red"],
            namespacePrefix: "otel",
            persistence: { token: environment.PERSIST },
            cache: { token: environment.CACHE, ttlMs: 1000 },
        });
        const gateway = new TelemetryGateway(options);
        expect(gateway.receiver.address).toBeUndefined();
        await gateway.stop();
    });
    it("keeps the existing memory configuration and supports explicit selection", () => {
        expect(parseGatewayConfiguration({ storage: { maxRecords: 12 } }, true).storage).toEqual({ maxRecords: 12 });
        expect(parseGatewayConfiguration({ storage: { backend: "memory", maxRecords: 12 } }, true).storage).toEqual({ backend: "memory", maxRecords: 12 });
    });
    it.each(["default", "pg-main", "_mysql.01"])("accepts an explicit persistence databaseId: %s", (databaseId) => {
        const options = parseGatewayConfiguration({ sources, storage: { backend: "persistence", persistence: { ...persistence, databaseId } } }, false, environment);
        expect(options.storage).toMatchObject({ persistence: { databaseId } });
    });
    it.each([null, "", "../private", "other/target", "a".repeat(129), 1, ["pg-main"]])("rejects malformed persistence target: %j", (databaseId) => {
        expect(() => parseGatewayConfiguration({ sources, storage: { backend: "persistence", persistence: { ...persistence, databaseId } } }, true, environment)).toThrow(
            "databaseId"
        );
    });
    it("rejects a persistence databaseId on a Cache connection", () => {
        expect(() =>
            parseGatewayConfiguration({ sources, storage: { backend: "persistence", persistence, cache: { url: persistence.url, databaseId: "pg-main" } } }, true, environment)
        ).toThrow("databaseId");
    });
    it("requires explicit credentials outside development", () => {
        expect(() => parseGatewayConfiguration({ sources, storage: { backend: "persistence", persistence: { url: persistence.url } } }, false, environment)).toThrow("tokenEnv");
        expect(() => parseGatewayConfiguration({ sources, storage: { backend: "persistence", persistence } }, false, { INGEST: environment.INGEST })).toThrow(
            "Missing storage.persistence credential"
        );
        expect(() =>
            parseGatewayConfiguration({ sources, storage: { backend: "persistence", persistence, cache: { url: "http://127.0.0.1:65001/cache/mcp" } } }, false, environment)
        ).toThrow("tokenEnv");
    });
    it.each([
        { backend: "unknown" },
        { backend: null },
        { backend: "persistence" },
        { backend: "memory", cache: {} },
        { backend: "persistence", persistence, tenants: [] },
        { backend: "persistence", persistence, tenants: ["red", "red"] },
        { backend: "persistence", persistence, tenants: ["blue"] },
        { backend: "persistence", persistence, namespacePrefix: null },
        { backend: "persistence", persistence, namespacePrefix: "../private" },
        { backend: "persistence", persistence: { ...persistence, token: "inline-credential" } },
        { backend: "persistence", persistence, cache: false },
        { backend: "persistence", persistence, cache: { url: persistence.url, ttlMs: 86400001 } },
        { backend: "persistence", persistence, cache: { url: persistence.url, maxConcurrent: 0 } },
        { backend: "persistence", persistence, cache: { url: persistence.url, maxValueBytes: 1048577 } },
    ])("rejects malformed or contradictory durable options: %j", (storage) => {
        expect(() => parseGatewayConfiguration({ sources, storage }, true, environment)).toThrow();
    });
    it.each([
        "http://remote.invalid/persistence/mcp",
        "file:///private/mcp",
        "https://operator:do-not-disclose@remote.invalid/persistence/mcp",
        "https://remote.invalid/persistence/mcp?token=do-not-disclose",
        "https://remote.invalid/persistence/sse",
    ])("rejects unsafe backend URLs without echoing credentials", (url) => {
        let error = "";
        try {
            parseGatewayConfiguration({ sources, storage: { backend: "persistence", persistence: { url, tokenEnv: "PERSIST" } } }, false, environment);
        } catch (caught) {
            error = (caught as Error).message;
        }
        expect(error).not.toBe("");
        expect(error).not.toContain("do-not-disclose");
    });
    it("keeps development endpoints numeric and local, and validates secret bytes", () => {
        expect(() =>
            parseGatewayConfiguration(
                { sources, storage: { backend: "persistence", persistence: { ...persistence, url: "https://remote.invalid/persistence/mcp" } } },
                true,
                environment
            )
        ).toThrow("numeric loopback");
        expect(() => parseGatewayConfiguration({ sources, storage: { backend: "persistence", persistence } }, false, { ...environment, PERSIST: "private\nheader" })).toThrow(
            "credential is invalid"
        );
    });
});
