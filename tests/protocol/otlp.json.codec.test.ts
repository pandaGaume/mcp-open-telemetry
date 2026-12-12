import { Buffer } from "node:buffer";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
    countRecords,
    decodeExportRequest,
    decodeJsonExportRequest,
    encodeExportRequest,
    encodeJsonExportResponse,
    encodeJsonStatus,
    OtlpDecodeError,
    type OtlpObject,
    type TelemetrySignal,
} from "../../src/protocol/index.js";

const traceId = "0102030405060708090a0b0c0d0e0f10";
const spanId = "0102030405060708";
const stamp = "1796900000123456789";
const types = {
    logs: "opentelemetry.proto.collector.logs.v1.ExportLogsService",
    metrics: "opentelemetry.proto.collector.metrics.v1.ExportMetricsService",
    traces: "opentelemetry.proto.collector.trace.v1.ExportTraceService",
} as const;
const resource = { attributes: [{ key: "service.name", value: { stringValue: "json-protocol-test" } }], droppedAttributesCount: 1 };
const fixtures: Record<TelemetrySignal, OtlpObject> = {
    logs: {
        resourceLogs: [
            {
                resource,
                schemaUrl: "https://example.test/schema",
                scopeLogs: [
                    {
                        scope: { name: "test-scope", version: "1" },
                        logRecords: [
                            {
                                timeUnixNano: stamp,
                                observedTimeUnixNano: "18446744073709551615",
                                traceId,
                                spanId,
                                severityNumber: 12345,
                                flags: 257,
                                eventName: "test.record",
                                body: { arrayValue: { values: [{ intValue: "-9223372036854775808" }, { bytesValue: "AP8=" }, { doubleValue: "NaN" }] } },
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
                        metrics: [
                            {
                                name: "counter",
                                unit: "1",
                                sum: {
                                    aggregationTemporality: 2,
                                    isMonotonic: true,
                                    dataPoints: [{ startTimeUnixNano: stamp, timeUnixNano: "18446744073709551615", asInt: "9223372036854775807" }],
                                },
                            },
                            {
                                name: "distribution",
                                histogram: {
                                    aggregationTemporality: 1,
                                    dataPoints: [
                                        {
                                            timeUnixNano: stamp,
                                            count: "18446744073709551615",
                                            bucketCounts: ["1", "18446744073709551614"],
                                            explicitBounds: [1.25],
                                            sum: "Infinity",
                                            exemplars: [{ timeUnixNano: stamp, asDouble: 1.25, traceId, spanId }],
                                        },
                                    ],
                                },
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
                scopeSpans: [
                    {
                        scope: { name: "test-scope" },
                        spans: [
                            {
                                traceId,
                                spanId,
                                parentSpanId: "0807060504030201",
                                traceState: "vendor=opaque",
                                name: "operation",
                                kind: 2,
                                flags: 257,
                                startTimeUnixNano: stamp,
                                endTimeUnixNano: "18446744073709551615",
                                events: [{ name: "checkpoint", timeUnixNano: stamp }],
                                links: [{ traceId, spanId, flags: 769 }],
                                status: { code: 2, message: "expected application error" },
                            },
                        ],
                    },
                ],
            },
        ],
    },
};

function logJson(record: string): Buffer {
    return Buffer.from('{"resourceLogs":[{"scopeLogs":[{"logRecords":[' + record + "]}]}]}");
}

function firstLog(bytes: Uint8Array): OtlpObject {
    const root = decodeJsonExportRequest("logs", bytes);
    const resourceLogs = root.resourceLogs as OtlpObject[];
    const scopeLogs = resourceLogs[0]!.scopeLogs as OtlpObject[];
    return (scopeLogs[0]!.logRecords as OtlpObject[])[0]!;
}

function oracle(request: object): Record<string, unknown> {
    const script = fileURLToPath(new URL("google-oracle.py", import.meta.url));
    const result = spawnSync(process.env.PYTHON ?? "python", [script], {
        input: JSON.stringify(request),
        encoding: "utf8",
        env: { ...process.env, PYTHONUTF8: "1" },
        timeout: 10_000,
    });
    if (result.error || result.status !== 0) throw new Error("Google protobuf oracle failed");
    return JSON.parse(result.stdout) as Record<string, unknown>;
}

describe("official OTLP JSON codec", () => {
    for (const signal of ["logs", "metrics", "traces"] as const) {
        it(signal + ": uses the same official model as binary and Google protobuf", () => {
            const payload = decodeJsonExportRequest(signal, Buffer.from(JSON.stringify(fixtures[signal])));
            expect(payload).toEqual(fixtures[signal]);
            expect(countRecords(signal, payload)).toBe(signal === "metrics" ? 2 : 1);
            expect(decodeExportRequest(signal, encodeExportRequest(signal, payload))).toEqual(payload);
            const expected = oracle({ operation: "decode", type: types[signal] + "Request", bytes: Buffer.from(encodeExportRequest(signal, payload)).toString("base64") });
            expect(expected).toEqual(payload);
            expect(decodeJsonExportRequest(signal, Buffer.from(JSON.stringify(expected)))).toEqual(payload);
        });

        it(signal + ": encodes official full and partial-success responses", () => {
            expect(Buffer.from(encodeJsonExportResponse(signal)).toString()).toBe("{}");
            const rejectedField = signal === "logs" ? "rejectedLogRecords" : signal === "metrics" ? "rejectedDataPoints" : "rejectedSpans";
            const partial = { partialSuccess: { [rejectedField]: "3", errorMessage: "Rejected by admission" } };
            const encoded = encodeJsonExportResponse(signal, 3, "Rejected by admission");
            expect(JSON.parse(Buffer.from(encoded).toString())).toEqual(partial);
            const google = oracle({ operation: "encode", type: types[signal] + "Response", payload: partial });
            expect(oracle({ operation: "decode", type: types[signal] + "Response", bytes: google.bytes })).toEqual(partial);
            expect(JSON.parse(Buffer.from(encodeJsonExportResponse(signal, 0, "Warning only")).toString())).toEqual({
                partialSuccess: { [rejectedField]: "0", errorMessage: "Warning only" },
            });
        });
    }

    it("preserves bare and quoted 64-bit integers without binary64 rounding", () => {
        expect(firstLog(logJson('{"timeUnixNano":18446744073709551615,"observedTimeUnixNano":1.8446744073709551615e19,"body":{"intValue":-9223372036854775808}}'))).toEqual({
            timeUnixNano: "18446744073709551615",
            observedTimeUnixNano: "18446744073709551615",
            body: { intValue: "-9223372036854775808" },
        });
        expect(firstLog(logJson('{"timeUnixNano":"1.0e3","body":{"intValue":"9223372036854775807.0"},"flags":"4.294967295e9"}'))).toEqual({
            timeUnixNano: "1000",
            body: { intValue: "9223372036854775807" },
            flags: 4294967295,
        });
        expect(firstLog(logJson('{"timeUnixNano":-0,"body":{"intValue":"0e999999999999999999999"}}'))).toEqual({ timeUnixNano: "0", body: { intValue: "0" } });
    });

    it.each([
        '{"timeUnixNano":18446744073709551616}',
        '{"timeUnixNano":"18446744073709551616"}',
        '{"timeUnixNano":-1}',
        '{"body":{"intValue":9223372036854775808}}',
        '{"body":{"intValue":"-9223372036854775809"}}',
        '{"body":{"intValue":1.00000000000000000001}}',
        '{"body":{"intValue":"0.001"}}',
        '{"body":{"intValue":"1e999999999999999999999"}}',
        '{"body":{"intValue":""}}',
        '{"flags":4294967296}',
        '{"flags":-1}',
        '{"flags":true}',
    ])("rejects fractional, out-of-range or ill-typed integers: %s", (record) => {
        expect(() => firstLog(logJson(record))).toThrow(OtlpDecodeError);
    });

    it.each(['"SEVERITY_NUMBER_INFO"', '"9"', "true", "1.5", "2147483648"])("rejects noninteger numeric enum encoding: %s", (value) => {
        expect(() => firstLog(logJson('{"severityNumber":' + value + "}"))).toThrow(OtlpDecodeError);
    });

    it("keeps unknown numeric enums, ignoring unknown fields and original proto names", () => {
        const body = logJson(
            '{"time_unix_nano":"999","severity_number":9,"severityNumber":12345,"unknown":{"malformedKnownName":{"intValue":false}},"body":{"doubleValue":"1.25e2","future":42}}'
        );
        expect(firstLog(body)).toEqual({ severityNumber: 12345, body: { doubleValue: 125 } });
        const unknown = Buffer.from('{"resource_logs":[{"scope_logs":[]}],"future":[1,2,3],"__proto__":{"polluted":true},"constructor":{"prototype":{"polluted":true}}}');
        expect(decodeJsonExportRequest("logs", unknown)).toEqual({});
        expect(Object.hasOwn({}, "polluted")).toBe(false);
    });

    it("normalizes case-insensitive hexadecimal identifiers in spans, links and exemplars", () => {
        for (const signal of ["logs", "metrics", "traces"] as const) {
            const input = JSON.stringify(fixtures[signal]).replaceAll(traceId, traceId.toUpperCase());
            expect(decodeJsonExportRequest(signal, Buffer.from(input))).toEqual(fixtures[signal]);
        }
        expect(firstLog(logJson('{"spanId":"ABCDEF1234567890","traceId":""}'))).toEqual({ spanId: "abcdef1234567890", traceId: "" });
        expect(() => firstLog(logJson('{"traceId":"AQIDBA=="}'))).toThrow(OtlpDecodeError);
        expect(() => firstLog(logJson('{"spanId":"abc"}'))).toThrow(OtlpDecodeError);
    });

    it.each(["AP8=", "AP8", "AP_=", "AP_"])("accepts and normalizes standard or URL-safe base64 bytes: %s", (encoded) => {
        expect(firstLog(logJson(JSON.stringify({ body: { bytesValue: encoded } })))).toEqual({ body: { bytesValue: "AP8=" } });
    });

    it.each(["A", "A===", "AP8==", "AP=8", " AP8=", "AP8!", "++__"])("rejects invalid base64: %s", (encoded) => {
        expect(() => firstLog(logJson(JSON.stringify({ body: { bytesValue: encoded } })))).toThrow(OtlpDecodeError);
    });

    it("preserves special floats as JSON strings and ordinary numeric strings as numbers", () => {
        for (const value of ["NaN", "Infinity", "-Infinity", "-1.25e2"] as const) {
            expect(firstLog(logJson(JSON.stringify({ body: { doubleValue: value } })))).toEqual({ body: { doubleValue: value === "-1.25e2" ? -125 : value } });
        }
        expect(Object.is((firstLog(logJson('{"body":{"doubleValue":-0}}')).body as OtlpObject).doubleValue, -0)).toBe(true);
    });

    it.each(['"nan"', '"inf"', '""', "1e9999", '"1e9999"', "true"])("rejects invalid or overflowing floating point values: %s", (value) => {
        expect(() => firstLog(logJson('{"body":{"doubleValue":' + value + "}}"))).toThrow(OtlpDecodeError);
    });

    it("applies last-key-wins, omits null fields and rejects ambiguous oneofs", () => {
        expect(firstLog(logJson('{"timeUnixNano":9007199254740993,"timeUnixNano":9007199254740995,"body":{"intValue":null,"stringValue":""},"attributes":null}'))).toEqual({
            timeUnixNano: "9007199254740995",
            body: { stringValue: "" },
        });
        expect(() => firstLog(logJson('{"body":{"stringValue":"first","intValue":"2","stringValue":"last"}}'))).toThrow(OtlpDecodeError);
        expect(() => firstLog(logJson('{"attributes":[null]}'))).toThrow(OtlpDecodeError);
        expect(decodeJsonExportRequest("logs", Buffer.from('{"resourceLogs":null}'))).toEqual({});
    });

    it.each([
        "null",
        "[]",
        "true",
        "0",
        "{} trailing",
        '{"resourceLogs":{}}',
        '{"resourceLogs":[1]}',
        '{"resourceLogs":[{"scopeLogs":[{"logRecords":[{"severityText":1}]}]}]}',
        '{"resourceLogs":[{"scopeLogs":[{"logRecords":[{"body":{"stringValue":"\\ud800"}}]}]}]}',
    ])("rejects malformed or ill-typed messages without exposing content: %s", (text) => {
        expect(() => decodeJsonExportRequest("logs", Buffer.from(text))).toThrow(OtlpDecodeError);
    });

    it("rejects invalid UTF-8 rather than replacing source bytes", () => {
        expect(() => decodeJsonExportRequest("logs", Buffer.from([0x7b, 0x22, 0xc3, 0x28, 0x22, 0x3a, 0x31, 0x7d]))).toThrow(/UTF-8/);
        const secret = '{"sensitive":"DO_NOT_ECHO"';
        expect(() => decodeJsonExportRequest("logs", Buffer.from(secret))).toThrow(/^Invalid OTLP JSON syntax$/);
    });

    it("accepts valid Unicode and ignores quoted JSON punctuation in the nesting preflight", () => {
        const value = 'café 🦦 {[ "\\ ' + "{}[]".repeat(100);
        expect(firstLog(logJson(JSON.stringify({ body: { stringValue: value } })))).toEqual({ body: { stringValue: value } });
    });

    it("bounds aggregate record count across separate repeated fields", () => {
        const resource = { scopeLogs: [{ logRecords: Array.from({ length: 50_001 }, () => ({})) }] };
        expect(() => decodeJsonExportRequest("logs", Buffer.from(JSON.stringify({ resourceLogs: [resource, resource] })))).toThrow(/record count/);
    });

    it("enforces byte, field, nesting and repeated-element budgets, including unknown fields", () => {
        const decode = (text: string, limits: Parameters<typeof decodeJsonExportRequest>[2]) => decodeJsonExportRequest("logs", Buffer.from(text), limits);
        expect(() => decode("{}", { maxMessageBytes: 1 })).toThrow(/byte limit/);
        expect(() => decode('{"future":{"deep":{"value":true}}}', { maxDepth: 0 })).toThrow(/nesting/);
        expect(() => decode('{"future":[1,2,3,4]}', { maxFields: 3 })).toThrow(/budget/);
        expect(() => decode('{"resourceLogs":[{},{}]}', { maxPackedElements: 1 })).toThrow(/element limit/);
        expect(() => decode(logJson('{"body":{"stringValue":"café"}}').toString(), { maxFieldBytes: 4 })).toThrow(/field byte/);
        expect(() => decode(logJson('{"body":{"bytesValue":"AP8="}}').toString(), { maxFieldBytes: 1 })).toThrow(/field byte/);
        expect(() => decodeJsonExportRequest("logs", Buffer.from("{}"), { maxDepth: -1 })).toThrow(RangeError);
        expect(decode("{}", { maxDepth: 0, maxFields: 0 })).toEqual({});
    });

    it("preserves all metric kinds, datapoint oneofs and exact histogram counts", () => {
        const metrics = [
            { gauge: { dataPoints: [{ asDouble: "NaN" }, { asDouble: "Infinity" }, { asDouble: "-Infinity" }] } },
            { sum: { dataPoints: [{ asInt: "-9223372036854775808" }], aggregationTemporality: 2, isMonotonic: true } },
            { histogram: { dataPoints: [{ count: "18446744073709551615", bucketCounts: ["18446744073709551615"], explicitBounds: [] }] } },
            { exponentialHistogram: { dataPoints: [{ scale: -1, zeroCount: "1", positive: { offset: -3, bucketCounts: ["2"] } }] } },
            { summary: { dataPoints: [{ count: "3", sum: "Infinity", quantileValues: [{ quantile: 0.9, value: 1.25 }] }] } },
        ];
        const payload = { resourceMetrics: [{ scopeMetrics: [{ metrics }] }] };
        expect(decodeJsonExportRequest("metrics", Buffer.from(JSON.stringify(payload)))).toEqual(payload);
        expect(countRecords("metrics", payload)).toBe(7);
        expect(() => decodeJsonExportRequest("metrics", Buffer.from('{"resourceMetrics":[{"scopeMetrics":[{"metrics":[{"gauge":{},"sum":{}}]}]}]}'))).toThrow(/oneof/);
    });

    it("encodes google.rpc.Status and validates response counts", () => {
        expect(JSON.parse(Buffer.from(encodeJsonStatus(3, "Invalid payload")).toString())).toEqual({ code: 3, message: "Invalid payload" });
        expect(() => encodeJsonStatus(2 ** 31, "Invalid")).toThrow(RangeError);
        expect(() => encodeJsonExportResponse("logs", -1)).toThrow(RangeError);
        expect(() => encodeJsonExportResponse("logs", Number.MAX_SAFE_INTEGER + 1)).toThrow(RangeError);
    });
});
