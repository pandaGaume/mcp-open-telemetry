import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import { afterEach, describe, expect, it } from "vitest";
import { McpEventLog, MCP_EVENTS_ERROR_CODES } from "@cyanmycelium/mcp-core";
import { TelemetryEventJournal, TELEMETRY_OBSERVATIONS_AVAILABLE_EVENT as EVENT } from "../../src/events/telemetry.event.journal.js";
import type { ITelemetryEventJournalOptions } from "../../src/events/telemetry.event.journal.js";
import type { ITelemetryStoreChange } from "../../src/contract/index.js";

const base: ITelemetryEventJournalOptions = { capacityPerTenant: 4, maxTenants: 4, maxBytes: 65536, retentionMs: 60000, maxPayloadBytes: 2048, coalesceMs: 0 };
const journals: TelemetryEventJournal[] = [];
function journal(options: Partial<ITelemetryEventJournalOptions> = {}, runtime: { now?: () => number; cursorKey?: Uint8Array } = {}): TelemetryEventJournal {
    const value = new TelemetryEventJournal({ ...base, ...options }, runtime);
    journals.push(value);
    return value;
}
const change = (tenantId = "tenant-a", signal: ITelemetryStoreChange["signal"] = "logs"): ITelemetryStoreChange => ({
    tenantId,
    signal,
    serviceIds: ["private-service"],
    traceIds: ["private-trace"],
});
const read = (value: TelemetryEventJournal, tenantId = "tenant-a", from = 0) => value.getTenant(tenantId).log.read(EVENT, { tenantId }, from);

afterEach(() => {
    for (const value of journals.splice(0)) value.dispose();
});

describe("bounded tenant event journal", () => {
    it("uses Core replay and publishes only the fixed accepted-change advisory", () => {
        const value = journal();
        value.publish(change());
        const tenant = value.getTenant("tenant-a");
        expect(tenant.log).toBeInstanceOf(McpEventLog);
        expect(read(value).events[0]?.occurrence.data).toEqual({
            tenantId: "tenant-a",
            signal: "logs",
            observationsAvailable: true,
            agentState: "unknown",
            basis: "accepted-store-change",
            durability: "memory",
        });
        expect(JSON.stringify(read(value))).not.toMatch(/private-service|private-trace|working|complete|failed/);
        expect(tenant.log.read(EVENT, { tenantId: "tenant-b" }, 0).events).toEqual([]);
    });

    it("keeps tenant positions local and encrypts cursors without shared progress", () => {
        const value = journal();
        value.publish(change("tenant-a"));
        const a = value.getTenant("tenant-a");
        const cursor = a.encodeCursor("1");
        for (let count = 0; count < 10; count++) value.publish(change("tenant-b"));
        expect(a.log.head).toBe(1);
        expect(value.getTenant("tenant-b").log.head).toBe(10);
        expect(a.decodeCursor(cursor)).toEqual({ kind: "valid", sequence: "1" });
        expect(cursor).not.toContain("tenant-a");
        expect(a.encodeCursor("1")).not.toBe(cursor);
        expect(value.getTenant("tenant-b").decodeCursor(cursor)).toEqual({ kind: "invalid" });
    });

    it("retains a stable empty bootstrap without allowing reads to evict published tenants", () => {
        const value = journal({ maxTenants: 2 });
        value.publish(change("tenant-a"));
        const a = value.getTenant("tenant-a");
        const empty = value.getTenant("tenant-empty", { create: false });
        const cursor = empty.encodeCursor("0");
        expect(value.getTenant("tenant-empty")).toBe(empty);
        expect(empty.decodeCursor(cursor)).toEqual({ kind: "valid", sequence: "0" });
        expect(() => value.getTenant("tenant-overflow")).toThrow(expect.objectContaining({ code: MCP_EVENTS_ERROR_CODES.resourceExhausted }));
        expect(value.getTenant("tenant-a")).toBe(a);
        value.publish(change("tenant-b"));
        expect(value.getTenant("tenant-a")).toBe(a);
        expect(value.status().tenants).toBe(2);
    });

    it("publishes into the same empty Core log so waiting readers keep their bootstrap", () => {
        const value = journal();
        const empty = value.getTenant("tenant-a");
        const observed: number[] = [];
        empty.log.onPublished.subscribe(({ seq }) => observed.push(seq));
        value.publish(change());
        expect(value.getTenant("tenant-a")).toBe(empty);
        expect(observed).toEqual([1]);
    });

    it("reports Core gaps on capacity overflow instead of silently replaying an incomplete prefix", () => {
        const value = journal({ capacityPerTenant: 2 });
        value.publish(change());
        const cursor = value.getTenant("tenant-a").encodeCursor("0");
        value.publish(change());
        value.publish(change());
        expect(value.getTenant("tenant-a").decodeCursor(cursor)).toEqual({ kind: "valid", sequence: "0" });
        expect(read(value)).toMatchObject({ truncated: true, seq: 3 });
        expect(read(value).events.map((entry) => entry.seq)).toEqual([2, 3]);
        expect(value.status().retainedEvents).toBe(2);
    });

    it("renews tenant epochs after trusted capacity eviction and rejects stale live views", () => {
        const value = journal({ maxTenants: 1 });
        value.publish(change());
        const old = value.getTenant("tenant-a");
        const cursor = old.encodeCursor("1");
        value.publish(change("tenant-b"));
        expect(old.decodeCursor(cursor)).toMatchObject({ kind: "reset", sequence: "0" });
        value.publish(change("tenant-a"));
        const current = value.getTenant("tenant-a");
        expect(current.epoch).not.toBe(old.epoch);
        expect(current.log.head).toBe(1);
        expect(current.decodeCursor(cursor)).toMatchObject({ kind: "reset", sequence: "0" });
    });

    it("expires entire tenant Core logs and bounded empty namespaces by time", () => {
        let now = 1000;
        const value = journal({ retentionMs: 1000 }, { now: () => now });
        value.publish(change());
        const a = value.getTenant("tenant-a");
        const cursor = a.encodeCursor("1");
        value.getTenant("tenant-empty");
        now = 1500;
        value.publish(change("tenant-b"));
        now = 2000;
        expect(value.status()).toMatchObject({ tenants: 1, retainedEvents: 1 });
        expect(value.getTenant("tenant-a").decodeCursor(cursor)).toMatchObject({ kind: "reset", sequence: "0" });
        expect(value.getTenant("tenant-b").log.head).toBe(1);
    });

    it("enforces physical encoded-byte bounds and signals same-tenant budget rotation", () => {
        const sample = journal();
        sample.publish(change());
        const eventBytes = Buffer.byteLength(JSON.stringify(read(sample).events[0]?.occurrence));
        const value = journal({ maxBytes: eventBytes + 1, maxPayloadBytes: 256 });
        value.publish(change());
        const old = value.getTenant("tenant-a");
        const cursor = old.encodeCursor("1");
        value.publish(change());
        expect(value.status().bytes).toBeLessThanOrEqual(eventBytes + 1);
        expect(value.status().retainedEvents).toBe(1);
        expect(value.getTenant("tenant-a").decodeCursor(cursor)).toMatchObject({ kind: "reset", sequence: "0" });
        expect(value.getTenant("tenant-a").epoch).not.toBe(old.epoch);
    });

    it("keeps total bytes and accounting bounded during cross-tenant churn and ring wrap", () => {
        const value = journal({ capacityPerTenant: 2, maxTenants: 3, maxBytes: 1200, maxPayloadBytes: 256 });
        for (let count = 0; count < 30; count++) {
            value.publish(change(`tenant-${count % 4}`));
            expect(value.status().bytes).toBeLessThanOrEqual(1200);
            expect(value.status().retainedEvents).toBeLessThanOrEqual(6);
            expect(value.status().tenants).toBeLessThanOrEqual(3);
        }
        expect(value.status().bytes).toBeGreaterThan(0);
    });

    it("drops oversized payloads before admitting namespaces and ignores unrelated source details", () => {
        const value = journal({ maxPayloadBytes: 20 });
        value.publish(change());
        expect(value.status()).toMatchObject({ tenants: 0, bytes: 0, dropped: { oversizedPayload: 1, byteBudget: 0 } });
    });

    it("coalesces repeated accepted changes to at most one event per tenant and signal per flush", () => {
        const value = journal({ coalesceMs: 1000 });
        for (let count = 0; count < 20; count++) value.publish(change());
        value.publish(change("tenant-a", "metrics"));
        value.publish(change("tenant-a", "traces"));
        expect(value.status()).toMatchObject({ retainedEvents: 0, pendingEvents: 3 });
        value.flush();
        expect(value.status()).toMatchObject({ retainedEvents: 3, pendingEvents: 0 });
        expect(read(value).events.map((entry) => entry.occurrence.data.signal)).toEqual(["logs", "metrics", "traces"]);
    });

    it("notifies tenant-only changes, tolerates failed listeners and closes cleanly", () => {
        const value = journal();
        const tenants: string[] = [];
        value.onChange(() => {
            throw new Error("observer failed");
        });
        const unsubscribe = value.onChange((tenantId) => tenants.push(tenantId));
        value.publish(change());
        expect(tenants).toEqual(["tenant-a"]);
        unsubscribe();
        const view = value.getTenant("tenant-a");
        const cursor = view.encodeCursor("1");
        value.dispose();
        expect(value.status()).toMatchObject({ tenants: 0, bytes: 0, disposed: true });
        expect(view.decodeCursor(cursor)).toEqual({ kind: "invalid" });
        expect(() => value.publish(change())).toThrow(/disposed/);
    });

    it("rejects malformed, tampered, foreign and authenticated future/event-mismatched cursors", () => {
        const key = randomBytes(32);
        const value = journal({}, { cursorKey: key });
        value.publish(change());
        const view = value.getTenant("tenant-a");
        const cursor = view.encodeCursor("1")!;
        for (const invalid of [undefined, 0, "0", "-1", "evt1.###", cursor + "=", "x".repeat(2049), cursor.slice(0, 15) + (cursor[15] === "A" ? "B" : "A") + cursor.slice(16)])
            expect(view.decodeCursor(invalid)).toEqual({ kind: "invalid" });
        expect(view.decodeCursor(null)).toEqual({ kind: "valid", sequence: null });
        expect(view.encodeCursor(null)).toBeNull();
        expect(() => view.encodeCursor("2")).toThrow(/position/);
        const bytes = Buffer.from(cursor.slice(5), "base64url");
        const aad = Buffer.from(`telemetry-events:1\u0000tenant-a\u0000${EVENT}`);
        const decipher = createDecipheriv("aes-256-gcm", key, bytes.subarray(0, 12));
        decipher.setAAD(aad);
        decipher.setAuthTag(bytes.subarray(-16));
        const payload = JSON.parse(Buffer.concat([decipher.update(bytes.subarray(12, -16)), decipher.final()]).toString("utf8")) as Record<string, unknown>;
        const forge = (changes: Record<string, unknown>) => {
            const iv = randomBytes(12);
            const cipher = createCipheriv("aes-256-gcm", key, iv);
            cipher.setAAD(aad);
            const encrypted = Buffer.concat([cipher.update(JSON.stringify({ ...payload, ...changes })), cipher.final()]);
            return `evt1.${Buffer.concat([iv, encrypted, cipher.getAuthTag()]).toString("base64url")}`;
        };
        expect(view.decodeCursor(forge({ sequence: "2" }))).toEqual({ kind: "invalid" });
        expect(view.decodeCursor(forge({ sequence: "9007199254740992" }))).toEqual({ kind: "invalid" });
        expect(view.decodeCursor(forge({ name: "other-event" }))).toEqual({ kind: "invalid" });
    });

    it("authenticates instance resets only with an explicitly reused key; random old keys fail closed", () => {
        const key = randomBytes(32);
        const first = journal({}, { cursorKey: key });
        first.publish(change());
        const cursor = first.getTenant("tenant-a").encodeCursor("1");
        const sameKey = journal({}, { cursorKey: key });
        expect(sameKey.getTenant("tenant-a").decodeCursor(cursor)).toMatchObject({ kind: "reset", sequence: "0" });
        expect(journal().getTenant("tenant-a").decodeCursor(cursor)).toEqual({ kind: "invalid" });
    });

    it("lets synchronous eviction watchers inspect epochs without admitting replacement namespaces", () => {
        const value = journal({ maxTenants: 1 });
        value.publish(change("tenant-a"));
        const oldEpoch = value.currentEpoch("tenant-a");
        const observed: (string | undefined)[] = [];
        value.onChange((tenantId) => observed.push(value.currentEpoch(tenantId)));
        value.publish(change("tenant-b"));
        expect(observed[0]).toBeUndefined();
        expect(value.currentEpoch("tenant-a")).toBeUndefined();
        expect(value.currentEpoch("tenant-b")).toBeDefined();
        expect(value.currentEpoch("tenant-b")).not.toBe(oldEpoch);
        expect(value.status()).toMatchObject({ tenants: 1, retainedEvents: 1 });
        const before = value.status();
        expect(value.currentEpoch("tenant-never-admitted")).toBeUndefined();
        expect(value.status()).toEqual(before);
    });

    it("does not append to an evicted log when a Core publication listener reenters the journal", () => {
        const value = journal({ maxTenants: 1, coalesceMs: 1000 });
        const a = value.getTenant("tenant-a");
        let once = false;
        a.log.onPublished.subscribe(() => {
            if (once) return;
            once = true;
            value.publish(change("tenant-b"));
            value.flush();
        });
        value.publish(change("tenant-a", "logs"));
        value.publish(change("tenant-a", "metrics"));
        value.flush();
        const retained = read(value, "tenant-b").events[0]?.occurrence;
        expect(value.status()).toMatchObject({ tenants: 1, retainedEvents: 1, bytes: Buffer.byteLength(JSON.stringify(retained)) });
        expect(value.currentEpoch("tenant-a")).toBeUndefined();
    });
    it("accepts flat gateway options while retaining only the six journal limits", () => {
        const flat = { ...base, enabled: true, maxStreams: 8 };
        const value = new TelemetryEventJournal(flat);
        journals.push(value);
        value.publish(change());
        expect(value.status().retainedEvents).toBe(1);
        expect(value.status().limits).toEqual(base);
    });
    it("validates options and trusted identities before allocation", () => {
        expect(() => journal({ capacityPerTenant: 0 })).toThrow(/option/);
        expect(() => journal({}, { cursorKey: new Uint8Array(8) })).toThrow(/32 bytes/);
        const value = journal();
        expect(() => value.getTenant("../*")).toThrow();
        expect(() => value.publish(change(" tenant-a"))).toThrow();
        expect(value.status().tenants).toBe(0);
    });
});
