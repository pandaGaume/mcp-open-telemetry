import { Buffer } from "node:buffer";
import { EPBError, MemoryStream, PBReader, PBWriter, WireType } from "@cyanmycelium/protobuf";
import type { IPBReaderOptions } from "@cyanmycelium/protobuf";
import { OTLP_SCHEMA } from "./generated/otlp.generated.js";
import type { FieldDescriptor, MessageDescriptor, OtlpObject, OtlpValue, TelemetrySignal } from "./types.js";

const SIGNAL_TYPES = {
    logs: "opentelemetry.proto.collector.logs.v1.ExportLogsService",
    metrics: "opentelemetry.proto.collector.metrics.v1.ExportMetricsService",
    traces: "opentelemetry.proto.collector.trace.v1.ExportTraceService",
} as const;
const HEX_IDS = new Set(["traceId", "spanId", "parentSpanId"]);
const MAX_RECORDS = 100_000;
const DEFAULT_READER_LIMITS: Required<IPBReaderOptions> = {
    maxMessageBytes: 16 * 1024 * 1024,
    maxFieldBytes: 16 * 1024 * 1024,
    maxDepth: 64,
    maxFields: 1_000_000,
    maxPackedElements: 100_000,
};
const fieldsByNumber = new Map<string, Map<number, FieldDescriptor>>();
for (const message of Object.values(OTLP_SCHEMA.messages)) {
    fieldsByNumber.set(message.name, new Map(message.fields.map((field) => [field.id, field])));
}

/** A malformed or resource-limited protobuf payload. Contains no payload data. */
export class OtlpDecodeError extends Error {
    public constructor(message: string) {
        super(message);
        this.name = "OtlpDecodeError";
    }
}

function descriptor(type: string): MessageDescriptor {
    const result = OTLP_SCHEMA.messages[type];
    if (!result) throw new Error(`Unknown generated protobuf type: ${type}`);
    return result;
}

function isObject(value: unknown): value is OtlpObject {
    return value !== null && typeof value === "object" && !Array.isArray(value);
}

function checkReader(reader: PBReader): void {
    if (reader.error !== EPBError.None) throw new OtlpDecodeError(`Invalid protobuf payload (${EPBError[reader.error]})`);
}

function isEnum(type: string): boolean {
    return Object.hasOwn(OTLP_SCHEMA.enums, type);
}

function scalarWire(type: string): WireType {
    if (type === "double" || type === "fixed64" || type === "sfixed64") return WireType.FIXED64;
    if (type === "float" || type === "fixed32" || type === "sfixed32") return WireType.FIXED32;
    if (type === "bytes" || type === "string" || Object.hasOwn(OTLP_SCHEMA.messages, type)) return WireType.LEN;
    return WireType.VARINT;
}

function readScalar(reader: PBReader, type: string): number | bigint | boolean | string | Uint8Array | null {
    if (isEnum(type)) return reader.readEnum();
    switch (type) {
        case "double":
            return reader.readDouble();
        case "float":
            return reader.readFloat();
        case "int32":
            return reader.readInt32();
        case "uint32":
            return reader.readUint32();
        case "sint32":
            return reader.readSInt32();
        case "fixed32":
            return reader.readFixed32();
        case "sfixed32":
            return reader.readSFixed32();
        case "int64":
            return reader.readInt64BigInt();
        case "uint64":
            return reader.readUint64BigInt();
        case "sint64":
            return reader.readSInt64BigInt();
        case "fixed64":
            return reader.readFixed64BigInt();
        case "sfixed64":
            return reader.readSFixed64BigInt();
        case "bool":
            return reader.readBool();
        case "string":
            return reader.readString();
        case "bytes":
            return reader.readBytes();
        default:
            throw new Error(`Unsupported generated scalar: ${type}`);
    }
}

function jsonScalar(value: number | bigint | boolean | string | Uint8Array | null, field: FieldDescriptor): OtlpValue {
    if (value === null) throw new OtlpDecodeError("Truncated protobuf field");
    if (typeof value === "bigint") return value.toString();
    if (typeof value === "number" && !Number.isFinite(value)) return Number.isNaN(value) ? "NaN" : value > 0 ? "Infinity" : "-Infinity";
    if (value instanceof Uint8Array) return Buffer.from(value).toString(HEX_IDS.has(field.name) ? "hex" : "base64");
    return value;
}

interface DecodeState {
    fields: number;
    elements: number;
    limits: Required<IPBReaderOptions>;
}

function consumeElement(state: DecodeState, count = 1): void {
    state.elements += count;
    if (state.elements > state.limits.maxFields) throw new OtlpDecodeError("Protobuf element budget exceeded");
}

function decodeMessage(type: string, reader: PBReader, state: DecodeState, target: OtlpObject = {}): OtlpObject {
    const schema = descriptor(type);
    const fields = fieldsByNumber.get(type)!;
    while (reader.readTag()) {
        if (++state.fields > state.limits.maxFields) throw new OtlpDecodeError("Protobuf field budget exceeded");
        const field = fields.get(reader.fieldNumber);
        if (!field) {
            reader.skip();
            checkReader(reader);
            continue;
        }
        const expectedWire = scalarWire(field.type);
        const packed = field.repeated && expectedWire !== WireType.LEN && reader.wireType === WireType.LEN;
        if (!packed && reader.wireType !== expectedWire) throw new OtlpDecodeError("Incorrect protobuf wire type for known field");
        if (field.oneof) {
            for (const sibling of schema.fields) {
                if (sibling.oneof === field.oneof && sibling.name !== field.name) delete target[sibling.name];
            }
        }
        if (packed) {
            const length = reader.readLength();
            checkReader(reader);
            if (length === null) throw new OtlpDecodeError("Invalid packed field length");
            const width = expectedWire === WireType.FIXED64 ? 8 : expectedWire === WireType.FIXED32 ? 4 : 1;
            const capacity = Math.min(Math.floor(length / width), state.limits.maxPackedElements);
            const values: (number | bigint | boolean)[] = new Array(capacity);
            const count = reader.readPacked(
                expectedWire as WireType.VARINT | WireType.FIXED32 | WireType.FIXED64,
                (nested) => readScalar(nested, field.type) as number | bigint | boolean | null,
                values
            );
            checkReader(reader);
            if (count === null) throw new OtlpDecodeError("Invalid packed protobuf field");
            consumeElement(state, count);
            const existing = target[field.name];
            const output: OtlpValue[] = Array.isArray(existing) ? existing : [];
            for (let index = 0; index < count; index++) output.push(jsonScalar(values[index]!, field));
            target[field.name] = output;
            continue;
        }
        consumeElement(state);
        let value: OtlpValue;
        if (Object.hasOwn(OTLP_SCHEMA.messages, field.type)) {
            const child = reader.getSubMessageReader();
            checkReader(reader);
            if (!child) throw new OtlpDecodeError("Invalid nested protobuf message");
            const priorValue = target[field.name];
            const previous = !field.repeated && isObject(priorValue) ? priorValue : undefined;
            value = decodeMessage(field.type, child, state, previous);
        } else {
            value = jsonScalar(readScalar(reader, field.type), field);
            checkReader(reader);
        }
        if (field.repeated) {
            const previous = target[field.name];
            const values: OtlpValue[] = Array.isArray(previous) ? previous : [];
            values.push(value);
            target[field.name] = values;
        } else target[field.name] = value;
    }
    checkReader(reader);
    return target;
}

/** Decode the official binary Export request without losing integer precision. */
export function decodeExportRequest(signal: TelemetrySignal, bytes: Uint8Array, options: IPBReaderOptions = {}): OtlpObject {
    const limits = { ...DEFAULT_READER_LIMITS, ...options };
    const reader = new PBReader(new MemoryStream(bytes), limits);
    checkReader(reader);
    const output = decodeMessage(`${SIGNAL_TYPES[signal]}Request`, reader, { fields: 0, elements: 0, limits });
    if (countRecords(signal, output) > MAX_RECORDS) throw new OtlpDecodeError("OTLP record count limit exceeded");
    return output;
}

function requireInteger(value: OtlpValue, minimum: number, maximum: number): number {
    if (typeof value !== "number" || !Number.isInteger(value) || value < minimum || value > maximum) throw new TypeError("Invalid protobuf integer");
    return value;
}

function requireBigInt(value: OtlpValue): bigint {
    if (typeof value !== "string" || !/^-?(0|[1-9]\d*)$/.test(value) || value.length > 21) throw new TypeError("64-bit protobuf integers must be exact decimal strings");
    return BigInt(value);
}

function requireFloat(value: OtlpValue): number {
    if (typeof value === "number") return value;
    if (value === "NaN") return NaN;
    if (value === "Infinity") return Infinity;
    if (value === "-Infinity") return -Infinity;
    throw new TypeError("Invalid protobuf floating point value");
}

function writeScalar(writer: PBWriter, field: FieldDescriptor, value: OtlpValue): void {
    const type = field.type;
    if (isEnum(type)) {
        writer.writeEnum(requireInteger(value, -(2 ** 31), 2 ** 31 - 1));
        return;
    }
    switch (type) {
        case "double":
            writer.writeDouble(requireFloat(value));
            return;
        case "float":
            writer.writeFloat(requireFloat(value));
            return;
        case "int32":
            writer.writeInt32(requireInteger(value, -(2 ** 31), 2 ** 31 - 1));
            return;
        case "uint32":
            writer.writeUint32(requireInteger(value, 0, 2 ** 32 - 1));
            return;
        case "sint32":
            writer.writeSInt32(requireInteger(value, -(2 ** 31), 2 ** 31 - 1));
            return;
        case "fixed32":
            writer.writeFixed32(requireInteger(value, 0, 2 ** 32 - 1));
            return;
        case "sfixed32":
            writer.writeSFixed32(requireInteger(value, -(2 ** 31), 2 ** 31 - 1));
            return;
        case "int64":
            writer.writeInt64BigInt(requireBigInt(value));
            return;
        case "uint64":
            writer.writeUint64BigInt(requireBigInt(value));
            return;
        case "sint64":
            writer.writeSInt64BigInt(requireBigInt(value));
            return;
        case "fixed64":
            writer.writeFixed64BigInt(requireBigInt(value));
            return;
        case "sfixed64":
            writer.writeSFixed64BigInt(requireBigInt(value));
            return;
        case "bool":
            if (typeof value !== "boolean") throw new TypeError("Invalid protobuf boolean");
            writer.writeBool(value);
            return;
        case "string":
            if (typeof value !== "string") throw new TypeError("Invalid protobuf string");
            writer.writeString(value);
            return;
        case "bytes": {
            if (typeof value !== "string") throw new TypeError("Invalid protobuf bytes");
            const hex = HEX_IDS.has(field.name);
            if (hex ? !/^(?:[\da-fA-F]{2})*$/.test(value) : !/^(?:[A-Za-z\d+/]{4})*(?:[A-Za-z\d+/]{2}==|[A-Za-z\d+/]{3}=)?$/.test(value))
                throw new TypeError("Invalid protobuf byte encoding");
            writer.writeBytes(Buffer.from(value, hex ? "hex" : "base64"));
            return;
        }
        default:
            throw new Error(`Unsupported generated scalar: ${type}`);
    }
}

function encodeMessage(type: string, object: OtlpObject, writer: PBWriter, depth = 0): void {
    if (depth > 64) throw new RangeError("Protobuf nesting limit exceeded");
    const fields = descriptor(type).fields;
    const groups = new Set<string>();
    for (const field of fields) {
        const value = object[field.name];
        if (value === undefined || value === null) continue;
        if (field.oneof) {
            if (groups.has(field.oneof)) throw new TypeError("Multiple protobuf oneof alternatives supplied");
            groups.add(field.oneof);
        }
        const values = field.repeated ? value : [value];
        if (!Array.isArray(values)) throw new TypeError("Repeated protobuf fields must be arrays");
        if (values.length > MAX_RECORDS) throw new RangeError("Protobuf element limit exceeded");
        const wire = scalarWire(field.type);
        if (field.repeated && wire !== WireType.LEN && field.packed !== false && values.length) {
            writer.writeTag(field.id, WireType.LEN);
            writer.writeSubMessage((packed) => {
                for (const item of values) writeScalar(packed, field, item);
            });
            continue;
        }
        for (const item of values) {
            writer.writeTag(field.id, wire);
            if (Object.hasOwn(OTLP_SCHEMA.messages, field.type)) {
                if (!isObject(item)) throw new TypeError("Invalid nested protobuf message");
                writer.writeSubMessage((nested) => encodeMessage(field.type, item, nested, depth + 1));
            } else writeScalar(writer, field, item);
        }
    }
}

/** Encode an official Export request for emitters and conformance tests. */
export function encodeExportRequest(signal: TelemetrySignal, payload: OtlpObject): Uint8Array {
    const writer = new PBWriter({ maxCapacity: DEFAULT_READER_LIMITS.maxMessageBytes });
    encodeMessage(`${SIGNAL_TYPES[signal]}Request`, payload, writer);
    return writer.finish();
}

/** Encode full or partial success using the official Export response message. */
export function encodeExportResponse(signal: TelemetrySignal, rejectedCount = 0, message = ""): Uint8Array {
    if (!Number.isSafeInteger(rejectedCount) || rejectedCount < 0) throw new RangeError("Invalid rejected record count");
    const countField = signal === "logs" ? "rejectedLogRecords" : signal === "metrics" ? "rejectedDataPoints" : "rejectedSpans";
    const body: OtlpObject = rejectedCount > 0 || message ? { partialSuccess: { [countField]: String(rejectedCount), errorMessage: message } } : {};
    const writer = new PBWriter({ maxCapacity: 64 * 1024 });
    encodeMessage(`${SIGNAL_TYPES[signal]}Response`, body, writer);
    return writer.finish();
}

/** Encode the standard google.rpc.Status used in OTLP HTTP failure responses. */
export function encodeStatus(code: number, message: string): Uint8Array {
    const writer = new PBWriter({ maxCapacity: 64 * 1024 });
    encodeMessage("google.rpc.Status", { code, message }, writer);
    return writer.finish();
}

function objects(value: OtlpValue | undefined): OtlpObject[] {
    return Array.isArray(value) ? value.filter(isObject) : [];
}

/** Count OTLP log records, spans or metric data points, never metric descriptors. */
export function countRecords(signal: TelemetrySignal, payload: OtlpObject): number {
    const resourceKey = signal === "logs" ? "resourceLogs" : signal === "metrics" ? "resourceMetrics" : "resourceSpans";
    const scopeKey = signal === "logs" ? "scopeLogs" : signal === "metrics" ? "scopeMetrics" : "scopeSpans";
    let count = 0;
    for (const resource of objects(payload[resourceKey])) {
        for (const scope of objects(resource[scopeKey])) {
            if (signal === "logs") count += objects(scope.logRecords).length;
            else if (signal === "traces") count += objects(scope.spans).length;
            else
                for (const metric of objects(scope.metrics)) {
                    for (const kind of ["gauge", "sum", "histogram", "exponentialHistogram", "summary"]) {
                        const data = metric[kind];
                        if (isObject(data)) count += objects(data.dataPoints).length;
                    }
                }
        }
    }
    return count;
}
