import { createHash } from "node:crypto";
import { TelemetryStoreError, validateTelemetryIdentity, type ITelemetryQuery, type ITelemetryRecord } from "../contract/index.js";
import { attributesOf, instantNano, metricDataPoint, objectsOf, stringAttribute } from "./otlp.records.js";

export type PersistenceScalar = string | number | boolean;
export interface IPersistenceFilter {
    index: string;
    op: "eq" | "gte" | "lte";
    value: PersistenceScalar;
}

/** Canonical JSON is shared with the primary's immutable payload hash, without lossy numeric conversions. */
export function canonicalTelemetryJson(value: unknown): string {
    if (Array.isArray(value)) return `[${value.map(canonicalTelemetryJson).join(",")}]`;
    if (typeof value === "object" && value !== null)
        return `{${Object.keys(value)
            .filter((key) => (value as Record<string, unknown>)[key] !== undefined)
            .sort()
            .map((key) => `${JSON.stringify(key)}:${canonicalTelemetryJson((value as Record<string, unknown>)[key])}`)
            .join(",")}}`;
    return JSON.stringify(value) ?? "null";
}
export function telemetryHash(value: unknown): string {
    return createHash("sha256").update(canonicalTelemetryJson(value)).digest("hex");
}
export function telemetryQueryHash(kind: string, value: object): string {
    const query = { ...value } as Record<string, unknown>;
    delete query.cursor;
    return telemetryHash({ kind, ...query });
}
export function nanoSortKey(value: string): string {
    return instantNano(value).toString().padStart(20, "0");
}
export function nanoToRfc3339(value: string): string {
    const time = BigInt(value);
    const seconds = time / 1_000_000_000n;
    return new Date(Number(seconds * 1000n)).toISOString().slice(0, 19) + "." + (time % 1_000_000_000n).toString().padStart(9, "0") + "Z";
}
const attributeIndex = (resource: boolean, key: string) => (resource ? "ra_" : "a_") + telemetryHash(key);
const correlationIndex = (kind: "trace" | "span" | "pair", value: unknown) => kind + "_" + telemetryHash(value);

/** Scalar secondary indexes preserve canonical attribute equality and same-exemplar correlation. */
export function telemetryRecordIndexes(record: ITelemetryRecord): Record<string, PersistenceScalar> {
    const point = record.signal === "metrics" ? metricDataPoint(record.payload) : record.payload;
    const indexes: Record<string, PersistenceScalar> = {
        tenantId: record.tenantId,
        signal: record.signal,
        sourceId: record.sourceId,
        sourceKey: telemetryHash([record.tenantId, record.sourceId]),
        serviceId: record.serviceId,
        serviceNamespace: stringAttribute(record.resource, "service.namespace"),
        serviceName: stringAttribute(record.resource, "service.name"),
        serviceInstanceId: stringAttribute(record.resource, "service.instance.id"),
        receivedNano: nanoSortKey(record.receivedAt),
        severity: typeof point.severityNumber === "number" ? point.severityNumber : 0,
    };
    if (typeof record.scope.name === "string") indexes.scopeName = record.scope.name;
    if (typeof record.scope.version === "string") indexes.scopeVersion = record.scope.version;
    if (typeof point.eventName === "string") indexes.eventName = point.eventName;
    if (record.signal === "metrics" && typeof record.payload.name === "string") indexes.metricName = record.payload.name;
    for (const [key, value] of Object.entries(attributesOf(record.resource.attributes))) indexes[attributeIndex(true, key)] = canonicalTelemetryJson(value);
    for (const [key, value] of Object.entries(attributesOf(point.attributes))) indexes[attributeIndex(false, key)] = canonicalTelemetryJson(value);
    for (const item of record.signal === "metrics" ? objectsOf(point.exemplars) : [point]) {
        if (typeof item.traceId === "string") indexes[correlationIndex("trace", item.traceId)] = true;
        if (typeof item.spanId === "string") indexes[correlationIndex("span", item.spanId)] = true;
        if (typeof item.traceId === "string" && typeof item.spanId === "string") indexes[correlationIndex("pair", [item.traceId, item.spanId])] = true;
    }
    return indexes;
}

export function validatePersistenceQuery(query: ITelemetryQuery): void {
    validateTelemetryIdentity(query.tenantId, "tenantId");
    const keys = new Set([
        "tenantId",
        "from",
        "to",
        "sourceId",
        "serviceId",
        "serviceNamespace",
        "serviceName",
        "serviceInstanceId",
        "scopeName",
        "scopeVersion",
        "resourceAttributes",
        "attributes",
        "eventName",
        "severityMin",
        "severityMax",
        "traceId",
        "spanId",
        "metricName",
        "order",
        "limit",
        "cursor",
    ]);
    if (Object.keys(query).some((key) => !keys.has(key))) throw new TelemetryStoreError("invalid_query", "Unsupported query field or aggregation");
    if (typeof query.from !== "string" || typeof query.to !== "string" || instantNano(query.to) <= instantNano(query.from))
        throw new TelemetryStoreError("invalid_query", "A nonempty from/to range is required");
    if (query.order !== undefined && query.order !== "asc" && query.order !== "desc") throw new TelemetryStoreError("invalid_query", "order must be asc or desc");
    for (const key of [
        "sourceId",
        "serviceId",
        "serviceNamespace",
        "serviceName",
        "serviceInstanceId",
        "scopeName",
        "scopeVersion",
        "eventName",
        "metricName",
        "traceId",
        "spanId",
    ] as const)
        if (query[key] !== undefined && (typeof query[key] !== "string" || !query[key].length || query[key].length > 2048))
            throw new TelemetryStoreError("invalid_query", "Query string filters must be nonempty bounded strings");
    if (query.sourceId !== undefined) validateTelemetryIdentity(query.sourceId, "sourceId");
    if (query.traceId !== undefined && (!/^[0-9a-f]{32}$/.test(query.traceId) || /^0+$/.test(query.traceId))) throw new TelemetryStoreError("invalid_query", "Invalid traceId");
    if (query.spanId !== undefined && (!/^[0-9a-f]{16}$/.test(query.spanId) || /^0+$/.test(query.spanId))) throw new TelemetryStoreError("invalid_query", "Invalid spanId");
    for (const value of [query.attributes, query.resourceAttributes])
        if (value !== undefined && (typeof value !== "object" || value === null || Array.isArray(value) || Object.keys(value).length > 64))
            throw new TelemetryStoreError("invalid_query", "Attribute filters must be bounded objects");
    for (const value of [query.severityMin, query.severityMax])
        if (value !== undefined && (!Number.isInteger(value) || value < 0 || value > 24))
            throw new TelemetryStoreError("invalid_query", "Severity bounds must be integers between 0 and 24");
    if (query.severityMin !== undefined && query.severityMax !== undefined && query.severityMin > query.severityMax)
        throw new TelemetryStoreError("invalid_query", "severityMax must not be below severityMin");
}

export function telemetryQueryFilters(query: ITelemetryQuery): IPersistenceFilter[] {
    const filters: IPersistenceFilter[] = [{ index: "tenantId", op: "eq", value: query.tenantId }];
    for (const index of ["sourceId", "serviceId", "serviceNamespace", "serviceName", "serviceInstanceId", "scopeName", "scopeVersion", "eventName", "metricName"] as const)
        if (query[index] !== undefined) filters.push({ index, op: "eq", value: query[index] });
    for (const [resource, values] of [
        [true, query.resourceAttributes],
        [false, query.attributes],
    ] as const)
        for (const [key, value] of Object.entries(values ?? {})) filters.push({ index: attributeIndex(resource, key), op: "eq", value: canonicalTelemetryJson(value) });
    if (query.traceId !== undefined && query.spanId !== undefined) filters.push({ index: correlationIndex("pair", [query.traceId, query.spanId]), op: "eq", value: true });
    else if (query.traceId !== undefined) filters.push({ index: correlationIndex("trace", query.traceId), op: "eq", value: true });
    else if (query.spanId !== undefined) filters.push({ index: correlationIndex("span", query.spanId), op: "eq", value: true });
    if (query.severityMin !== undefined) filters.push({ index: "severity", op: "gte", value: query.severityMin });
    if (query.severityMax !== undefined) filters.push({ index: "severity", op: "lte", value: query.severityMax });
    return filters;
}
