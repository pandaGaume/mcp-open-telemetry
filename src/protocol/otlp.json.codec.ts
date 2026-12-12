import { Buffer } from "node:buffer";
import { TextDecoder } from "node:util";
import type { IPBReaderOptions } from "@cyanmycelium/protobuf";
import { OTLP_SCHEMA } from "./generated/otlp.generated.js";
import { countRecords, OtlpDecodeError } from "./otlp.codec.js";
import type { FieldDescriptor, MessageDescriptor, OtlpObject, OtlpValue, TelemetrySignal } from "./types.js";

const SIGNAL_TYPES = {
    logs: "opentelemetry.proto.collector.logs.v1.ExportLogsService",
    metrics: "opentelemetry.proto.collector.metrics.v1.ExportMetricsService",
    traces: "opentelemetry.proto.collector.trace.v1.ExportTraceService",
} as const;
const HEX_IDS = new Set(["traceId", "spanId", "parentSpanId"]);
const DECIMAL = /^(-?)(0|[1-9]\d*)(?:\.(\d+))?(?:[eE]([+-]?\d+))?$/;
const INVALID_UNICODE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/u;
const DEFAULT_LIMITS: Required<IPBReaderOptions> = {
    maxMessageBytes: 16 * 1024 * 1024,
    maxFieldBytes: 16 * 1024 * 1024,
    maxDepth: 64,
    maxFields: 1_000_000,
    maxPackedElements: 100_000,
};
const MAX_RECORDS = 100_000;
const fieldsByName = new Map<string, Map<string, FieldDescriptor>>();
for (const schema of Object.values(OTLP_SCHEMA.messages)) fieldsByName.set(schema.name, new Map(schema.fields.map((field) => [field.name, field])));

/** Preserve each numeric token before JSON.parse's binary64 value loses precision. */
class JsonNumber {
    public constructor(public readonly source: string) {}
}

function invalid(message: string): never {
    throw new OtlpDecodeError(message);
}

function descriptor(type: string): MessageDescriptor {
    const schema = OTLP_SCHEMA.messages[type];
    if (!schema) throw new Error("Unknown generated OTLP message type");
    return schema;
}

function isObject(value: unknown): value is Record<string, unknown> {
    return value !== null && typeof value === "object" && !Array.isArray(value) && !(value instanceof JsonNumber);
}

function limitsOf(options: IPBReaderOptions): Required<IPBReaderOptions> {
    const limits = { ...DEFAULT_LIMITS, ...options };
    for (const [name, value] of Object.entries(limits)) {
        if (!Number.isSafeInteger(value) || value < 0 || value > (name === "maxDepth" ? 1024 : 2 ** 31 - 1)) throw new RangeError("Invalid OTLP JSON resource limit");
    }
    return limits;
}

/** Bound allocations and nesting before the native parser builds even unknown fields. */
function preflight(text: string, limits: Required<IPBReaderOptions>): void {
    let depth = 0;
    let separators = 0;
    let quoted = false;
    let escaped = false;
    for (const character of text) {
        if (quoted) {
            if (escaped) escaped = false;
            else if (character === "\\") escaped = true;
            else if (character === '"') quoted = false;
        } else if (character === '"') quoted = true;
        else if (character === "{" || character === "[") {
            // Repeated message fields add an array as well as a message container.
            if (++depth > (limits.maxDepth + 1) * 2) invalid("OTLP JSON nesting limit exceeded");
        } else if (character === "}" || character === "]") depth--;
        else if ((character === ":" || character === ",") && ++separators > limits.maxFields * 2) invalid("OTLP JSON field budget exceeded");
    }
}

function parseJson(bytes: Uint8Array, limits: Required<IPBReaderOptions>): unknown {
    if (bytes.byteLength > limits.maxMessageBytes) invalid("OTLP JSON message byte limit exceeded");
    let text: string;
    try {
        text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
    } catch {
        return invalid("Invalid OTLP JSON UTF-8");
    }
    preflight(text, limits);
    let fields = 0;
    try {
        return JSON.parse(text, (_key: string, value: unknown, context?: { source?: string }): unknown => {
            if (++fields > limits.maxFields + 1) invalid("OTLP JSON field budget exceeded");
            if (typeof value !== "number") return value;
            if (!context?.source) invalid("OTLP JSON requires a runtime with JSON.parse source context");
            return new JsonNumber(context.source);
        });
    } catch (error) {
        if (error instanceof OtlpDecodeError) throw error;
        return invalid("Invalid OTLP JSON syntax");
    }
}

/** Parse decimal/exponent notation exactly, constructing at most a 20-digit bigint. */
function integer(value: unknown, minimum: bigint, maximum: bigint): bigint {
    const source = value instanceof JsonNumber ? value.source : typeof value === "string" ? value : "";
    const match = DECIMAL.exec(source);
    if (!match) return invalid("Invalid OTLP JSON integer");
    const fraction = match[3] ?? "";
    let digits = (match[2]! + fraction).replace(/^0+/, "");
    if (!digits) return 0n;
    const exponent = match[4] === undefined ? 0 : Number(match[4]);
    const shift = exponent - fraction.length;
    if (shift < 0) {
        const end = digits.length + shift;
        if (end < 0 || /[1-9]/.test(digits.slice(end))) return invalid("OTLP JSON integer has a fractional value");
        digits = digits.slice(0, end);
    } else {
        if (digits.length + shift > 20) return invalid("OTLP JSON integer is outside its field range");
        digits += "0".repeat(shift);
    }
    if (digits.length > 20) return invalid("OTLP JSON integer is outside its field range");
    const result = BigInt((match[1] ?? "") + digits);
    if (result < minimum || result > maximum) return invalid("OTLP JSON integer is outside its field range");
    return result;
}

function floating(value: unknown, singlePrecision: boolean): OtlpValue {
    if (value === "NaN" || value === "Infinity" || value === "-Infinity") return value;
    const source = value instanceof JsonNumber ? value.source : typeof value === "string" ? value : "";
    if (!DECIMAL.test(source)) return invalid("Invalid OTLP JSON floating point value");
    const result = singlePrecision ? Math.fround(Number(source)) : Number(source);
    if (!Number.isFinite(result)) return invalid("OTLP JSON floating point value is outside its field range");
    return result;
}

function bytesValue(value: unknown, field: FieldDescriptor, limits: Required<IPBReaderOptions>): string {
    if (typeof value !== "string") return invalid("Invalid OTLP JSON byte string");
    if (HEX_IDS.has(field.name)) {
        if (!/^(?:[\da-fA-F]{2})*$/.test(value)) return invalid("Invalid OTLP JSON hexadecimal identifier");
        if (value.length / 2 > limits.maxFieldBytes) return invalid("OTLP JSON field byte limit exceeded");
        return value.toLowerCase();
    }
    if (!/^[A-Za-z\d+/]*={0,2}$/.test(value) && !/^[A-Za-z\d_-]*={0,2}$/.test(value)) return invalid("Invalid OTLP JSON base64 bytes");
    const unpadded = value.replace(/=+$/, "");
    const remainder = unpadded.length % 4;
    if (remainder === 1 || (value.includes("=") && (value.length % 4 !== 0 || value.length - unpadded.length !== (4 - remainder) % 4)))
        return invalid("Invalid OTLP JSON base64 padding");
    const bytes = Buffer.from(unpadded.replace(/-/g, "+").replace(/_/g, "/"), "base64");
    if (bytes.byteLength > limits.maxFieldBytes) return invalid("OTLP JSON field byte limit exceeded");
    return bytes.toString("base64");
}

function scalar(value: unknown, field: FieldDescriptor, limits: Required<IPBReaderOptions>): OtlpValue {
    if (Object.hasOwn(OTLP_SCHEMA.enums, field.type)) {
        if (!(value instanceof JsonNumber)) return invalid("OTLP JSON enum fields require numeric values");
        return Number(integer(value, -(2n ** 31n), 2n ** 31n - 1n));
    }
    switch (field.type) {
        case "int64":
        case "sint64":
        case "sfixed64":
            return integer(value, -(2n ** 63n), 2n ** 63n - 1n).toString();
        case "uint64":
        case "fixed64":
            return integer(value, 0n, 2n ** 64n - 1n).toString();
        case "int32":
        case "sint32":
        case "sfixed32":
            return Number(integer(value, -(2n ** 31n), 2n ** 31n - 1n));
        case "uint32":
        case "fixed32":
            return Number(integer(value, 0n, 2n ** 32n - 1n));
        case "double":
            return floating(value, false);
        case "float":
            return floating(value, true);
        case "bytes":
            return bytesValue(value, field, limits);
        case "string":
            if (typeof value !== "string" || INVALID_UNICODE.test(value)) return invalid("Invalid OTLP JSON string");
            if (Buffer.byteLength(value, "utf8") > limits.maxFieldBytes) return invalid("OTLP JSON field byte limit exceeded");
            return value;
        case "bool":
            if (typeof value !== "boolean") return invalid("Invalid OTLP JSON boolean");
            return value;
        default:
            throw new Error("Unsupported generated OTLP scalar");
    }
}

function message(type: string, input: unknown, limits: Required<IPBReaderOptions>, depth = 0): OtlpObject {
    if (!isObject(input)) return invalid("OTLP JSON message fields must be objects");
    if (depth > limits.maxDepth) return invalid("OTLP JSON nesting limit exceeded");
    const fields = fieldsByName.get(descriptor(type).name)!;
    const output: OtlpObject = {};
    const groups = new Set<string>();
    for (const [name, value] of Object.entries(input)) {
        // OTLP deliberately accepts only lowerCamelCase and ignores unknown names.
        const field = fields.get(name);
        if (!field || value === null) continue;
        if (field.oneof) {
            // Native JSON key collapse cannot retain the full original field order.
            if (groups.has(field.oneof)) return invalid("Multiple OTLP JSON oneof alternatives supplied");
            groups.add(field.oneof);
        }
        const nested = Object.hasOwn(OTLP_SCHEMA.messages, field.type);
        const decode = (item: unknown): OtlpValue => {
            if (item === null) return invalid("OTLP JSON repeated fields cannot contain null");
            return nested ? message(field.type, item, limits, depth + 1) : scalar(item, field, limits);
        };
        if (field.repeated) {
            if (!Array.isArray(value)) return invalid("OTLP JSON repeated fields must be arrays");
            if (value.length > limits.maxPackedElements) return invalid("OTLP JSON repeated element limit exceeded");
            output[name] = value.map(decode);
        } else output[name] = decode(value);
    }
    return output;
}

/**
 * Decode official OTLP/JSON into the same representation as binary OTLP.
 * Numeric 64-bit tokens are preserved exactly; unknown fields are discarded.
 * Requires JSON.parse source context, available in the supported Node 22 runtime.
 */
export function decodeJsonExportRequest(signal: TelemetrySignal, bytes: Uint8Array, options: IPBReaderOptions = {}): OtlpObject {
    const limits = limitsOf(options);
    const output = message(SIGNAL_TYPES[signal] + "Request", parseJson(bytes, limits), limits);
    if (countRecords(signal, output) > MAX_RECORDS) invalid("OTLP record count limit exceeded");
    return output;
}

/** Encode the official JSON Export response; admission is separate from application success. */
export function encodeJsonExportResponse(signal: TelemetrySignal, rejectedCount = 0, message = ""): Uint8Array {
    if (!Number.isSafeInteger(rejectedCount) || rejectedCount < 0) throw new RangeError("Invalid rejected record count");
    const countField = signal === "logs" ? "rejectedLogRecords" : signal === "metrics" ? "rejectedDataPoints" : "rejectedSpans";
    return Buffer.from(JSON.stringify(rejectedCount > 0 || message ? { partialSuccess: { [countField]: String(rejectedCount), errorMessage: message } } : {}));
}

/** Encode google.rpc.Status using ProtoJSON, without a proprietary REST error model. */
export function encodeJsonStatus(code: number, message: string): Uint8Array {
    if (!Number.isInteger(code) || code < -(2 ** 31) || code > 2 ** 31 - 1) throw new RangeError("Invalid status code");
    return Buffer.from(JSON.stringify({ code, message }));
}
