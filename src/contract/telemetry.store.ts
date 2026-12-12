import type { TelemetrySignal } from "../protocol/index.js";
import type {
    IDiscoveryQuery,
    IServiceObservation,
    ISourceObservation,
    ITelemetryEnvelope,
    ITelemetryPage,
    ITelemetryQuery,
    ITelemetryRecord,
    ITelemetryStoreChange,
    ITelemetryStoreStatus,
    ITelemetryWriteResult,
    ITraceResult,
} from "./telemetry.types.js";

/** Technology-independent boundary; one append is one batch, never a per-record MCP call. */
export interface ITelemetryStore {
    /** Initialize durable resources before the receiver admits any request. */
    initialize?(): Promise<void>;
    append(batch: ITelemetryEnvelope): Promise<ITelemetryWriteResult>;
    query(signal: TelemetrySignal, query: ITelemetryQuery): Promise<ITelemetryPage<ITelemetryRecord>>;
    listServices(query: IDiscoveryQuery): Promise<ITelemetryPage<IServiceObservation>>;
    listSources(query: IDiscoveryQuery): Promise<ITelemetryPage<ISourceObservation>>;
    getTrace(tenantId: string, traceId: string, limit?: number): Promise<ITraceResult>;
    getSpan(tenantId: string, traceId: string, spanId: string): Promise<ITelemetryRecord | undefined>;
    status(tenantId?: string): ITelemetryStoreStatus;
    onChange(listener: (change: ITelemetryStoreChange) => void): () => void;
    close(): Promise<void>;
}
