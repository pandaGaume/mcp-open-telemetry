import { Buffer } from "node:buffer";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { PBWriter, WireType } from "@cyanmycelium/protobuf";
import { countRecords, decodeExportRequest, encodeExportRequest, encodeExportResponse, encodeStatus, OtlpDecodeError } from "../../src/protocol/index.js";
import type { OtlpObject, TelemetrySignal } from "../../src/protocol/index.js";

const traceId = "0102030405060708090a0b0c0d0e0f10";
const spanId = "0102030405060708";
const stamp = "1796900000123456789";
const attribute = { key: "service.name", value: { stringValue: "protocol-test" } };
const resource = { attributes: [attribute], droppedAttributesCount: 2 };
const scope = { name: "test-instrumentation", version: "1.2.3", attributes: [{ key: "scope", value: { intValue: "9223372036854775807" } }] };
const fixtures: Record<TelemetrySignal, OtlpObject> = {
    logs: {
        resourceLogs: [
            {
                resource,
                schemaUrl: "https://opentelemetry.io/schemas/1.45.0",
                scopeLogs: [
                    {
                        scope,
                        schemaUrl: "scope-schema",
                        logRecords: [
                            {
                                timeUnixNano: stamp,
                                observedTimeUnixNano: "18446744073709551615",
                                severityNumber: 17,
                                severityText: "ERROR",
                                eventName: "test.record",
                                body: {
                                    kvlistValue: {
                                        values: [
                                            { key: "binary", value: { bytesValue: "AP8=" } },
                                            { key: "nested", value: { arrayValue: { values: [{ boolValue: true }, { doubleValue: "NaN" }, { stringValue: "café" }] } } },
                                        ],
                                    },
                                },
                                attributes: [{ key: "counter", value: { intValue: "-9223372036854775808" } }],
                                flags: 257,
                                traceId,
                                spanId,
                            },
                        ],
                    },
                ],
            },
        ],
    },
    traces: {
        resourceSpans: [
            {
                resource,
                schemaUrl: "resource-schema",
                scopeSpans: [
                    {
                        scope,
                        schemaUrl: "scope-schema",
                        spans: [
                            {
                                traceId,
                                spanId,
                                parentSpanId: "0807060504030201",
                                traceState: "test=value",
                                name: "operation",
                                kind: 2,
                                startTimeUnixNano: stamp,
                                endTimeUnixNano: "1796900001123456789",
                                attributes: [attribute],
                                events: [{ timeUnixNano: stamp, name: "checkpoint", attributes: [attribute] }],
                                links: [{ traceId, spanId, traceState: "test=link", attributes: [attribute], flags: 769 }],
                                status: { code: 2, message: "expected error" },
                                flags: 257,
                            },
                        ],
                    },
                ],
            },
        ],
    },
    metrics: {
        resourceMetrics: [
            {
                resource,
                scopeMetrics: [
                    {
                        scope,
                        metrics: [
                            {
                                name: "gauge",
                                unit: "Cel",
                                gauge: {
                                    dataPoints: [
                                        { timeUnixNano: stamp, asDouble: 1.5, attributes: [attribute], exemplars: [{ timeUnixNano: stamp, asDouble: 1.5, traceId, spanId }] },
                                    ],
                                },
                            },
                            {
                                name: "sum",
                                unit: "1",
                                sum: {
                                    aggregationTemporality: 2,
                                    isMonotonic: true,
                                    dataPoints: [{ startTimeUnixNano: "1796899999123456789", timeUnixNano: stamp, asInt: "9223372036854775807" }],
                                },
                            },
                            {
                                name: "histogram",
                                histogram: {
                                    aggregationTemporality: 1,
                                    dataPoints: [
                                        {
                                            timeUnixNano: stamp,
                                            count: "18446744073709551615",
                                            sum: 0,
                                            bucketCounts: ["1", "18446744073709551614"],
                                            explicitBounds: [1.5],
                                            min: 0,
                                            max: 1.5,
                                        },
                                    ],
                                },
                            },
                            {
                                name: "exponential",
                                exponentialHistogram: {
                                    aggregationTemporality: 2,
                                    dataPoints: [
                                        {
                                            timeUnixNano: stamp,
                                            count: "3",
                                            sum: 5,
                                            scale: -1,
                                            zeroCount: "1",
                                            positive: { offset: -3, bucketCounts: ["1"] },
                                            negative: { offset: 2, bucketCounts: ["1"] },
                                            zeroThreshold: 0.001,
                                        },
                                    ],
                                },
                            },
                            { name: "summary", summary: { dataPoints: [{ timeUnixNano: stamp, count: "2", sum: 5, quantileValues: [{ quantile: 0.5, value: 2.5 }] }] } },
                        ],
                    },
                ],
            },
        ],
    },
};

function officialType(signal: TelemetrySignal, suffix = "Request"): string {
    const name = signal === "logs" ? "Logs" : signal === "metrics" ? "Metrics" : "Trace";
    const packageSignal = signal === "traces" ? "trace" : signal;
    return `opentelemetry.proto.collector.${packageSignal}.v1.Export${name}Service${suffix}`;
}

function oracle(request: object): Record<string, unknown> {
    const script = fileURLToPath(new URL("google-oracle.py", import.meta.url));
    const result = spawnSync(process.env.PYTHON ?? "python", [script], {
        input: JSON.stringify(request),
        encoding: "utf8",
        env: { ...process.env, PYTHONUTF8: "1" },
        timeout: 10_000,
    });
    if (result.error || result.status !== 0) throw new Error(`Google protobuf oracle failed: ${result.error?.message ?? result.stderr}`);
    return JSON.parse(result.stdout) as Record<string, unknown>;
}

function wrappedLog(body: Uint8Array): Uint8Array {
    const root = new PBWriter();
    root.writeTag(1, WireType.LEN);
    root.writeSubMessage((resourceLogs) => {
        resourceLogs.writeTag(2, WireType.LEN);
        resourceLogs.writeSubMessage((scopeLogs) => {
            scopeLogs.writeTag(2, WireType.LEN);
            scopeLogs.writeBytes(body);
        });
    });
    return root.finish();
}

describe("official OTLP binary messages through cyan-protobuf", () => {
    for (const signal of ["logs", "metrics", "traces"] as const) {
        it(`${signal}: preserves official fields and exact 64-bit values`, () => {
            const bytes = encodeExportRequest(signal, fixtures[signal]);
            expect(decodeExportRequest(signal, bytes)).toEqual(fixtures[signal]);
            expect(countRecords(signal, fixtures[signal])).toBe(signal === "metrics" ? 5 : 1);
        });

        it(`${signal}: interoperates in both directions with Google protobuf`, () => {
            const type = officialType(signal);
            const ours = encodeExportRequest(signal, fixtures[signal]);
            const googleDecoded = oracle({ operation: "decode", type, bytes: Buffer.from(ours).toString("base64") });
            const googleEncoded = oracle({ operation: "encode", type, payload: fixtures[signal] });
            const theirs = decodeExportRequest(signal, Buffer.from(googleEncoded.bytes as string, "base64"));
            // Google omits implicit scalar defaults; binary presence is tested separately.
            expect(theirs).toEqual(googleDecoded);
            expect(googleDecoded).toEqual(oracle({ operation: "decode", type, bytes: googleEncoded.bytes }));
        });

        it(`${signal}: emits standard full and partial success`, () => {
            expect(encodeExportResponse(signal)).toEqual(new Uint8Array());
            const result = oracle({
                operation: "decode",
                type: officialType(signal, "Response"),
                bytes: Buffer.from(encodeExportResponse(signal, 3, "Rejected by policy")).toString("base64"),
            });
            const count = signal === "logs" ? "rejectedLogRecords" : signal === "metrics" ? "rejectedDataPoints" : "rejectedSpans";
            expect(result).toEqual({ partialSuccess: { [count]: "3", errorMessage: "Rejected by policy" } });
        });
    }

    it("encodes google.rpc.Status instead of a custom REST error", () => {
        expect(oracle({ operation: "decode", type: "google.rpc.Status", bytes: Buffer.from(encodeStatus(3, "Invalid payload")).toString("base64") })).toEqual({
            code: 3,
            message: "Invalid payload",
        });
    });

    it("merges duplicate nested messages and applies last-oneof-wins", () => {
        const log = new PBWriter();
        for (const [field, value] of [
            [1, "first"],
            [3, "7"],
            [1, "last"],
        ] as const) {
            log.writeTag(5, WireType.LEN);
            log.writeSubMessage((body) => {
                body.writeTag(field, field === 3 ? WireType.VARINT : WireType.LEN);
                if (field === 3) body.writeInt64BigInt(BigInt(value));
                else body.writeString(value);
            });
        }
        log.writeTag(3, WireType.LEN);
        log.writeString("INFO");
        log.writeTag(99, WireType.VARINT);
        log.writeUint32(123);
        const bytes = wrappedLog(log.finish());
        const decoded = decodeExportRequest("logs", bytes);
        const expected = { resourceLogs: [{ scopeLogs: [{ logRecords: [{ body: { stringValue: "last" }, severityText: "INFO" }] }] }] };
        expect(decoded).toEqual(expected);
        expect(oracle({ operation: "decode", type: officialType("logs"), bytes: Buffer.from(bytes).toString("base64") })).toEqual(expected);
    });

    it("preserves unknown enum values", () => {
        const payload = { resourceLogs: [{ scopeLogs: [{ logRecords: [{ severityNumber: 12345 }] }] }] };
        expect(decodeExportRequest("logs", encodeExportRequest("logs", payload))).toEqual(payload);
    });

    it("merges singular message fragments instead of replacing their content", () => {
        const writer = new PBWriter();
        writer.writeTag(1, WireType.LEN);
        writer.writeSubMessage((resourceLogs) => {
            resourceLogs.writeTag(2, WireType.LEN);
            resourceLogs.writeSubMessage((scopeLogs) => {
                for (const [field, text] of [
                    [1, "instrumentation"],
                    [2, "2.0"],
                ] as const) {
                    scopeLogs.writeTag(1, WireType.LEN);
                    scopeLogs.writeSubMessage((scope) => {
                        scope.writeTag(field, WireType.LEN);
                        scope.writeString(text);
                    });
                }
            });
        });
        const bytes = writer.finish();
        const expected = { resourceLogs: [{ scopeLogs: [{ scope: { name: "instrumentation", version: "2.0" } }] }] };
        expect(decodeExportRequest("logs", bytes)).toEqual(expected);
        expect(oracle({ operation: "decode", type: officialType("logs"), bytes: Buffer.from(bytes).toString("base64") })).toEqual(expected);
    });

    it("distinguishes present optional zero from an absent optional field", () => {
        const payload = { resourceMetrics: [{ scopeMetrics: [{ metrics: [{ histogram: { dataPoints: [{ sum: 0, min: 0 }] } }] }] }] };
        const decoded = decodeExportRequest("metrics", encodeExportRequest("metrics", payload));
        expect(decoded).toEqual(payload);
        expect(oracle({ operation: "decode", type: officialType("metrics"), bytes: Buffer.from(encodeExportRequest("metrics", payload)).toString("base64") })).toEqual(payload);
    });

    it("accepts packed and unpacked histogram primitives in the same field", () => {
        const writer = new PBWriter();
        const nested = (target: PBWriter, path: number[], emit: (leaf: PBWriter) => void): void => {
            if (!path.length) {
                emit(target);
                return;
            }
            target.writeTag(path[0]!, WireType.LEN);
            target.writeSubMessage((child) => nested(child, path.slice(1), emit));
        };
        // ResourceMetrics -> ScopeMetrics -> Metric -> Histogram -> data point.
        nested(writer, [1, 2, 2, 9, 1], (point) => {
            point.writeTag(6, WireType.FIXED64);
            point.writeFixed64BigInt(1n);
            point.writeTag(6, WireType.LEN);
            point.writePacked([18446744073709551614n], (packed, item) => packed.writeFixed64BigInt(item));
            point.writeTag(7, WireType.FIXED64);
            point.writeDouble(1.5);
        });
        const bytes = writer.finish();
        const expected = {
            resourceMetrics: [{ scopeMetrics: [{ metrics: [{ histogram: { dataPoints: [{ bucketCounts: ["1", "18446744073709551614"], explicitBounds: [1.5] }] } }] }] }],
        };
        expect(decodeExportRequest("metrics", bytes)).toEqual(expected);
        expect(oracle({ operation: "decode", type: officialType("metrics"), bytes: Buffer.from(bytes).toString("base64") })).toEqual(expected);
    });

    it("rejects malformed, truncated and wrong-wire messages", () => {
        for (const bytes of [Uint8Array.of(0), Uint8Array.of(10, 5, 1), Uint8Array.of(8, 1), Uint8Array.of(10, 1, 128)])
            expect(() => decodeExportRequest("logs", bytes)).toThrow(OtlpDecodeError);
    });

    it("enforces message, depth, field and packed element budgets", () => {
        const bytes = encodeExportRequest("logs", fixtures.logs);
        expect(() => decodeExportRequest("logs", bytes, { maxMessageBytes: 2 })).toThrow(OtlpDecodeError);
        expect(() => decodeExportRequest("logs", bytes, { maxDepth: 1 })).toThrow(OtlpDecodeError);
        expect(() => decodeExportRequest("logs", bytes, { maxFields: 3 })).toThrow(OtlpDecodeError);
        expect(() => decodeExportRequest("metrics", encodeExportRequest("metrics", fixtures.metrics), { maxPackedElements: 1 })).toThrow(OtlpDecodeError);
    });

    it("rejects unsafe integer input and conflicting oneof alternatives", () => {
        expect(() => encodeExportRequest("logs", { resourceLogs: [{ scopeLogs: [{ logRecords: [{ timeUnixNano: Number(stamp) }] }] }] })).toThrow(TypeError);
        expect(() => encodeExportRequest("logs", { resourceLogs: [{ scopeLogs: [{ logRecords: [{ body: { stringValue: "a", intValue: "1" } }] }] }] })).toThrow(TypeError);
    });
});
