#!/usr/bin/env node
import { TelemetryGateway } from "./gateway.js";
import { loadGatewayConfiguration, parseGatewayConfiguration } from "./configuration/index.js";

const args = process.argv.slice(2);
if (args.includes("--help")) {
    console.log("mcp-open-telemetry [--config FILE] [--dev]");
    console.log("--dev explicitly enables anonymous loopback ingestion; configuration can add a local broker.");
} else {
    try {
        let file: string | undefined,
            development = false;
        for (let index = 0; index < args.length; index++) {
            if (args[index] === "--dev") development = true;
            else if (args[index] === "--config" && args[index + 1]) file = args[++index];
            else throw new Error("Unknown argument; use --help");
        }
        const options = file ? await loadGatewayConfiguration(file, development) : parseGatewayConfiguration({}, development);
        const gateway = new TelemetryGateway(options);
        await gateway.start();
        const storage = gateway.store.status();
        console.log(
            JSON.stringify({
                receiver: gateway.receiver.address,
                storage: { store: storage.store, durability: storage.durability, acknowledgement: storage.acknowledgement },
                development,
                broker: gateway.brokerStatus(),
            })
        );
        let stopping = false;
        const shutdown = () => {
            if (stopping) return;
            stopping = true;
            void gateway.stop().then(
                () => {
                    process.exitCode = 0;
                },
                () => {
                    process.exitCode = 1;
                }
            );
        };
        process.once("SIGINT", shutdown);
        process.once("SIGTERM", shutdown);
    } catch (error) {
        console.error(error instanceof Error ? error.message : "Cannot start telemetry gateway");
        process.exitCode = 1;
    }
}
