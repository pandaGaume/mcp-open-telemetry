import { defineConfig } from "tsup";
export default defineConfig({
    entry: { index: "src/index.ts", cli: "src/cli.ts", "protocol/index": "src/protocol/index.ts" },
    format: ["esm"],
    target: "node22",
    platform: "node",
    splitting: true,
    sourcemap: true,
    clean: true,
    dts: true,
    external: ["@cyanmycelium/protobuf", "@cyanmycelium/mcp-core", "@cyanmycelium/mcp-broker-provider"],
});
