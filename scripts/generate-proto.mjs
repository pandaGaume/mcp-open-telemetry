import { createHash } from "node:crypto";
import { readFile, mkdir, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";

// This build-time reader accepts only the grammar used by the pinned schemas.
// It is not a general-purpose protobuf compiler and never fetches dependencies.
const root = new URL("../", import.meta.url);
const manifest = JSON.parse(await readFile(new URL("proto/manifest.json", root), "utf8"));
const scalarTypes = new Set(["double", "float", "int32", "int64", "uint32", "uint64", "sint32", "sint64", "fixed32", "fixed64", "sfixed32", "sfixed64", "bool", "string", "bytes"]);
const messages = {};
const enums = {};
const files = [];
const camel = (name) => name.replace(/_([a-z])/g, (_, letter) => letter.toUpperCase());

function parse(source, filename) {
    const tokens = [];
    const lexer = /\s+|\/\/[^\n]*|\/\*[\s\S]*?\*\/|"(?:\\.|[^"\\])*"|\.?[A-Za-z_][\w]*(?:\.[A-Za-z_][\w]*)*|-?(?:0x[\da-fA-F]+|\d+)|[{}\[\]();=,< >]/gy;
    let position = 0;
    while (position < source.length) {
        lexer.lastIndex = position;
        const match = lexer.exec(source);
        if (!match) throw new Error(`${filename}: unsupported character at ${position}`);
        position = lexer.lastIndex;
        const token = match[0];
        if (!/^\s|^\/\//.test(token) && !token.startsWith("/*")) tokens.push(token);
    }
    let offset = 0;
    let packageName = "";
    const imports = [];
    const take = () => {
        const token = tokens[offset++];
        if (token === undefined) throw new Error(`${filename}: unexpected end of schema`);
        return token;
    };
    const expect = (expected) => {
        const actual = take();
        if (actual !== expected) throw new Error(`${filename}: expected ${expected}, found ${actual} near ${tokens.slice(Math.max(0, offset - 5), offset + 5).join(" ")}`);
    };
    const statement = () => {
        while (take() !== ";") {}
    };
    const block = () => {
        expect("{");
        let depth = 1;
        while (depth) {
            const token = take();
            if (token === "{") depth++;
            else if (token === "}") depth--;
        }
    };
    function parseEnum(parent) {
        const name = take();
        const fullName = `${parent}.${name}`;
        const values = {};
        expect("{");
        while (tokens[offset] !== "}") {
            const key = take();
            if (key === "option" || key === "reserved") {
                statement();
                continue;
            }
            expect("=");
            values[key] = Number(take());
            if (tokens[offset] === "[") {
                while (take() !== "]") {}
            }
            expect(";");
        }
        expect("}");
        enums[fullName] = { name: fullName, values };
    }
    function field(parent, token, oneof) {
        let qualifier;
        if (token === "repeated" || token === "optional") {
            qualifier = token;
            token = take();
        }
        if (token === "map" || token === "required") throw new Error(`${filename}: unsupported field qualifier ${token}`);
        const type = token;
        const protoName = take();
        expect("=");
        const id = Number(take());
        if (!Number.isInteger(id) || id < 1 || id > 536870911) throw new Error(`${filename}: invalid field number`);
        const options = {};
        if (tokens[offset] === "[") {
            take();
            while (tokens[offset] !== "]") {
                const key = take();
                expect("=");
                options[key] = take();
                if (tokens[offset] === ",") take();
            }
            expect("]");
        }
        expect(";");
        const f = { id, name: options.json_name ? JSON.parse(options.json_name) : camel(protoName), protoName, type };
        if (qualifier === "repeated") f.repeated = true;
        if (qualifier === "optional") f.optional = true;
        if (oneof) f.oneof = oneof;
        if (options.packed === "false") f.packed = false;
        parent.fields.push(f);
    }
    function parseMessage(parent) {
        const name = take();
        const fullName = `${parent}.${name}`;
        const message = { name: fullName, package: packageName, fields: [] };
        messages[fullName] = message;
        expect("{");
        while (tokens[offset] !== "}") {
            const token = take();
            if (token === ";") continue;
            if (token === "message") parseMessage(fullName);
            else if (token === "enum") parseEnum(fullName);
            else if (token === "reserved" || token === "option") statement();
            else if (token === "oneof") {
                const oneof = take();
                expect("{");
                while (tokens[offset] !== "}") field(message, take(), oneof);
                expect("}");
            } else field(message, token);
        }
        expect("}");
    }
    while (offset < tokens.length) {
        const token = take();
        if (token === ";") continue;
        if (token === "syntax") {
            expect("=");
            expect('"proto3"');
            expect(";");
        } else if (token === "package") {
            packageName = take();
            expect(";");
        } else if (token === "import") {
            imports.push(JSON.parse(take()));
            expect(";");
        } else if (token === "option") statement();
        else if (token === "message") parseMessage(packageName);
        else if (token === "enum") parseEnum(packageName);
        else if (token === "service") {
            take();
            block();
        } else throw new Error(`${filename}: unsupported declaration ${token}`);
    }
    files.push({ name: filename, package: packageName, imports });
}

for (const entry of manifest.files) {
    const bytes = await readFile(new URL(`proto/${entry.path}`, root));
    if (createHash("sha256").update(bytes).digest("hex") !== entry.sha256) throw new Error(`Schema checksum mismatch: ${entry.path}`);
    if (entry.path.endsWith(".proto")) parse(bytes.toString("utf8"), entry.path);
}

const allTypes = new Set([...Object.keys(messages), ...Object.keys(enums)]);
for (const message of Object.values(messages)) {
    const ids = new Set();
    for (const field of message.fields) {
        if (ids.has(field.id)) throw new Error(`Duplicate field id in ${message.name}`);
        ids.add(field.id);
        if (scalarTypes.has(field.type)) continue;
        const rawType = field.type.replace(/^\./, "");
        const scopes = message.name.split(".");
        let resolved;
        while (scopes.length && !resolved) {
            const candidate = `${scopes.join(".")}.${rawType}`;
            if (allTypes.has(candidate)) resolved = candidate;
            scopes.pop();
        }
        if (!resolved && allTypes.has(rawType)) resolved = rawType;
        if (!resolved) throw new Error(`Unresolved type ${field.type} in ${message.name}`);
        field.type = resolved;
    }
}
const publicNames = {};
for (const name of allTypes) {
    let publicName = name
        .replace(/^opentelemetry\.proto\.[^.]+\.v1\./, "")
        .replace(/^opentelemetry\.proto\.collector\.[^.]+\.v1\./, "")
        .replace(/\./g, "");
    if (name === "opentelemetry.proto.trace.v1.Status") publicName = "SpanStatus";
    if (name === "google.rpc.Status") publicName = "RpcStatus";
    if (name === "google.protobuf.Any") publicName = "ProtobufAny";
    if (Object.values(publicNames).includes(publicName)) throw new Error(`Duplicate generated public name ${publicName}`);
    publicNames[name] = publicName;
}
function tsType(field) {
    if (publicNames[field.type]) return enums[field.type] ? "number" : publicNames[field.type];
    if (["int64", "uint64", "sint64", "fixed64", "sfixed64", "bytes", "string"].includes(field.type)) return "string";
    if (field.type === "bool") return "boolean";
    if (field.type === "double" || field.type === "float") return "OtlpFloat";
    return "number";
}
const schema = { version: manifest.otel.version, files, messages, enums };
let output = "// Generated by scripts/generate-proto.mjs from pinned official schemas. Do not edit.\n";
output += "// OpenTelemetry schemas: Apache-2.0. Google schemas: see proto/*LICENSE.\n";
output += 'import type { OtlpObject, OtlpFloat, SchemaDescriptor } from "../types.js";\n\n';
for (const name of Object.keys(enums).sort()) {
    output += `export enum ${publicNames[name]} {\n`;
    for (const [key, value] of Object.entries(enums[name].values)) output += `    ${key} = ${value},\n`;
    output += "}\n\n";
}
for (const name of Object.keys(messages).sort()) {
    output += `/** Official ${name}; all 64-bit values use exact decimal strings. */\nexport interface ${publicNames[name]} extends OtlpObject {\n`;
    for (const f of messages[name].fields) output += `    ${f.name}?: ${tsType(f)}${f.repeated ? "[]" : ""};\n`;
    output += "}\n\n";
}
output += `export const OTLP_SCHEMA: SchemaDescriptor = ${JSON.stringify(schema, null, 4)};\n`;
const outputs = [
    ["src/protocol/generated/otlp.generated.ts", output],
    ["proto/descriptors.json", JSON.stringify(schema, null, 2) + "\n"],
];
for (const [path, content] of outputs) {
    const target = new URL(path, root);
    if (process.argv.includes("--check")) {
        if ((await readFile(target, "utf8")) !== content) throw new Error(`Generated schema is stale: ${path}`);
    } else {
        await mkdir(new URL(".", target), { recursive: true });
        await writeFile(target, content);
    }
}
console.log(
    `${process.argv.includes("--check") ? "Verified" : "Generated"} ${Object.keys(messages).length} official messages and ${Object.keys(enums).length} enums (${fileURLToPath(root)}).`
);
