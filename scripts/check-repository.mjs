import assert from "node:assert/strict";
import { readFile, readdir, stat, access } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../", import.meta.url));
const required = [
    "AGENTS.md",
    "README.md",
    "LICENSE",
    "CHANGELOG.md",
    "THIRD_PARTY_NOTICES.md",
    "docs/SPECIFICATION.md",
    "docs/research/EXISTING_CAPABILITIES.md",
    "docs/research/DEPENDENCY_MATRIX.md",
    "docs/research/ARCHITECTURAL_GAPS.md",
    "docs/research/BROKER_CORE_AUDIT.md",
    "docs/research/RECEIVER_OPTIONS.md",
    "docs/architecture/ARCHITECTURE.md",
    "docs/architecture/IMPLEMENTATION_PLAN.md",
    "docs/integrations/LIVE_VALIDATION.md",
    "docs/assets/logo.png",
    "docs/assets/mcp-broker-family.png",
    "docs/assets/status-badge.svg",
    "docs/assets/mcp-broker-badge.svg",
];
for (const relative of required) {
    await access(path.join(root, relative));
}
const manifest = JSON.parse(await readFile(path.join(root, "package.json"), "utf8"));
assert.equal(manifest.name, "@cyanmycelium/mcp-open-telemetry");
assert.equal(manifest.type, "module");
assert.equal(manifest.private, true);
assert.equal(manifest.dependencies["@cyanmycelium/protobuf"], "file:../cyan-protobuf/packages/protobuf");
for (const [name, version] of Object.entries({ ...manifest.dependencies, ...manifest.devDependencies })) {
    assert.equal(typeof version, "string", name);
    if (name !== "@cyanmycelium/protobuf") {
        assert(!/^(file:|link:|workspace:|git|https?:)/.test(version), name + " must resolve from npm");
    }
}
const logo = await readFile(path.join(root, "docs/assets/logo.png"));
assert.equal(logo.subarray(0, 8).toString("hex"), "89504e470d0a1a0a");
assert.equal(logo.toString("ascii", 12, 16), "IHDR");
assert.equal(logo.readUInt32BE(16), logo.readUInt32BE(20), "Logo must be square");
assert([4, 6].includes(logo[25]), "Logo must have an alpha channel");

const ignored = new Set([".git", "node_modules", "dist", "coverage"]);
let checked = 0;
async function walk(directory) {
    for (const entry of await readdir(directory, { withFileTypes: true })) {
        if (ignored.has(entry.name)) continue;
        const full = path.join(directory, entry.name);
        if (entry.isDirectory()) {
            await walk(full);
        } else if (entry.isFile() && /\.(md|json|mjs|ts|svg)$/.test(entry.name)) {
            const source = await readFile(full, "utf8");
            assert(!source.includes("\u2014"), path.relative(root, full) + " contains a forbidden dash");
            if (entry.name.endsWith(".md")) {
                const targets = [
                    ...Array.from(source.matchAll(/!?\[[^\]]*\]\(([^\s)]+)(?:\s+"[^"]*")?\)/g), (match) => match[1]),
                    ...Array.from(source.matchAll(/<img\b[^>]*\bsrc="([^"]+)"/g), (match) => match[1]),
                ];
                for (const target of targets) {
                    if (/^(?:[a-z][a-z0-9+.-]*:|#|\/)/i.test(target)) continue;
                    const relative = decodeURIComponent(target.split("#")[0].split("?")[0]);
                    if (!relative) continue;
                    const resolved = path.resolve(path.dirname(full), relative);
                    const inside = path.relative(root, resolved);
                    assert(!inside.startsWith("..") && !path.isAbsolute(inside), "Link escapes repository: " + target);
                    assert((await stat(resolved)).isFile() || (await stat(resolved)).isDirectory(), target);
                }
            }
            checked++;
        }
    }
}
await walk(root);
console.log("Repository checks passed: " + checked + " text files, local links, package identity and transparent PNG.");
console.log("Repository metadata checks only. Run npm test for protocol, security and integration verification.");
