import type { OtlpObject, TelemetrySignal } from "../../src/protocol/index.js";
import type { ITelemetryEnvelope, ITelemetryQuery } from "../../src/contract/index.js";

/** Synthetic official-shaped protocol data. This fixture is not a live agent capture. */
export const RESOURCE: OtlpObject = {
    attributes: [
        { key: "service.name", value: { stringValue: "sample" } },
        { key: "service.namespace", value: { stringValue: "example" } },
        { key: "service.instance.id", value: { stringValue: "one" } },
    ],
};

export function envelope(
    signal: TelemetrySignal,
    items: OtlpObject[],
    options: { tenantId?: string; sourceId?: string; ingestionId?: string; resource?: OtlpObject } = {}
): ITelemetryEnvelope {
    const resourceKey = signal === "logs" ? "resourceLogs" : signal === "metrics" ? "resourceMetrics" : "resourceSpans";
    const scopeKey = signal === "logs" ? "scopeLogs" : signal === "metrics" ? "scopeMetrics" : "scopeSpans";
    const itemKey = signal === "logs" ? "logRecords" : signal === "metrics" ? "metrics" : "spans";
    return {
        ingestionId: options.ingestionId ?? "synthetic",
        receivedAt: "2026-12-10T12:00:00.000000001Z",
        tenantId: options.tenantId ?? "tenant-a",
        sourceId: options.sourceId ?? "source-a",
        signal,
        transport: "otlp-http",
        payload: {
            [resourceKey]: [
                {
                    resource: options.resource ?? RESOURCE,
                    schemaUrl: "https://opentelemetry.io/schemas/1.39.0",
                    [scopeKey]: [{ scope: { name: "synthetic-scope", version: "1.0" }, schemaUrl: "https://example.test/scope", [itemKey]: items }],
                },
            ],
        },
    };
}

export function logs(times: string[], options: Parameters<typeof envelope>[2] = {}): ITelemetryEnvelope {
    return envelope(
        "logs",
        times.map((timeUnixNano) => ({ timeUnixNano, eventName: "synthetic.event", severityNumber: 9, attributes: [{ key: "kind", value: { stringValue: "test" } }] })),
        options
    );
}

export const QUERY: ITelemetryQuery = { tenantId: "tenant-a", from: "0", to: "18446744073709551615" };
