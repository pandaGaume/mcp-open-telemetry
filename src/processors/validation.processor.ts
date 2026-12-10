import type { ITelemetryEnvelope } from "../contract/index.js";
import type { ITelemetryProcessingContext, ITelemetryProcessingResult, ITelemetryProcessor } from "../ingestion/telemetry.processor.js";
import { countRecords } from "../protocol/index.js";
import { objectsOf } from "../storage/otlp.records.js";

function validId(value: unknown, length: number): value is string {
    return typeof value === "string" && value.length === length && /^[0-9a-f]+$/.test(value) && !/^0+$/.test(value);
}

/** Enforces mandatory Span identity semantics from the pinned official trace.proto. */
export class OtlpValidationProcessor implements ITelemetryProcessor {
    readonly id = "otlp-validation";

    async process(batch: ITelemetryEnvelope, context: ITelemetryProcessingContext = {}): Promise<ITelemetryProcessingResult> {
        context.signal?.throwIfAborted();
        if (batch.signal !== "traces") return { batch, rejected: 0 };
        const resourceSpans = objectsOf(batch.payload.resourceSpans).map((resource) => ({
            ...resource,
            scopeSpans: objectsOf(resource.scopeSpans).map((scope) => ({
                ...scope,
                spans: objectsOf(scope.spans).filter((span) => {
                    context.signal?.throwIfAborted();
                    return validId(span.traceId, 32) && validId(span.spanId, 16) && (span.parentSpanId === undefined || span.parentSpanId === "" || validId(span.parentSpanId, 16));
                }),
            })),
        }));
        const payload = { ...batch.payload, resourceSpans };
        return { batch: { ...batch, payload }, rejected: countRecords("traces", batch.payload) - countRecords("traces", payload) };
    }
}
