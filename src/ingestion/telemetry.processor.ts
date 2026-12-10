import type { ITelemetryEnvelope } from "../contract/index.js";

export interface ITelemetryProcessingContext {
    readonly signal?: AbortSignal;
}

export interface ITelemetryProcessingResult {
    batch: ITelemetryEnvelope;
    rejected: number;
}

/** Deterministic server-side stage; no agent execution or inference is involved. */
export interface ITelemetryProcessor {
    readonly id: string;
    process(batch: ITelemetryEnvelope, context: ITelemetryProcessingContext): Promise<ITelemetryProcessingResult>;
}
