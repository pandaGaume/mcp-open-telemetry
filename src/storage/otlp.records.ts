import { createHash } from "node:crypto";
import type { OtlpObject, OtlpValue } from "../protocol/index.js";
import type { ITelemetryEnvelope, ITelemetryRecord } from "../contract/index.js";
import { TelemetryStoreError } from "../contract/index.js";

export function objectOf(value: OtlpValue | undefined): OtlpObject {
    return typeof value === "object" && value !== null && !Array.isArray(value) ? value : {};
}

export function objectsOf(value: OtlpValue | undefined): OtlpObject[] {
    return Array.isArray(value) ? value.filter((item): item is OtlpObject => typeof item === "object" && item !== null && !Array.isArray(item)) : [];
}

/** Exact epoch nanoseconds, without routing the fractional part through a JS number. */
export function instantNano(value: string): bigint {
    if (/^(0|[1-9][0-9]{0,19})$/.test(value)) {
        const result = BigInt(value);
        if (result <= 18_446_744_073_709_551_615n) return result;
    }
    const match = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,9}))?(Z|[+-]\d{2}:\d{2})$/.exec(value);
    if (!match) throw new TelemetryStoreError("invalid_query", "Time must be RFC3339 with up to nine fractional digits or uint64 epoch nanoseconds");
    const year = Number(match[1]);
    const month = Number(match[2]);
    const day = Number(match[3]);
    const hour = Number(match[4]);
    const minute = Number(match[5]);
    const second = Number(match[6]);
    const days = new Date(Date.UTC(year, month, 0)).getUTCDate();
    const timezone = match[8]!;
    if (
        month < 1 ||
        month > 12 ||
        day < 1 ||
        day > days ||
        hour > 23 ||
        minute > 59 ||
        second > 59 ||
        (timezone !== "Z" && (Number(timezone.slice(1, 3)) > 23 || Number(timezone.slice(4)) > 59))
    ) {
        throw new TelemetryStoreError("invalid_query", "Time contains invalid calendar or offset fields");
    }
    const whole = `${match[1]}-${match[2]}-${match[3]}T${match[4]}:${match[5]}:${match[6]}${timezone}`;
    const milliseconds = Date.parse(whole);
    if (!Number.isFinite(milliseconds)) throw new TelemetryStoreError("invalid_query", "Time is outside the supported calendar");
    const result = BigInt(milliseconds) * 1_000_000n + BigInt((match[7] ?? "").padEnd(9, "0"));
    if (result < 0n || result > 18_446_744_073_709_551_615n) throw new TelemetryStoreError("invalid_query", "Time is outside uint64 epoch nanoseconds");
    return result;
}

function nativeNano(value: OtlpValue | undefined, fallback: bigint): string {
    if (typeof value !== "string" || !/^(0|[1-9][0-9]{0,19})$/.test(value)) return fallback.toString();
    const number = BigInt(value);
    return number === 0n ? fallback.toString() : number.toString();
}

function hasTimestamp(value: OtlpValue | undefined): boolean {
    return typeof value === "string" && /^(0|[1-9][0-9]{0,19})$/.test(value) && BigInt(value) !== 0n;
}

function anyValue(value: OtlpValue | undefined): unknown {
    const object = objectOf(value);
    for (const key of ["stringValue", "intValue", "doubleValue", "boolValue", "bytesValue"]) {
        if (object[key] !== undefined) return object[key];
    }
    if (object.arrayValue !== undefined) {
        const values = objectOf(object.arrayValue).values;
        return Array.isArray(values) ? values.map(anyValue) : [];
    }
    if (object.kvlistValue !== undefined) return attributesOf(objectOf(object.kvlistValue).values);
    return null;
}

export function attributesOf(value: OtlpValue | undefined): Record<string, unknown> {
    const result: Record<string, unknown> = Object.create(null) as Record<string, unknown>;
    for (const item of objectsOf(value)) {
        if (typeof item.key === "string") result[item.key] = anyValue(item.value);
    }
    return result;
}

export function stringAttribute(resource: OtlpObject, key: string): string {
    const value = attributesOf(resource.attributes)[key];
    return typeof value === "string" ? value : "";
}

export const METRIC_KINDS = ["gauge", "sum", "histogram", "exponentialHistogram", "summary"] as const;

export function metricDataPoint(metric: OtlpObject): OtlpObject {
    for (const key of METRIC_KINDS) {
        const points = objectsOf(objectOf(metric[key]).dataPoints);
        if (points.length > 0) return points[0]!;
    }
    return {};
}

export function serviceIdOf(envelope: Pick<ITelemetryEnvelope, "tenantId" | "sourceId">, resource: OtlpObject): string {
    const identity = [
        envelope.tenantId,
        envelope.sourceId,
        stringAttribute(resource, "service.namespace"),
        stringAttribute(resource, "service.name"),
        stringAttribute(resource, "service.instance.id"),
    ];
    return createHash("sha256").update(JSON.stringify(identity)).digest("hex");
}

/** Thin metadata envelope; payloads remain official lowerCamel OTLP objects. */
export function* recordsOf(batch: ITelemetryEnvelope): Generator<ITelemetryRecord> {
    const resourceKey = batch.signal === "logs" ? "resourceLogs" : batch.signal === "metrics" ? "resourceMetrics" : "resourceSpans";
    const scopeKey = batch.signal === "logs" ? "scopeLogs" : batch.signal === "metrics" ? "scopeMetrics" : "scopeSpans";
    const itemKey = batch.signal === "logs" ? "logRecords" : batch.signal === "metrics" ? "metrics" : "spans";
    const received = instantNano(batch.receivedAt);
    let index = 0;
    for (const resourceBlock of objectsOf(batch.payload[resourceKey])) {
        const resource = objectOf(resourceBlock.resource);
        const serviceId = serviceIdOf(batch, resource);
        for (const scopeBlock of objectsOf(resourceBlock[scopeKey])) {
            const scope = objectOf(scopeBlock.scope);
            const base = {
                signal: batch.signal,
                tenantId: batch.tenantId,
                sourceId: batch.sourceId,
                receivedAt: batch.receivedAt,
                serviceId,
                resource,
                resourceSchemaUrl: typeof resourceBlock.schemaUrl === "string" ? resourceBlock.schemaUrl : "",
                scope,
                scopeSchemaUrl: typeof scopeBlock.schemaUrl === "string" ? scopeBlock.schemaUrl : "",
            };
            for (const payload of objectsOf(scopeBlock[itemKey])) {
                if (batch.signal === "metrics") {
                    for (const kind of METRIC_KINDS) {
                        const data = objectOf(payload[kind]);
                        for (const point of objectsOf(data.dataPoints)) {
                            yield {
                                ...base,
                                id: `${batch.ingestionId}:${index++}`,
                                timeUnixNano: nativeNano(point.timeUnixNano, received),
                                timeOrigin: hasTimestamp(point.timeUnixNano) ? "source" : "received",
                                payload: { ...payload, [kind]: { ...data, dataPoints: [point] } },
                            };
                        }
                    }
                } else {
                    const fallback = batch.signal === "logs" ? BigInt(nativeNano(payload.observedTimeUnixNano, received)) : received;
                    const time = batch.signal === "traces" ? payload.startTimeUnixNano : payload.timeUnixNano;
                    yield {
                        ...base,
                        id: `${batch.ingestionId}:${index++}`,
                        timeUnixNano: nativeNano(time, fallback),
                        timeOrigin: hasTimestamp(time) ? "source" : batch.signal === "logs" && hasTimestamp(payload.observedTimeUnixNano) ? "observed" : "received",
                        payload,
                    };
                }
            }
        }
    }
}
