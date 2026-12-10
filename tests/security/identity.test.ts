import { describe, expect, it } from "vitest";
import { parseGatewayConfiguration } from "../../src/configuration/index.js";
import { OtlpHttpReceiver } from "../../src/receiver/index.js";
import { MemoryTelemetryStore } from "../../src/storage/index.js";
import { IngestionPipeline } from "../../src/ingestion/index.js";
import { telemetryTenantId } from "../../src/mcp/index.js";
import { logs, QUERY } from "../storage/fixtures.js";

describe("identity validation at ingress configuration", () => {
    it.each([".", "..", "*", "**", "a*b", " padded", "control\u0085", "\ud800"])("rejects an unaddressable source/tenant before a listener can start: %j", (identity) => {
        expect(() => telemetryTenantId(identity)).toThrow();
        for (const key of ["sourceId", "tenantId"] as const) {
            const source = { sourceId: "source-a", tenantId: "tenant-a", tokenEnv: "TEST_TOKEN", [key]: identity };
            expect(() => parseGatewayConfiguration({ sources: [source] }, false, { TEST_TOKEN: "test-ingestion-secret" })).toThrow();
            const direct = { sourceId: "source-a", tenantId: "tenant-a", token: "test-ingestion-secret", [key]: identity };
            expect(
                () =>
                    new OtlpHttpReceiver(
                        {
                            async ingest() {
                                return { accepted: 0, rejected: 0 };
                            },
                        },
                        { port: 0, sources: [direct] }
                    )
            ).toThrow();
        }
    });

    it("does not apply authenticated-identity restrictions to descriptive resource attributes", async () => {
        const store = new MemoryTelemetryStore();
        try {
            const resource = {
                attributes: [
                    { key: "service.name", value: { stringValue: ".." } },
                    { key: "tenant.label", value: { stringValue: " descriptive label " } },
                ],
            };
            const batch = logs(["1"], { resource });
            expect(await new IngestionPipeline(store).ingest(batch)).toEqual({ accepted: 1, rejected: 0 });
            expect((await store.query("logs", QUERY)).items[0]?.resource).toEqual(resource);
        } finally {
            await store.close();
        }
    });
});
