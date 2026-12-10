import { afterEach, describe, expect, it, vi } from "vitest";
import type { IMcpRequestContext, McpExtensionHandler } from "@cyanmycelium/mcp-core";
import type { TelemetryQueryGuard } from "../../src/mcp/telemetry.authorization.js";
import { TelemetryEventJournal, TELEMETRY_OBSERVATIONS_AVAILABLE_EVENT as EVENT, type ITelemetryEventJournalOptions } from "../../src/events/telemetry.event.journal.js";
import { createTelemetryEventsExtension, type ITelemetryEventsExtensionLimits } from "../../src/events/telemetry.events.extension.js";

type Request = Parameters<McpExtensionHandler>[0];
type Response = Awaited<ReturnType<McpExtensionHandler>>;
type Notice = { method: string; params: Record<string, unknown> };
const cleanups: (() => void | Promise<void>)[] = [];
afterEach(async () => {
    for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});
const allowed: TelemetryQueryGuard = async () => {};
const context = (method: string, extra: Partial<IMcpRequestContext> = {}): IMcpRequestContext => ({ sequence: 1, requestId: 1, method, ...extra });
const request = (method: string, values: Record<string, unknown> = {}): Request => ({
    jsonrpc: "2.0",
    id: 1,
    method,
    params: { name: EVENT, arguments: { tenantId: "tenant-a" }, ...values },
});
const payload = (response: Response): Record<string, unknown> => {
    expect(response.error).toBeUndefined();
    return response.result as Record<string, unknown>;
};
const until = async (condition: () => boolean) => {
    await vi.waitFor(() => expect(condition()).toBe(true), { timeout: 1000, interval: 5 });
};
function rig(guard: TelemetryQueryGuard = allowed, limits: ITelemetryEventsExtensionLimits = {}, journalOptions: Partial<ITelemetryEventJournalOptions> = {}) {
    const journal = new TelemetryEventJournal({
        capacityPerTenant: 8,
        maxTenants: 8,
        maxBytes: 65536,
        retentionMs: 60_000,
        maxPayloadBytes: 2048,
        coalesceMs: 0,
        ...journalOptions,
    });
    const extension = createTelemetryEventsExtension({ journal, guard, limits: { streamLeaseMs: 500, authorizationIntervalMs: 20, authorizationTimeoutMs: 100, ...limits } });
    const running: Promise<Response>[] = [];
    const call = (method: string, values: Record<string, unknown> = {}, ctx: Partial<IMcpRequestContext> = {}) =>
        Promise.resolve(extension.methods[method]!(request(method, values), context(method, ctx)));
    const open = (values: Record<string, unknown> = {}, options: { notify?: IMcpRequestContext["notify"]; signal?: AbortSignal } = {}) => {
        const notices: Notice[] = [];
        const controller = new AbortController();
        const result = call("events/stream", values, {
            signal: options.signal ?? controller.signal,
            notify:
                options.notify ??
                ((method, params = {}) => {
                    notices.push({ method, params: structuredClone(params) });
                    return true;
                }),
        });
        running.push(result);
        return { result, notices, controller };
    };
    const publish = (tenantId = "tenant-a", count = 1) => {
        for (let index = 0; index < count; index++) journal.publish({ tenantId, signal: "logs", serviceIds: [], traceIds: [] });
    };
    cleanups.push(async () => {
        extension.detach();
        await Promise.all(running);
        journal.dispose();
    });
    return { journal, extension, call, open, publish };
}

describe("tenant telemetry Events extension", () => {
    it("rejects heartbeat configuration that can overflow client watchdog timers", () => {
        const journal = new TelemetryEventJournal({ capacityPerTenant: 1, maxTenants: 1, maxBytes: 4096, retentionMs: 1000, maxPayloadBytes: 2048, coalesceMs: 0 });
        try {
            expect(() => createTelemetryEventsExtension({ journal, guard: allowed, limits: { heartbeatMs: 2147483647 } })).toThrow(/heartbeat/);
        } finally {
            journal.dispose();
        }
    });
    it("lists only poll/push metadata and refuses webhook methods", async () => {
        const { extension } = rig();
        const listed = await extension.methods["events/list"]!({ jsonrpc: "2.0", id: 1, method: "events/list", params: {} }, context("events/list"));
        expect(payload(listed).events).toMatchObject([{ name: EVENT, delivery: ["poll", "push"] }]);
        expect((await extension.methods["events/subscribe"]!(request("events/subscribe"), context("events/subscribe"))).error?.code).toBe(-32026);
        expect((await extension.methods["events/unsubscribe"]!(request("events/unsubscribe"), context("events/unsubscribe"))).error?.code).toBe(-32026);
    });
    it("uses tenant-bound opaque poll cursors and pages without cross-tenant records", async () => {
        const { journal, call, publish } = rig();
        publish("tenant-a", 3);
        publish("tenant-b");
        const cursor = journal.getTenant("tenant-a").encodeCursor("0");
        const first = payload(await call("events/poll", { cursor, maxEvents: 1 }));
        expect(first.events).toMatchObject([{ data: { tenantId: "tenant-a", agentState: "unknown" } }]);
        expect(first.hasMore).toBe(true);
        expect(first.cursor).not.toBe("1");
        expect(journal.getTenant("tenant-a").decodeCursor(first.cursor)).toEqual({ kind: "valid", sequence: "1" });
        expect((await call("events/poll", { arguments: { tenantId: "tenant-b" }, cursor: first.cursor })).error).toMatchObject({ code: -32602, data: { resetRequired: true } });
    });
    it("signals an authenticated same-tenant epoch reset instead of silently resuming a replaced log", async () => {
        const { journal, call, publish } = rig(allowed, {}, { maxTenants: 1 });
        publish();
        const old = journal.getTenant("tenant-a").encodeCursor("1");
        publish("tenant-b");
        publish();
        const result = payload(await call("events/poll", { cursor: old }));
        expect(result.truncated).toBe(true);
        expect(result.events).toHaveLength(1);
        expect(journal.getTenant("tenant-a").decodeCursor(result.cursor)).toEqual({ kind: "valid", sequence: "1" });
    });
    it.each([
        { arguments: {} },
        { arguments: { tenantId: "tenant-a", signal: "logs" } },
        { arguments: { tenantId: " tenant-b" } },
        { maxEvents: 0 },
        { maxEvents: 101 },
        { maxAgeMs: -1 },
        { maxAgeMs: 1.5 },
        { cursor: "x".repeat(4097) },
        { surprise: true },
    ])("refuses malformed or unbounded poll arguments %j", async (values) => {
        const { call } = rig();
        expect((await call("events/poll", values)).error?.code).toBe(-32602);
    });
    it("rejects unknown types and poll-only stream parameters before opening a stream", async () => {
        const { call } = rig();
        expect((await call("events/poll", { name: "unknown" })).error?.code).toBe(-32023);
        expect((await call("events/stream", { maxEvents: 1 })).error?.code).toBe(-32602);
        expect((await call("events/stream", { heartbeatMs: 0 })).error?.code).toBe(-32602);
    });
    it("fails closed without leaking a guard's private diagnostic", async () => {
        const { call, journal } = rig(async () => {
            throw new Error("private-token-value");
        });
        const answer = await call("events/poll");
        expect(answer.error?.code).toBe(-32024);
        expect(JSON.stringify(answer)).not.toContain("private-token-value");
        expect(journal.status().tenants).toBe(0);
    });
    it("holds an authorization permit until a noncooperative guard really settles", async () => {
        let settle!: () => void;
        const guard = vi.fn(
            () =>
                new Promise<void>((resolve) => {
                    settle = resolve;
                })
        );
        const { call, extension } = rig(guard, { maxConcurrentAuthorizations: 1, authorizationTimeoutMs: 15 });
        expect((await call("events/poll")).error?.code).toBe(-32024);
        expect(extension.status().activeAuthorizations).toBe(1);
        expect((await call("events/poll")).error?.code).toBe(-32025);
        expect(guard).toHaveBeenCalledTimes(1);
        settle();
        await until(() => extension.status().activeAuthorizations === 0);
    });
    it("does not enter Core with a pre-aborted stream signal", async () => {
        const { open, extension } = rig();
        const controller = new AbortController();
        controller.abort();
        const stream = open({}, { signal: controller.signal });
        expect((await stream.result).error?.code).toBe(-32800);
        expect(stream.notices).toEqual([]);
        expect(extension.status().activeStreams).toBe(0);
    });
    it("sends a safe pre-backlog active cursor and all retained events despite a one-item poll limit", async () => {
        const { open, publish, journal } = rig(allowed, { maxPollEvents: 1 });
        publish("tenant-a", 3);
        const view = journal.getTenant("tenant-a");
        const stream = open({ cursor: view.encodeCursor("0") });
        await until(() => stream.notices.filter((item) => item.method === "notifications/events/event").length === 3);
        expect(view.decodeCursor(stream.notices[0]!.params.cursor)).toEqual({ kind: "valid", sequence: "0" });
        const positions = stream.notices.filter((item) => item.method === "notifications/events/event").map((item) => view.decodeCursor(item.params.cursor));
        expect(positions).toEqual([
            { kind: "valid", sequence: "1" },
            { kind: "valid", sequence: "2" },
            { kind: "valid", sequence: "3" },
        ]);
        stream.controller.abort();
        await stream.result;
    });
    it("replays every retained event after a connection closes immediately after active", async () => {
        const { open, publish, journal } = rig();
        publish("tenant-a", 3);
        const view = journal.getTenant("tenant-a");
        const controller = new AbortController();
        let checkpoint: unknown;
        const first = open(
            { cursor: view.encodeCursor("0") },
            {
                signal: controller.signal,
                notify(method, params = {}) {
                    expect(method).toBe("notifications/events/active");
                    checkpoint = params.cursor;
                    controller.abort();
                    return true;
                },
            }
        );
        await first.result;
        expect(view.decodeCursor(checkpoint)).toEqual({ kind: "valid", sequence: "0" });
        const resumed = open({ cursor: checkpoint });
        await until(() => resumed.notices.filter((item) => item.method === "notifications/events/event").length === 3);
        resumed.controller.abort();
        await resumed.result;
    });
    it("closes and releases producer state when notify returns false or throws", async () => {
        for (const throws of [false, true]) {
            const { open, extension } = rig();
            const stream = open(
                {},
                {
                    notify() {
                        if (throws) throw new Error("transport closed");
                        return false;
                    },
                }
            );
            await stream.result;
            expect(extension.status()).toMatchObject({ activeStreams: 0, pendingNotifications: 0, pendingBytes: 0, transportClosures: 1 });
        }
    });
    it("renews output-count budgets from the last delivered event cursor", async () => {
        const { open, publish, journal, extension } = rig(allowed, { maxStreamNotifications: 3 });
        publish("tenant-a", 3);
        const view = journal.getTenant("tenant-a");
        const first = open({ cursor: view.encodeCursor("0") });
        await first.result;
        const firstEvents = first.notices.filter((item) => item.method === "notifications/events/event");
        expect(firstEvents).toHaveLength(1);
        const second = open({ cursor: firstEvents[0]!.params.cursor });
        await second.result;
        const secondEvents = second.notices.filter((item) => item.method === "notifications/events/event");
        expect(secondEvents).toHaveLength(1);
        expect(secondEvents[0]!.params.eventId).not.toBe(firstEvents[0]!.params.eventId);
        expect(view.decodeCursor(secondEvents[0]!.params.cursor)).toEqual({ kind: "valid", sequence: "2" });
        expect(extension.status().outputBudgetClosures).toBe(2);
    });
    it("keeps total serialized notification bytes within the output budget", async () => {
        const { open, publish, journal, extension } = rig(allowed, { maxStreamBytes: 2000 });
        publish("tenant-a", 5);
        const stream = open({ cursor: journal.getTenant("tenant-a").encodeCursor("0") });
        await stream.result;
        const bytes = stream.notices.reduce((total, item) => total + Buffer.byteLength(JSON.stringify({ jsonrpc: "2.0", method: item.method, params: item.params })), 0);
        expect(bytes).toBeLessThanOrEqual(2000);
        expect(extension.status().outputBudgetClosures).toBe(1);
        expect(extension.status()).toMatchObject({ activeStreams: 0, pendingNotifications: 0, pendingBytes: 0 });
    });
    it("ends finite quiet leases without an invented lifecycle state", async () => {
        const { open, extension } = rig(allowed, { streamLeaseMs: 25 });
        const stream = open();
        await stream.result;
        expect(stream.notices.map((item) => item.method)).toEqual(["notifications/events/active"]);
        expect(extension.status()).toMatchObject({ completedLeases: 1, activeStreams: 0, activeAuthorizations: 0 });
    });
    it("periodically revokes an idle stream and prevents later payload delivery", async () => {
        let grant = true;
        const { open, publish, extension } = rig(
            async () => {
                if (!grant) throw new Error("revoked");
            },
            { authorizationIntervalMs: 10 }
        );
        const stream = open();
        await until(() => stream.notices.length === 1);
        grant = false;
        await stream.result;
        publish();
        expect(stream.notices.at(-1)).toMatchObject({ method: "notifications/events/terminated", params: { error: { code: -32024 } } });
        expect(stream.notices.filter((item) => item.method === "notifications/events/event")).toHaveLength(0);
        expect(extension.status()).toMatchObject({ activeStreams: 0, pendingNotifications: 0, pendingBytes: 0 });
    });
    it("reauthorizes before a new payload rather than waiting for the idle timer", async () => {
        let grant = true;
        const { open, publish } = rig(
            async () => {
                if (!grant) throw new Error("revoked");
            },
            { authorizationIntervalMs: 1000 }
        );
        const stream = open();
        await until(() => stream.notices.length === 1);
        grant = false;
        publish();
        await stream.result;
        expect(stream.notices.filter((item) => item.method === "notifications/events/event")).toHaveLength(0);
        expect(stream.notices.at(-1)!.method).toBe("notifications/events/terminated");
    });
    it("bounds synchronous backlog overflow before Core installs its abort listener", async () => {
        let release!: () => void;
        let calls = 0;
        const { open, publish, journal, extension } = rig(
            async () => {
                calls++;
                if (calls > 1)
                    await new Promise<void>((resolve) => {
                        release = resolve;
                    });
            },
            { maxPendingNotifications: 2, authorizationTimeoutMs: 25 }
        );
        publish("tenant-a", 5);
        const stream = open({ cursor: journal.getTenant("tenant-a").encodeCursor("0") });
        await stream.result;
        expect(extension.status()).toMatchObject({ activeStreams: 0, pendingNotifications: 0, pendingBytes: 0, queueOverflows: 1 });
        release?.();
        await until(() => extension.status().activeAuthorizations === 0);
    });
    it("enforces global and per-tenant stream admission", async () => {
        const { open, extension } = rig(allowed, { maxStreams: 2, maxStreamsPerTenant: 1 });
        const first = open();
        await until(() => first.notices.length === 1);
        expect((await open().result).error?.code).toBe(-32025);
        const second = open({ arguments: { tenantId: "tenant-b" } });
        await until(() => second.notices.length === 1);
        expect((await open({ arguments: { tenantId: "tenant-c" } }).result).error?.code).toBe(-32025);
        extension.detach();
        await Promise.all([first.result, second.result]);
        expect(extension.status().activeStreams).toBe(0);
    });
    it("finishes an evicted tenant stream without re-admitting it from the change observer", async () => {
        const { open, publish, journal, extension } = rig(allowed, {}, { maxTenants: 1 });
        const stream = open();
        await until(() => stream.notices.length === 1);
        publish("tenant-b");
        await stream.result;
        expect(journal.status().tenants).toBe(1);
        expect(journal.currentEpoch("tenant-a")).toBeUndefined();
        expect(journal.currentEpoch("tenant-b")).toBeDefined();
        expect(extension.status().activeStreams).toBe(0);
    });
    it("keeps the service journal usable after a reconnect-scoped extension detaches", async () => {
        const { open, publish, journal, extension } = rig();
        publish();
        const cursor = journal.getTenant("tenant-a").encodeCursor("1");
        const stream = open();
        await until(() => stream.notices.length === 1);
        extension.detach();
        await stream.result;
        publish();
        const replacement = createTelemetryEventsExtension({ journal, guard: allowed });
        cleanups.push(() => replacement.detach());
        const answer = await replacement.methods["events/poll"]!(request("events/poll", { cursor }), context("events/poll"));
        expect(payload(answer).events).toHaveLength(1);
        expect(payload(answer).truncated).toBe(false);
    });
    it("refuses a poll page larger than its byte budget", async () => {
        const { journal, publish, call } = rig(allowed, { maxPollBytes: 256 });
        publish();
        expect((await call("events/poll", { cursor: journal.getTenant("tenant-a").encodeCursor("0") })).error?.code).toBe(-32025);
    });
});
