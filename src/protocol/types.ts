/** Supported stable OTLP signal families. */
export type TelemetrySignal = "logs" | "metrics" | "traces";

/** Protobuf floating point special values use the standard JSON strings. */
export type OtlpFloat = number | "NaN" | "Infinity" | "-Infinity";

/** Lossless OTLP JSON representation, including decimal-string 64-bit values. */
export type OtlpValue = string | number | boolean | null | OtlpObject | OtlpValue[];

export interface OtlpObject {
    [key: string]: OtlpValue | undefined;
}

export interface FieldDescriptor {
    id: number;
    name: string;
    protoName: string;
    type: string;
    repeated?: boolean;
    optional?: boolean;
    oneof?: string;
    packed?: boolean;
}

export interface MessageDescriptor {
    name: string;
    package: string;
    fields: FieldDescriptor[];
}

export interface SchemaDescriptor {
    version: string;
    files: { name: string; package: string; imports: string[] }[];
    messages: Record<string, MessageDescriptor>;
    enums: Record<string, { name: string; values: Record<string, number> }>;
}
