export class TelemetryStoreError extends Error {
    constructor(
        readonly code: "invalid_envelope" | "invalid_query" | "invalid_cursor" | "store_closed",
        message: string
    ) {
        super(message);
        this.name = "TelemetryStoreError";
    }
}
