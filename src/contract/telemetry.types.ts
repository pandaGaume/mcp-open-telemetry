import type {
    ExportLogsServiceRequest,
    ExportMetricsServiceRequest,
    ExportTraceServiceRequest,
    InstrumentationScope,
    LogRecord,
    Metric,
    Resource,
    Span,
    TelemetrySignal,
} from "../protocol/index.js";

/** Official generated request model, without a replacement telemetry schema. */
export type TelemetryExportRequest = ExportLogsServiceRequest | ExportMetricsServiceRequest | ExportTraceServiceRequest;
export type TelemetryRecordPayload = LogRecord | Metric | Span;

/** Trusted ingestion metadata. Resource attributes never establish these identities. */
export interface ITelemetryEnvelope {
    ingestionId: string;
    receivedAt: string;
    sourceId: string;
    tenantId: string;
    signal: TelemetrySignal;
    transport: "otlp-http";
    payload: TelemetryExportRequest;
}

/** One official log, span, or Metric containing one official data point. */
export interface ITelemetryRecord {
    id: string;
    signal: TelemetrySignal;
    sourceId: string;
    tenantId: string;
    receivedAt: string;
    timeUnixNano: string;
    /** Basis of the query time; original OTLP timestamp fields remain in payload. */
    timeOrigin: "source" | "observed" | "received";
    serviceId: string;
    resource: Resource;
    resourceSchemaUrl: string;
    scope: InstrumentationScope;
    scopeSchemaUrl: string;
    payload: TelemetryRecordPayload;
}

export interface ITelemetryQuery {
    tenantId: string;
    /** Inclusive RFC3339 instant with up to 9 fractional digits, or epoch nanoseconds. */
    from: string;
    /** Exclusive instant in the same formats as from. */
    to: string;
    sourceId?: string;
    serviceId?: string;
    serviceNamespace?: string;
    serviceName?: string;
    serviceInstanceId?: string;
    scopeName?: string;
    scopeVersion?: string;
    resourceAttributes?: Record<string, unknown>;
    attributes?: Record<string, unknown>;
    eventName?: string;
    severityMin?: number;
    severityMax?: number;
    traceId?: string;
    spanId?: string;
    metricName?: string;
    order?: "asc" | "desc";
    limit?: number;
    cursor?: string;
}

export interface ITelemetryPage<T> {
    items: T[];
    nextCursor?: string;
}

export interface IDiscoveryQuery {
    tenantId: string;
    sourceId?: string;
    serviceId?: string;
    limit?: number;
    cursor?: string;
}

export interface IServiceObservation {
    serviceId: string;
    sourceId: string;
    tenantId: string;
    serviceNamespace: string;
    serviceName: string;
    serviceInstanceId: string;
    firstSeen: string;
    lastSeen: string;
    observationAgeMs: number;
}

export interface ISourceObservation {
    sourceId: string;
    tenantId: string;
    firstSeen: string;
    lastSeen: string;
    observationAgeMs: number;
}

export interface ITraceResult {
    traceId: string;
    spans: ITelemetryRecord[];
    missingParentSpanIds: string[];
    /** Absence of missing parents cannot establish that all spans arrived. */
    completeness: "partial" | "unknown";
    truncated: boolean;
}

export interface ITelemetryWriteResult {
    accepted: number;
    rejected: number;
    /** True only when the entire batch was refused for temporary store capacity. */
    retryable?: boolean;
}

export interface ITelemetryStoreChange {
    tenantId: string;
    signal: TelemetrySignal;
    serviceIds: string[];
    traceIds: string[];
}

export interface ITelemetryStoreLimits {
    maxRecords: number;
    maxBytes: number;
    maxServices: number;
    maxSources: number;
    maxQueryResults: number;
}

export interface ITelemetryStoreStatus {
    store: string;
    durability: "memory" | "local-disk" | "server";
    records: number;
    bytes: number;
    accepted: number;
    rejected: number;
    expired: number;
    retention: { maxAgeMs: number | null };
    limits: ITelemetryStoreLimits;
    acknowledgement: string;
    queryCapabilities: {
        nanosecondTime: boolean;
        tenantIsolation: boolean;
        pagination: boolean;
        aggregations: boolean;
    };
}
