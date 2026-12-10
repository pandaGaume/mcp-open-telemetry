import { resolveTelemetryEventsOptions, type ITelemetryEventsOptions } from "../events/telemetry.events.options.js";
import { validateTelemetryIdentity } from "../contract/index.js";
import { readFile } from "node:fs/promises";
import type { ITelemetryGatewayOptions, IBrokerPublicationOptions } from "../gateway.js";
import type { IHttpReceiverOptions, ITelemetrySource } from "../receiver/index.js";
import type { IMemoryTelemetryStoreOptions } from "../storage/index.js";
import type { IIngestionPipelineOptions } from "../ingestion/index.js";

function object(value: unknown, label: string): Record<string, unknown> {
    if (typeof value !== "object" || value === null || Array.isArray(value)) throw new TypeError(label + " must be an object");
    return value as Record<string, unknown>;
}
function keys(value: Record<string, unknown>, allowed: readonly string[], label: string): void {
    for (const key of Object.keys(value)) if (!allowed.includes(key)) throw new TypeError("Unknown " + label + " setting: " + key);
}
function text(value: unknown, label: string): string {
    if (typeof value !== "string" || !value || value.length > 4096) throw new TypeError(label + " must be a nonempty string");
    return value;
}
function numeric(value: Record<string, unknown>, allowed: readonly string[], label: string): void {
    for (const key of allowed)
        if (value[key] !== undefined && (!Number.isSafeInteger(value[key]) || (value[key] as number) < (key === "port" ? 0 : 1)))
            throw new TypeError(label + "." + key + " must be a positive integer");
}
/** Validate all settings and resolve named secrets before starting any network listener. */
export function parseGatewayConfiguration(value: unknown, development = false, environment: NodeJS.ProcessEnv = process.env): ITelemetryGatewayOptions {
    const input = object(value, "configuration");
    keys(input, ["receiver", "sources", "storage", "privacy", "broker", "events"], "configuration");
    const result: ITelemetryGatewayOptions = { development };
    const receiver = input.receiver === undefined ? {} : object(input.receiver, "receiver");
    const receiverNumbers = ["port", "maxPayloadBytes", "maxDecompressedBytes", "maxConcurrentRequests", "maxRecordsPerBatch", "requestTimeoutMs", "maxRequestsPerSourcePerMinute"];
    keys(receiver, ["host", ...receiverNumbers], "receiver");
    numeric(receiver, receiverNumbers, "receiver");
    if (receiver.host !== undefined) text(receiver.host, "receiver.host");
    result.receiver = { ...receiver } as IHttpReceiverOptions;
    if (input.sources !== undefined) {
        if (!Array.isArray(input.sources) || input.sources.length > 1000) throw new TypeError("sources must be an array of at most 1000 entries");
        result.receiver.sources = input.sources.map((raw, index): ITelemetrySource => {
            const source = object(raw, "source " + index);
            keys(source, ["sourceId", "tenantId", "tokenEnv"], "source");
            const tokenName = text(source.tokenEnv, "source.tokenEnv");
            return {
                sourceId: validateTelemetryIdentity(source.sourceId, "sourceId"),
                tenantId: validateTelemetryIdentity(source.tenantId, "tenantId"),
                token: text(environment[tokenName], "Missing source credential environment variable " + tokenName),
            };
        });
    }
    if (input.storage !== undefined) {
        const storage = object(input.storage, "storage");
        const names = ["maxRecords", "maxBytes", "maxServices", "maxSources", "maxQueryResults", "retentionMs"];
        keys(storage, names, "storage");
        numeric(storage, names, "storage");
        result.storage = { ...storage } as IMemoryTelemetryStoreOptions;
    }
    if (input.privacy !== undefined) {
        const privacy = object(input.privacy, "privacy");
        const flags = ["storeLogBodies", "storeSensitiveContent"],
            limits = ["maxAttributes", "maxAttributeLength", "maxDepth"],
            arrays = ["allowedAttributeKeys", "deniedAttributeKeys"];
        keys(privacy, [...flags, ...limits, ...arrays], "privacy");
        numeric(privacy, limits, "privacy");
        for (const flag of flags) if (privacy[flag] !== undefined && typeof privacy[flag] !== "boolean") throw new TypeError("privacy." + flag + " must be boolean");
        for (const key of arrays)
            if (
                privacy[key] !== undefined &&
                (!Array.isArray(privacy[key]) ||
                    (privacy[key] as unknown[]).length > 1000 ||
                    !(privacy[key] as unknown[]).every((entry) => typeof entry === "string" && entry.length <= 256))
            )
                throw new TypeError("Invalid privacy attribute selection");
        result.privacy = { ...privacy } as IIngestionPipelineOptions;
    }
    if (input.broker !== undefined) {
        const broker = object(input.broker, "broker");
        keys(broker, ["url", "slotName", "secretEnv", "reconnectDelayMs", "maxReconnectDelayMs"], "broker");
        numeric(broker, ["reconnectDelayMs", "maxReconnectDelayMs"], "broker");
        const publication: IBrokerPublicationOptions = { url: text(broker.url, "broker.url") };
        if (broker.slotName !== undefined) publication.slotName = text(broker.slotName, "broker.slotName");
        if (broker.secretEnv !== undefined) publication.secret = text(environment[text(broker.secretEnv, "broker.secretEnv")], "Missing provider credential");
        if (broker.reconnectDelayMs !== undefined) publication.reconnectDelayMs = broker.reconnectDelayMs as number;
        if (broker.maxReconnectDelayMs !== undefined) publication.maxReconnectDelayMs = broker.maxReconnectDelayMs as number;
        result.broker = publication;
    }
    if (input.events !== undefined) result.events = resolveTelemetryEventsOptions(object(input.events, "events") as ITelemetryEventsOptions);
    return result;
}
export async function loadGatewayConfiguration(file: string, development = false): Promise<ITelemetryGatewayOptions> {
    const raw = await readFile(file, "utf8");
    if (Buffer.byteLength(raw, "utf8") > 1024 * 1024) throw new RangeError("Configuration exceeds 1 MiB");
    let value: unknown;
    try {
        value = JSON.parse(raw);
    } catch {
        throw new TypeError("Invalid gateway configuration JSON");
    }
    return parseGatewayConfiguration(value, development);
}
