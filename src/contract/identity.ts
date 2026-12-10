/** Validate trusted source/tenant identifiers before accepting data or building a policy path. */
export function validateTelemetryIdentity(value: unknown, label: string): string {
    if (
        typeof value !== "string" ||
        value.length === 0 ||
        value.length > 256 ||
        value !== value.trim() ||
        value === "." ||
        value === ".." ||
        value.includes("*") ||
        /[\u0000-\u001f\u007f-\u009f]/u.test(value)
    ) {
        throw new TypeError(`${label} must be an unpadded identifier of 1 to 256 characters without controls, wildcards or dot segments`);
    }
    try {
        encodeURIComponent(value);
    } catch {
        throw new TypeError(`${label} must contain valid Unicode`);
    }
    return value;
}
