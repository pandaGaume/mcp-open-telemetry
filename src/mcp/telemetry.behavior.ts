import {
    McpAdapterBase,
    McpBehavior,
    McpToolResults,
    type IMcpRequestContext,
    type McpResource,
    type McpResourceContent,
    type McpResourceTemplate,
    type McpTool,
    type McpToolResult,
} from "@cyanmycelium/mcp-core";
import type { IDiscoveryQuery, ITelemetryQuery, ITelemetryStore } from "../contract/index.js";
import { telemetryTenantId, type TelemetryQueryGuard } from "./telemetry.authorization.js";

const MAX_RESPONSE_BYTES = 1_048_576;
const MAX_QUERY_RESULTS = 500;
const DEFAULT_QUERY_RESULTS = 100;
const LATEST_WINDOW_MS = 86_400_000;
const STRING_FILTERS = [
    "sourceId",
    "serviceId",
    "serviceNamespace",
    "serviceName",
    "serviceInstanceId",
    "scopeName",
    "scopeVersion",
    "eventName",
    "traceId",
    "spanId",
    "metricName",
    "cursor",
] as const;
const QUERY_KEYS = new Set(["tenantId", "from", "to", "limit", "order", "attributes", "resourceAttributes", "severityMin", "severityMax", ...STRING_FILTERS]);

/** Dependencies are injected so the MCP interface does not own storage or ingestion. */
export interface ITelemetryBehaviorOptions {
    readonly store: ITelemetryStore;
    readonly guard: TelemetryQueryGuard;
    /** Global operational counters, protected by telemetry.operations.read. */
    readonly getIngestionStatistics?: () => unknown;
    readonly now?: () => number;
    readonly notificationIntervalMs?: number;
    /** Development only: Core cannot authorize each tenant URI subscription behind a shared broker slot. */
    readonly enableTenantResources?: boolean;
    /** Advertised only when the server also registers the Events extension. */
    readonly eventsEnabled?: boolean;
}

/** Public capability template; each adapter applies its configured store result ceiling. */
export const TELEMETRY_CAPABILITIES = Object.freeze({
    name: "@cyanmycelium/mcp-open-telemetry",
    version: "0.1.0",
    signals: ["logs", "metrics", "traces"],
    ingestion: {
        transport: "otlp-http",
        encodings: ["protobuf", "json"],
        acknowledgement: "Telemetry ingestion only; does not establish application execution or business outcome",
    },
    query: {
        tenantRequired: true,
        maximumResults: MAX_QUERY_RESULTS,
        maximumResponseBytes: MAX_RESPONSE_BYTES,
        pagination: true,
        nanosecondTimestamps: "decimal strings",
        latestWindowMs: LATEST_WINDOW_MS,
    },
    storage: { durable: false, acknowledgement: "Accepted into bounded process memory; lost on restart" },
    tenantResources: false,
    subscriptions: {
        resourceUpdates: false,
        events: false,
        eventsExtension: "io.modelcontextprotocol/events",
        coalesced: true,
        durableReplay: false,
        limitation: "Tenant resource subscriptions require an explicit local development endpoint; shared broker subscriptions cannot enforce per-tenant access.",
    },
    metricAggregations: false,
    traceCompleteness: ["partial", "unknown"],
    unavailable: ["durable storage adapters", "metric rates and percentiles", "dataset export", "gRPC", "durable event replay"],
});

function text(value: unknown, name: string, maximum = 2_048): string {
    if (typeof value !== "string" || value.length === 0 || value.length > maximum) throw new TypeError(`${name} must be a nonempty bounded string`);
    return value;
}

function resultLimit(value: unknown, maximum: number): number {
    if (value === undefined) return Math.min(DEFAULT_QUERY_RESULTS, maximum);
    if (!Number.isSafeInteger(value) || (value as number) < 1 || (value as number) > maximum) throw new RangeError(`limit must be an integer from 1 to ${maximum}`);
    return value as number;
}

function objectFilter(value: unknown, name: string): Record<string, unknown> {
    if (typeof value !== "object" || value === null || Array.isArray(value) || Object.keys(value).length > 64)
        throw new TypeError(`${name} must be an object with at most 64 keys`);
    if (Buffer.byteLength(JSON.stringify(value), "utf8") > 16_384) throw new RangeError(`${name} exceeds the filter size limit`);
    return value as Record<string, unknown>;
}

function readQuery(args: Record<string, unknown>, now: () => number, latest: boolean, maximum: number): ITelemetryQuery {
    for (const key of Object.keys(args)) if (!QUERY_KEYS.has(key)) throw new TypeError(`Unsupported query field: ${key}`);
    if (latest && args.cursor !== undefined && (args.from === undefined || args.to === undefined)) {
        throw new TypeError("Latest pagination requires the from and to bounds returned with the previous page; reuse them with its cursor");
    }
    const query: Record<string, unknown> = {
        tenantId: telemetryTenantId(args.tenantId),
        from: args.from === undefined && latest ? new Date(now() - LATEST_WINDOW_MS).toISOString() : text(args.from, "from", 64),
        to: args.to === undefined && latest ? new Date(now()).toISOString() : text(args.to, "to", 64),
        limit: resultLimit(args.limit, maximum),
        order: latest ? "desc" : (args.order ?? "asc"),
    };
    if (query.order !== "asc" && query.order !== "desc") throw new TypeError("order must be asc or desc");
    for (const key of STRING_FILTERS) if (args[key] !== undefined) query[key] = text(args[key], key);
    for (const key of ["attributes", "resourceAttributes"] as const) if (args[key] !== undefined) query[key] = objectFilter(args[key], key);
    for (const key of ["severityMin", "severityMax"] as const) {
        if (args[key] !== undefined) {
            if (!Number.isInteger(args[key]) || (args[key] as number) < 0 || (args[key] as number) > 24) throw new RangeError(`${key} must be an integer from 0 to 24`);
            query[key] = args[key];
        }
    }
    return query as unknown as ITelemetryQuery;
}

function readDiscovery(args: Record<string, unknown>, maximum: number): IDiscoveryQuery {
    const allowed = new Set(["tenantId", "limit", "cursor", "sourceId", "serviceId"]);
    for (const key of Object.keys(args)) if (!allowed.has(key)) throw new TypeError(`Unsupported discovery field: ${key}`);
    const query: Record<string, unknown> = { tenantId: telemetryTenantId(args.tenantId), limit: resultLimit(args.limit, maximum) };
    for (const key of ["sourceId", "serviceId", "cursor"] as const) if (args[key] !== undefined) query[key] = text(args[key], key);
    return query as unknown as IDiscoveryQuery;
}

function jsonText(value: unknown): string {
    const serialized = JSON.stringify(value);
    if (serialized === undefined || Buffer.byteLength(serialized, "utf8") > MAX_RESPONSE_BYTES)
        throw new RangeError("Response exceeds the MCP byte limit; request a smaller page or narrower filters");
    return serialized;
}

function jsonResult(value: unknown): McpToolResult {
    const serialized = jsonText(value);
    const result: McpToolResult = {
        content: [{ type: "text", text: serialized }],
        ...(typeof value === "object" && value !== null && !Array.isArray(value) ? { structuredContent: value as Record<string, unknown> } : {}),
    };
    if (Buffer.byteLength(JSON.stringify(result), "utf8") > MAX_RESPONSE_BYTES)
        throw new RangeError("Response exceeds the MCP byte limit; request a smaller page or narrower filters");
    return result;
}

const tenantProperty = { type: "string", minLength: 1, maxLength: 256, description: "Tenant selected for the query; access is independently authorized by broker policy." };
const pageProperties = {
    tenantId: tenantProperty,
    limit: { type: "integer", minimum: 1, maximum: MAX_QUERY_RESULTS, default: DEFAULT_QUERY_RESULTS },
    cursor: { type: "string", maxLength: 2_048 },
    sourceId: { type: "string", maxLength: 2_048 },
    serviceId: { type: "string", maxLength: 2_048 },
};
const queryProperties: Record<string, unknown> = {
    ...pageProperties,
    from: { type: "string", maxLength: 64, description: "Inclusive event time: RFC3339 or decimal Unix nanoseconds." },
    to: { type: "string", maxLength: 64, description: "Exclusive event time: RFC3339 or decimal Unix nanoseconds." },
    order: { type: "string", enum: ["asc", "desc"] },
    attributes: { type: "object", maxProperties: 64 },
    resourceAttributes: { type: "object", maxProperties: 64 },
    severityMin: { type: "integer", minimum: 0, maximum: 24 },
    severityMax: { type: "integer", minimum: 0, maximum: 24 },
};
for (const key of STRING_FILTERS) queryProperties[key] ??= { type: "string", maxLength: 2_048 };

function tool(name: string, description: string, properties: Record<string, unknown>, required: string[]): McpTool {
    return {
        name,
        description,
        inputSchema: { type: "object", properties, required, additionalProperties: false },
        annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
    };
}

class TelemetryAdapter extends McpAdapterBase {
    readonly maximumResults: number;
    private readonly options: ITelemetryBehaviorOptions;
    private readonly now: () => number;
    private readonly capabilities: Omit<typeof TELEMETRY_CAPABILITIES, "tenantResources"> & { tenantResources: boolean };

    constructor(options: ITelemetryBehaviorOptions) {
        super("otel");
        this.options = options;
        this.now = options.now ?? Date.now;
        const storeStatus = options.store.status();
        const storeMaximum = storeStatus.limits.maxQueryResults;
        if (!Number.isSafeInteger(storeMaximum) || storeMaximum < 1) throw new RangeError("Store query result ceiling must be a positive safe integer");
        this.maximumResults = Math.min(MAX_QUERY_RESULTS, storeMaximum);
        this.capabilities = {
            ...TELEMETRY_CAPABILITIES,
            storage: { durable: storeStatus.durability !== "memory", acknowledgement: storeStatus.acknowledgement },
            unavailable: TELEMETRY_CAPABILITIES.unavailable.filter((item) => storeStatus.durability === "memory" || item !== "durable storage adapters"),
            query: { ...TELEMETRY_CAPABILITIES.query, maximumResults: this.maximumResults },
            tenantResources: options.enableTenantResources === true,
            subscriptions: { ...TELEMETRY_CAPABILITIES.subscriptions, resourceUpdates: options.enableTenantResources === true, events: options.eventsEnabled === true },
        };
    }

    reportChanged(uri: string): void {
        this._forwardResourceContentChanged(uri);
    }

    override async executeToolAsync(_uri: string, toolName: string, args: Record<string, unknown>, request?: IMcpRequestContext): Promise<McpToolResult> {
        try {
            if (toolName === "otel_get_capabilities") return jsonResult(this.capabilities);
            const tenantId = telemetryTenantId(args.tenantId);
            await this.options.guard(tenantId, request, "telemetry.read");
            if (toolName === "otel_list_sources") return jsonResult(await this.options.store.listSources(readDiscovery(args, this.maximumResults)));
            if (toolName === "otel_list_services") return jsonResult(await this.options.store.listServices(readDiscovery(args, this.maximumResults)));
            if (toolName === "otel_get_service") {
                const serviceId = text(args.serviceId, "serviceId");
                const page = await this.options.store.listServices({ tenantId, serviceId, limit: 1 });
                return jsonResult({ service: page.items[0] ?? null });
            }
            const signals = { logs: "logs", metrics: "metrics", traces: "traces" } as const;
            for (const [suffix, signal] of Object.entries(signals)) {
                if (toolName === `otel_query_${suffix}` || toolName === `otel_get_latest_${suffix}`) {
                    const latest = toolName.includes("get_latest");
                    const query = readQuery(args, this.now, latest, this.maximumResults);
                    const page = await this.options.store.query(signal, query);
                    return jsonResult(latest ? { ...page, from: query.from, to: query.to } : page);
                }
            }
            if (toolName === "otel_get_trace") {
                return jsonResult(await this.options.store.getTrace(tenantId, text(args.traceId, "traceId", 32), resultLimit(args.limit, this.maximumResults)));
            }
            if (toolName === "otel_get_span") {
                return jsonResult({ span: (await this.options.store.getSpan(tenantId, text(args.traceId, "traceId", 32), text(args.spanId, "spanId", 16))) ?? null });
            }
            if (["otel_get_health", "otel_get_ingestion_statistics", "otel_get_storage_status", "otel_get_retention_policy"].includes(toolName)) {
                await this.options.guard(tenantId, request, "telemetry.operations.read");
                const status = this.options.store.status(tenantId);
                if (toolName === "otel_get_storage_status") return jsonResult(status);
                if (toolName === "otel_get_retention_policy") return jsonResult({ tenantId, ...status.retention, durable: status.durability !== "memory" });
                if (toolName === "otel_get_ingestion_statistics")
                    return jsonResult({ scope: "global", statistics: this.options.getIngestionStatistics?.() ?? { available: false } });
                return jsonResult({ status: "development", storage: status.store, durability: status.durability, productionReady: false });
            }
            return McpToolResults.error(`Unknown telemetry tool: ${toolName}`);
        } catch (error) {
            return McpToolResults.error(error instanceof Error ? error.message : "Telemetry query failed");
        }
    }

    override async readResourceAsync(uri: string, request?: IMcpRequestContext): Promise<McpResourceContent | undefined> {
        if (uri === "otel://capabilities") return { uri, mimeType: "application/json", text: jsonText(this.capabilities) };
        if (this.options.enableTenantResources !== true) return undefined;
        const match = /^otel:\/\/tenants\/([^/]+)\/(sources|services|logs\/latest|metrics\/latest|traces\/[0-9a-f]{32}|health|statistics|retention)$/u.exec(uri);
        if (!match) return undefined;
        const encodedTenant = match[1]!;
        const tenantId = telemetryTenantId(decodeURIComponent(encodedTenant));
        if (encodeURIComponent(tenantId) !== encodedTenant) throw new TypeError("Tenant resource URI must use canonical percent encoding");
        const resource = match[2]!;
        const mapping: Record<string, string> = {
            sources: "otel_list_sources",
            services: "otel_list_services",
            "logs/latest": "otel_get_latest_logs",
            "metrics/latest": "otel_get_latest_metrics",
            health: "otel_get_health",
            statistics: "otel_get_ingestion_statistics",
            retention: "otel_get_retention_policy",
        };
        const result = await this.executeToolAsync(
            "otel://capabilities",
            resource.startsWith("traces/") ? "otel_get_trace" : mapping[resource]!,
            {
                tenantId,
                ...(resource.startsWith("traces/") ? { traceId: resource.slice(7) } : {}),
            },
            request
        );
        if (result.isError) throw new Error(result.content[0]?.type === "text" ? result.content[0].text : "Telemetry resource access denied");
        return { uri, mimeType: "application/json", text: result.content[0]?.type === "text" ? result.content[0].text : "{}" };
    }
}

/** Bounded telemetry schemas backed by an injected store and query guard. */
export class TelemetryBehavior extends McpBehavior {
    override get name(): string {
        return "OpenTelemetry";
    }
    override get description(): string {
        return "Bounded OpenTelemetry observation through MCP";
    }
    override get mimeType(): string {
        return "application/json";
    }

    private readonly telemetryAdapter: TelemetryAdapter;
    private readonly maximumResults: number;
    private readonly pending = new Set<string>();
    private readonly intervalMs: number;
    private timer: ReturnType<typeof setTimeout> | undefined;
    private readonly unsubscribe: () => void;
    private readonly enableTenantResources: boolean;

    constructor(options: ITelemetryBehaviorOptions) {
        const adapter = new TelemetryAdapter(options);
        super(adapter, {
            domain: "otel",
            namespace: "capabilities",
            name: "OpenTelemetry",
            description: "Bounded OpenTelemetry observation through MCP",
            mimeType: "application/json",
        });
        this.telemetryAdapter = adapter;
        this.maximumResults = adapter.maximumResults;
        this.enableTenantResources = options.enableTenantResources === true;
        this.intervalMs = options.notificationIntervalMs ?? 100;
        if (!Number.isSafeInteger(this.intervalMs) || this.intervalMs < 1 || this.intervalMs > 60_000) throw new RangeError("notificationIntervalMs must be between 1 and 60000");
        this.unsubscribe = this.enableTenantResources
            ? options.store.onChange((change) => {
                  this.notifyTenantChanged(change.tenantId);
                  for (const traceId of change.traceIds) this.schedule(`otel://tenants/${encodeURIComponent(change.tenantId)}/traces/${traceId}`);
              })
            : () => {};
    }

    /** Called only after ingestion accepted a completed store write. Updates carry no payload. */
    notifyTenantChanged(tenantValue: string): void {
        if (!this.enableTenantResources) return;
        const tenantId = telemetryTenantId(tenantValue);
        for (const resource of ["sources", "services", "logs/latest", "metrics/latest", "health", "statistics"]) {
            this.schedule(`otel://tenants/${encodeURIComponent(tenantId)}/${resource}`);
        }
    }

    private schedule(uri: string): void {
        this.pending.add(uri);
        if (this.timer !== undefined) return;
        this.timer = setTimeout(() => {
            this.timer = undefined;
            const changed = [...this.pending];
            this.pending.clear();
            for (const changedUri of changed) this.telemetryAdapter.reportChanged(changedUri);
        }, this.intervalMs);
        this.timer.unref?.();
    }

    /** Releases the store listener and pending notification timer. */
    dispose(): void {
        this.unsubscribe();
        if (this.timer !== undefined) clearTimeout(this.timer);
        this.timer = undefined;
        this.pending.clear();
        this.telemetryAdapter.dispose();
    }

    protected override _buildResources(): McpResource[] {
        return [{ uri: "otel://capabilities", name: "OpenTelemetry capabilities", mimeType: "application/json" }];
    }

    protected override _buildTemplate(): McpResourceTemplate[] {
        if (!this.enableTenantResources) return [];
        return ["sources", "services", "logs/latest", "metrics/latest", "health", "statistics", "retention", "traces/{traceId}"].map((resource) => ({
            uriTemplate: `otel://tenants/{tenantId}/${resource}`,
            name: `Tenant telemetry ${resource}`,
            mimeType: "application/json",
        }));
    }

    protected override _buildTools(): McpTool[] {
        const limit = { ...pageProperties.limit, maximum: this.maximumResults, default: Math.min(DEFAULT_QUERY_RESULTS, this.maximumResults) };
        const pageSchema = { ...pageProperties, limit };
        const querySchema = { ...queryProperties, limit };
        const tools = [
            tool("otel_get_capabilities", "Read static signal, query, storage and subscription capabilities.", {}, []),
            tool("otel_list_sources", "List authenticated telemetry sources observed in an authorized tenant, with pagination.", pageSchema, ["tenantId"]),
            tool("otel_list_services", "List observed services and their last-seen timestamps. Absence of telemetry does not establish shutdown.", pageSchema, ["tenantId"]),
            tool(
                "otel_get_service",
                "Look up one service by its unambiguous serviceId in an authorized tenant.",
                { tenantId: tenantProperty, serviceId: { type: "string", maxLength: 2_048 } },
                ["tenantId", "serviceId"]
            ),
            tool(
                "otel_get_trace",
                "Read a bounded partial trace with original spans, missing parents and explicit completeness.",
                { tenantId: tenantProperty, traceId: { type: "string", pattern: "^[0-9a-f]{32}$" }, limit },
                ["tenantId", "traceId"]
            ),
            tool(
                "otel_get_span",
                "Read one observed span in an authorized tenant. Missing spans are returned as null.",
                { tenantId: tenantProperty, traceId: { type: "string", pattern: "^[0-9a-f]{32}$" }, spanId: { type: "string", pattern: "^[0-9a-f]{16}$" } },
                ["tenantId", "traceId", "spanId"]
            ),
        ];
        for (const signal of ["logs", "metrics", "traces"]) {
            tools.push(
                tool(`otel_query_${signal}`, `Query original ${signal} records within a required event-time range. Results are bounded and paginated.`, querySchema, [
                    "tenantId",
                    "from",
                    "to",
                ])
            );
            tools.push(
                tool(
                    `otel_get_latest_${signal}`,
                    `Read newest ${signal} first, defaulting to the last 24 hours. Reuse the returned from/to bounds with nextCursor to continue the same page sequence.`,
                    querySchema,
                    ["tenantId"]
                )
            );
        }
        for (const operation of ["health", "ingestion_statistics", "storage_status", "retention_policy"]) {
            tools.push(
                tool(`otel_get_${operation}`, `Read ${operation.replaceAll("_", " ")}. Requires a separate global telemetry.operations.read grant.`, { tenantId: tenantProperty }, [
                    "tenantId",
                ])
            );
        }
        return tools;
    }
}

/** Creates the provider behavior without owning its transport or receiver lifecycle. */
export function createTelemetryBehavior(options: ITelemetryBehaviorOptions): TelemetryBehavior {
    return new TelemetryBehavior(options);
}
