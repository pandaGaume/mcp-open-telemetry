import type { IMcpRequestContext } from "@cyanmycelium/mcp-core";
import { callerReferenceOf, type BrokerClient, type IAuthorizationDeclaration } from "@cyanmycelium/mcp-broker-provider";
import { validateTelemetryIdentity } from "../contract/index.js";

/** Data access and global operational access have separate grants. */
export type TelemetryCapability = "telemetry.read" | "telemetry.operations.read";

/** Implementations must reject rather than infer identity from telemetry attributes. */
export type TelemetryQueryGuard = (tenantId: string, request: IMcpRequestContext | undefined, capability?: TelemetryCapability) => Promise<void>;

/** Declares query rights to the broker; the declaration grants no permissions. */
export const TELEMETRY_DECLARATION: IAuthorizationDeclaration = Object.freeze({
    version: "1",
    domain: "telemetry",
    namespace: { resource: "/tenants" },
    capabilities: ["telemetry.read", "telemetry.operations.read"],
});

/** A canonical tenant identifier is one bounded URI segment. */
export function telemetryTenantId(value: unknown): string {
    return validateTelemetryIdentity(value, "tenantId");
}

/** Broker decisions are requested while the caller reference remains pending. */
export function createBrokerTelemetryGuard(broker: Pick<BrokerClient, "authorize">): TelemetryQueryGuard {
    return async (tenantValue, request, capability = "telemetry.read") => {
        const tenantId = telemetryTenantId(tenantValue);
        request?.signal?.throwIfAborted();
        const caller = callerReferenceOf(request?.meta);
        if (!caller) throw new Error("Telemetry access denied: a broker caller reference is required");
        const resourcePath = capability === "telemetry.operations.read" ? "/tenants" : `/tenants/${encodeURIComponent(tenantId)}`;
        const answer = await broker.authorize({
            principal: { type: "caller-ref", ref: caller.ref },
            checks: [{ capability, resource: `otel:${resourcePath}`, resourcePath }],
        });
        const decision = answer.decisions[0];
        request?.signal?.throwIfAborted();
        if (answer.decisions.length !== 1 || decision?.effect !== "allow" || !decision.allowed) {
            throw new Error("Telemetry access denied by broker policy");
        }
    };
}

/** For an explicitly configured local development endpoint only. */
export function createDevelopmentTelemetryGuard(options: { readonly loopbackOnly: true }): TelemetryQueryGuard {
    if (options.loopbackOnly !== true) throw new Error("Development telemetry access requires a loopback-only endpoint");
    return (tenantId) => {
        telemetryTenantId(tenantId);
        return Promise.resolve();
    };
}
