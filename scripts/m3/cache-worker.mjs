import { createRequire } from "node:module";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
let server, transport, store;
let starting = false;
process.on("message", (configuration) => {
    if (starting || configuration?.type !== "start") return;
    starting = true;
    void (async () => {
        const requireCache = createRequire(join(configuration.cacheRoot, "package.json"));
        const { MemoryCacheStore, CacheBehavior, buildCacheDeclaration } = await import(pathToFileURL(join(configuration.cacheRoot, "packages/mcp-cache/dist/index.js")).href);
        const { McpServerBuilder } = await import(pathToFileURL(requireCache.resolve("@cyanmycelium/mcp-core")).href);
        const { DirectTransport } = await import(pathToFileURL(requireCache.resolve("@cyanmycelium/mcp-broker-provider")).href);
        const { BrokerAccessGuard } = await import(pathToFileURL(join(configuration.cacheRoot, "node_modules/@cyanmycelium/mcp-uns/dist/index.js")).href);
        store = new MemoryCacheStore({ maxEntries: 128, defaultTtlMs: 30000, limits: { maxIdsPerCall: 128, maxValueBytes: 262144, maxTtlMs: 30000, maxScanItems: 128 } });
        transport = new DirectTransport(configuration.providerUrl, { secret: configuration.secret });
        server = new McpServerBuilder()
            .withName("m3-cache")
            .withTransport(transport)
            .register(new CacheBehavior(store, new BrokerAccessGuard(transport.broker)))
            .build();
        await server.start();
        const declaration = await transport.broker.declare(buildCacheDeclaration({ version: "1", namespace: "uns://opentelemetry/records" }));
        if (!declaration.accepted) throw new Error("Cache declaration refused");
        process.send?.({ type: "ready", freshMemoryStore: true, pid: process.pid });
    })().catch((error) => {
        process.send?.({
            type: "failed",
            reason: String(error?.message ?? error)
                .replaceAll(configuration.secret, "[redacted]")
                .slice(0, 500),
        });
        process.exitCode = 1;
        transport?.close();
    });
});
const stop = () => {
    void (async () => {
        await server?.stop();
        transport?.close();
        await store?.closeAsync();
        process.exit(0);
    })();
};
process.once("SIGINT", stop);
process.once("SIGTERM", stop);
