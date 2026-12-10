import { countRecords } from "../protocol/index.js";
import type { OtlpObject, OtlpValue } from "../protocol/index.js";
import type { ITelemetryEnvelope } from "../contract/index.js";
import type { ITelemetryProcessingContext, ITelemetryProcessingResult, ITelemetryProcessor } from "../ingestion/telemetry.processor.js";
import { objectOf, objectsOf } from "../storage/otlp.records.js";

export interface IPrivacyOptions {
    /** Log bodies can contain arbitrary conversations or tool output; disabled by default. */
    storeLogBodies?: boolean;
    /** Explicitly opt into content attributes otherwise removed by the generic content-key rule. */
    storeSensitiveContent?: boolean;
    allowedAttributeKeys?: readonly string[];
    deniedAttributeKeys?: readonly string[];
    maxAttributes?: number;
    maxAttributeLength?: number;
    maxDepth?: number;
}

class AttributeLimitError extends Error {}

/** A conservative content-key filter, independent from any emitting application's execution. */
function sensitiveKey(key: string): boolean {
    const normalized = key.toLowerCase().replace(/[_-]/g, ".");
    if (/\.(id|name|type|size|length|tokens|count|status|decision|duration|enabled)$/.test(normalized)) return false;
    return (
        /(^|\.)(prompt|prompts|response|responses|completion|completions|messages|conversation|arguments|args|parameters|output|outputs|result|results|stdout|stderr|command|commands|instructions|password|secret|token|authorization|stacktrace)(\.|$)/.test(
            normalized
        ) || /(^|\.)(input|output)\.value$/.test(normalized)
    );
}

/** Removes content before storage and rejects over-limit records without retaining their payload. */
export class RedactionProcessor implements ITelemetryProcessor {
    readonly id = "privacy";
    private readonly _allowed: Set<string> | undefined;
    private readonly _denied: Set<string>;
    private readonly _maxAttributes: number;
    private readonly _maxLength: number;
    private readonly _maxDepth: number;

    constructor(private readonly _options: IPrivacyOptions = {}) {
        this._allowed = _options.allowedAttributeKeys === undefined ? undefined : new Set(_options.allowedAttributeKeys);
        this._denied = new Set(_options.deniedAttributeKeys ?? []);
        this._maxAttributes = _options.maxAttributes ?? 128;
        this._maxLength = _options.maxAttributeLength ?? 4_096;
        this._maxDepth = _options.maxDepth ?? 32;
        for (const [name, value] of Object.entries({ maxAttributes: this._maxAttributes, maxAttributeLength: this._maxLength, maxDepth: this._maxDepth })) {
            if (!Number.isSafeInteger(value) || value <= 0) throw new RangeError(`${name} must be a positive safe integer`);
        }
    }

    async process(batch: ITelemetryEnvelope, context: ITelemetryProcessingContext = {}): Promise<ITelemetryProcessingResult> {
        context.signal?.throwIfAborted();
        const resourceKey = batch.signal === "logs" ? "resourceLogs" : batch.signal === "metrics" ? "resourceMetrics" : "resourceSpans";
        const scopeKey = batch.signal === "logs" ? "scopeLogs" : batch.signal === "metrics" ? "scopeMetrics" : "scopeSpans";
        const itemKey = batch.signal === "logs" ? "logRecords" : batch.signal === "metrics" ? "metrics" : "spans";
        const resources: OtlpObject[] = [];
        const before = countRecords(batch.signal, batch.payload);
        for (const resourceBlock of objectsOf(batch.payload[resourceKey])) {
            let resource: OtlpObject;
            try {
                resource = this._sanitizeObject(objectOf(resourceBlock.resource), 0);
            } catch (error) {
                if (error instanceof AttributeLimitError) continue;
                throw error;
            }
            const scopes: OtlpObject[] = [];
            for (const scopeBlock of objectsOf(resourceBlock[scopeKey])) {
                let scope: OtlpObject;
                try {
                    scope = this._sanitizeObject(objectOf(scopeBlock.scope), 0);
                } catch (error) {
                    if (error instanceof AttributeLimitError) continue;
                    throw error;
                }
                const items: OtlpObject[] = [];
                for (const item of objectsOf(scopeBlock[itemKey])) {
                    context.signal?.throwIfAborted();
                    try {
                        const candidate = { ...item };
                        if (batch.signal === "logs" && this._options.storeLogBodies !== true) delete candidate.body;
                        items.push(this._sanitizeObject(candidate, 0));
                    } catch (error) {
                        if (!(error instanceof AttributeLimitError)) throw error;
                    }
                }
                scopes.push({ ...scopeBlock, scope, [itemKey]: items });
            }
            resources.push({ ...resourceBlock, resource, [scopeKey]: scopes });
        }
        const payload: OtlpObject = { ...batch.payload, [resourceKey]: resources };
        return { batch: { ...batch, payload }, rejected: before - countRecords(batch.signal, payload) };
    }

    private _sanitizeObject(value: OtlpObject, depth: number): OtlpObject {
        if (depth > this._maxDepth) throw new AttributeLimitError("Attribute nesting limit exceeded");
        const result: OtlpObject = {};
        for (const [key, item] of Object.entries(value)) {
            if (item === undefined) continue;
            if (key === "attributes" || (key === "values" && Array.isArray(item) && item.some((entry) => typeof objectOf(entry).key === "string"))) {
                const attributes = objectsOf(item);
                if (attributes.length > this._maxAttributes) throw new AttributeLimitError("Attribute count limit exceeded");
                result[key] = attributes
                    .filter((attribute) => {
                        const name = attribute.key;
                        return (
                            typeof name === "string" &&
                            !this._denied.has(name) &&
                            (this._allowed === undefined || this._allowed.has(name)) &&
                            (this._options.storeSensitiveContent === true || !sensitiveKey(name))
                        );
                    })
                    .map((attribute) => {
                        if ((attribute.key as string).length > this._maxLength) throw new AttributeLimitError("Attribute key length limit exceeded");
                        const sanitized = this._sanitizeObject(attribute, depth + 1);
                        this._checkAttributeValue(sanitized.value, depth + 1);
                        return sanitized;
                    });
            } else if (Array.isArray(item))
                result[key] = item.map((entry) => (typeof entry === "object" && entry !== null && !Array.isArray(entry) ? this._sanitizeObject(entry, depth + 1) : entry));
            else if (typeof item === "object" && item !== null) result[key] = this._sanitizeObject(item, depth + 1);
            else result[key] = item;
        }
        return result;
    }

    private _checkAttributeValue(value: OtlpValue | undefined, depth: number): void {
        if (depth > this._maxDepth) throw new AttributeLimitError("Attribute nesting limit exceeded");
        if (typeof value === "string" && value.length > this._maxLength) throw new AttributeLimitError("Attribute length limit exceeded");
        if (Array.isArray(value)) for (const child of value) this._checkAttributeValue(child, depth + 1);
        else if (typeof value === "object" && value !== null) for (const child of Object.values(value)) this._checkAttributeValue(child, depth + 1);
    }
}
