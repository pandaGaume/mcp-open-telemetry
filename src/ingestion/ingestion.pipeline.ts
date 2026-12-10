import { countRecords } from "../protocol/index.js";
import type { ITelemetryEnvelope, ITelemetryStore, ITelemetryWriteResult } from "../contract/index.js";
import { RedactionProcessor } from "../processors/redaction.processor.js";
import { OtlpValidationProcessor } from "../processors/validation.processor.js";
import type { IPrivacyOptions } from "../processors/redaction.processor.js";
import type { ITelemetryProcessingContext, ITelemetryProcessor } from "./telemetry.processor.js";

export interface IIngestionPipelineOptions extends IPrivacyOptions {
    processors?: readonly ITelemetryProcessor[];
}

/** Runs deterministic stages, official semantic validation, privacy, then one bounded append. */
export class IngestionPipeline {
    private readonly _processors: readonly ITelemetryProcessor[];

    constructor(
        private readonly _store: ITelemetryStore,
        options: IIngestionPipelineOptions = {}
    ) {
        this._processors = [...(options.processors ?? []), new OtlpValidationProcessor(), new RedactionProcessor(options)];
    }

    async ingest(envelope: ITelemetryEnvelope, context: ITelemetryProcessingContext = {}): Promise<ITelemetryWriteResult> {
        context.signal?.throwIfAborted();
        const initial = countRecords(envelope.signal, envelope.payload);
        const provenance = JSON.stringify([envelope.tenantId, envelope.sourceId, envelope.ingestionId, envelope.receivedAt, envelope.signal, envelope.transport]);
        let batch = structuredClone(envelope);
        let rejected = 0;
        for (const processor of this._processors) {
            const previousCount = countRecords(batch.signal, batch.payload);
            const result = await processor.process(batch, context);
            const actualProvenance = JSON.stringify([
                result.batch.tenantId,
                result.batch.sourceId,
                result.batch.ingestionId,
                result.batch.receivedAt,
                result.batch.signal,
                result.batch.transport,
            ]);
            if (actualProvenance !== provenance) throw new Error(`Processor ${processor.id} changed trusted ingestion provenance`);
            const remaining = countRecords(result.batch.signal, result.batch.payload);
            if (!Number.isInteger(result.rejected) || result.rejected < 0 || result.rejected + remaining !== previousCount)
                throw new Error(`Processor ${processor.id} returned inconsistent record accounting`);
            rejected += result.rejected;
            batch = result.batch;
        }
        context.signal?.throwIfAborted();
        const stored = await this._store.append(batch);
        if (stored.accepted + stored.rejected + rejected !== initial) throw new Error("Store returned inconsistent record accounting");
        return { accepted: stored.accepted, rejected: rejected + stored.rejected, ...(stored.retryable === true && rejected === 0 ? { retryable: true } : {}) };
    }
}
