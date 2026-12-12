import { afterEach, describe, expect, it, vi } from "vitest";
import { TelemetryGateway } from "../../src/gateway.js";
import { MemoryTelemetryStore } from "../../src/storage/memory.telemetry.store.js";

const cleanup: TelemetryGateway[] = [];
afterEach(async () => {
    for (const gateway of cleanup.splice(0)) await gateway.stop().catch(() => {});
});
function deferred(): { promise: Promise<void>; resolve: () => void } {
    let resolve!: () => void;
    const promise = new Promise<void>((complete) => {
        resolve = complete;
    });
    return { promise, resolve };
}
describe("store initialization before ingestion", () => {
    it("does not bind the receiver before the store is ready", async () => {
        const ready = deferred();
        const initialize = vi.fn(() => ready.promise);
        const store = Object.assign(new MemoryTelemetryStore(), { initialize });
        const gateway = new TelemetryGateway({ development: true, receiver: { port: 0 }, store });
        cleanup.push(gateway);
        const starting = gateway.start();
        await vi.waitFor(() => expect(initialize).toHaveBeenCalledOnce());
        expect(gateway.receiver.address).toBeUndefined();
        ready.resolve();
        await starting;
        expect(gateway.receiver.address).toBeDefined();
        const health = await fetch(gateway.receiver.address + "/health");
        expect(health.status).toBe(200);
        await health.arrayBuffer();
    });
    it("fails closed and closes resources once when initialization fails", async () => {
        const initialize = vi.fn(async () => {
            throw new Error("primary unavailable");
        });
        const store = Object.assign(new MemoryTelemetryStore(), { initialize });
        const close = vi.spyOn(store, "close");
        const gateway = new TelemetryGateway({ development: true, receiver: { port: 0 }, store });
        cleanup.push(gateway);
        await expect(gateway.start()).rejects.toThrow("primary unavailable");
        expect(gateway.receiver.address).toBeUndefined();
        expect(close).toHaveBeenCalledOnce();
        await gateway.stop();
        expect(close).toHaveBeenCalledOnce();
    });
    it("stopping a pending initialization prevents listening afterwards", async () => {
        const ready = deferred();
        const initialize = vi.fn(() => ready.promise);
        const store = Object.assign(new MemoryTelemetryStore(), { initialize });
        const gateway = new TelemetryGateway({ development: true, receiver: { port: 0 }, store });
        cleanup.push(gateway);
        const starting = gateway.start();
        await vi.waitFor(() => expect(initialize).toHaveBeenCalledOnce());
        const stopping = gateway.stop();
        ready.resolve();
        await Promise.all([starting, stopping]);
        expect(gateway.receiver.address).toBeUndefined();
    });
});
