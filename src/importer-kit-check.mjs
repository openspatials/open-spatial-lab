// The importer conformance kit (docs/engine/SCENE-CONTRACT-V0.md, section 10), for the X3D, glTF and Web of Worlds importers.
//   node src/importer-kit-check.mjs            run every check on every fixture, then one planted fault per check
//   node src/importer-kit-check.mjs --write    write the expected layers (src/fixtures/importer-kit/*.layer.json) first
// Pinned inputs: the two X3D worlds, the four glTF files of web/assets/worlds/ and the small hand-made files in
// src/fixtures/importer-kit/, the airport's world file (web/worlds/denver-skyport.json) and two extension test worlds
// copied into src/fixtures/importer-kit/. For a world file, the included-sources check runs the Scene Manager's includes
// (scene/includes.mjs) with a resolve that records every address and answers with Duck.glb: each include gets children,
// and nothing an extension's own member or the world-level extension member names is fetched.
// Prints one JSON summary; exits 1 when a check fails or a planted fault is missed.
import { createHash } from "node:crypto";
import { existsSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, relative, resolve as resolvePath } from "node:path";
import { fileURLToPath } from "node:url";
import { x3dImporter } from "../runtime/scene-core/public/import/x3d/to-scene.mjs";
import { gltfImporter, READ_EXTENSIONS } from "../runtime/scene-core/public/import/gltf/to-scene.mjs";
import { wowImporter } from "../runtime/scene-core/public/import/wow/to-scene.mjs";
import { resolveIncludes } from "../runtime/scene-core/public/scene/includes.mjs";
import { createScene } from "../runtime/scene-core/public/scene/scene.mjs";
import { normalizeGraph } from "../runtime/scene-core/public/scene-description.mjs";
import { parseX3dDocument } from "../runtime/scene-core/public/import/x3d/json-document.mjs";
import { SOFT_BODY_COMPATIBILITY } from "../runtime/scene-core/public/import/x3d/profile.mjs";
import { prepareWorld } from "../web/soft-body-world.mjs";

const CODE = resolvePath(dirname(fileURLToPath(import.meta.url)), "..");
const FIXTURES = join(CODE, "src", "fixtures", "importer-kit");
const IMPORT_DIR = join(CODE, "runtime", "scene-core", "public", "import");
const WRITE = process.argv.includes("--write");
const read = (path) => readFileSync(join(CODE, path));

// The fixtures: each a source, the importer and its options, and how its source paths are listed for coverage.
const x3d = (name, file, options = {}) => ({ name, format: "x3d", importer: x3dImporter, source: { uri: `/x3d-worlds/${file}`, text: read(`web/x3d-worlds/${file}`).toString("utf8") }, options, mode: "strict" });
const glb = (file) => ({ name: file.replace(/\.glb$/, ""), format: "gltf", importer: gltfImporter, source: { uri: `/assets/worlds/${file}`, bytes: new Uint8Array(read(`web/assets/worlds/${file}`)) }, mode: "report" });
const gltfText = (file, extra = {}) => ({ name: file.replace(/\.gltf$/, ""), format: "gltf", importer: gltfImporter, source: { uri: file, text: readFileSync(join(FIXTURES, file), "utf8") }, mode: "report", ...extra });
const wow = (name, path, uri) => ({ name, format: "wow", importer: wowImporter, source: { uri, text: read(path).toString("utf8") }, mode: "strict" });
const linkedResolve = (calls) => async (uri) => { calls.push(uri); if (uri !== "linked.bin") throw new Error(`unexpected linked file ${uri}`); return new Uint8Array(readFileSync(join(FIXTURES, "linked.bin"))); };
const FIXTURE_LIST = [
    x3d("anchor-portal-world", "anchor-portal-world.x3d.json"),
    x3d("soft-body", "soft-body.x3d.json", { compatibility: SOFT_BODY_COMPATIBILITY, preparePhysics: prepareWorld }),
    glb("Duck.glb"), glb("BoomBox.glb"), glb("Lantern.glb"), glb("ToyCar.glb"),
    gltfText("reserved.gltf"),
    gltfText("linked.gltf", { linked: true }),
    gltfText("webp-texture.gltf"),
    gltfText("external-parts.gltf"),
    wow("denver-skyport", "web/worlds/denver-skyport.json", "/worlds/denver-skyport.json"),
    wow("extension-world", "src/fixtures/importer-kit/extension-world.json", "extension-world.json"),
    wow("place-world", "src/fixtures/importer-kit/place-world.json", "place-world.json"),
];
// Malformed and unsupported sources: each must be rejected with the reason named.
const REJECTIONS = [
    { name: "x3d-not-x3d", importer: x3dImporter, source: { text: "{}" }, mode: "strict", expect: /X3D/ },
    { name: "x3d-unsupported-geometry", importer: x3dImporter, source: { text: JSON.stringify({ X3D: { "@version": "4.0", "@profile": "Interactive", Scene: { "-children": [{ Shape: { "-geometry": { ElevationGrid: {} } } }] } } }) }, mode: "strict", expect: /soft-body topology/ },
    { name: "x3d-script-refused", importer: x3dImporter, source: { text: '<X3D version="4.0" profile="Interactive"><Scene><Script>ecmascript: function initialize(){}</Script></Scene></X3D>' }, mode: "strict", expect: /refused: .*Script/, refused: true },
    { name: "gltf-draco-required", importer: gltfImporter, source: { text: readFileSync(join(FIXTURES, "draco-required.gltf"), "utf8") }, mode: "report", options: { decoders: false }, expect: /refused: .*compressed-mesh decoder/, refused: true },
    { name: "gltf-basisu-required", importer: gltfImporter, source: { text: readFileSync(join(FIXTURES, "basisu-required.gltf"), "utf8") }, mode: "report", options: { decoders: false }, expect: /refused: .*compressed-texture decoder/, refused: true },
    { name: "gltf-version-1", importer: gltfImporter, source: { text: readFileSync(join(FIXTURES, "version-1.gltf"), "utf8") }, mode: "report", expect: /not glTF 2/ },
    { name: "gltf-external-asset-missing", importer: gltfImporter, source: { text: JSON.stringify({ asset: { version: "2.1" }, scenes: [{ nodes: [0] }], nodes: [{ externalAsset: 0 }] }) }, mode: "report", expect: /nodes\/0: missing external asset 0/ },
    { name: "gltf-strict-stops-at-embedded-external-asset", importer: gltfImporter, source: { text: readFileSync(join(FIXTURES, "external-parts.gltf"), "utf8") }, mode: "strict", expect: /externalAssets\/1: embedded in this file.*mode "report" keeps it/ },
    { name: "gltf-not-json", importer: gltfImporter, source: { bytes: new Uint8Array([1, 2, 3]) }, mode: "report", expect: /does not parse/ },
    { name: "gltf-linked-without-resolve", importer: gltfImporter, source: { text: readFileSync(join(FIXTURES, "linked.gltf"), "utf8") }, mode: "report", expect: /needs the application's resolve; the importer never fetches/ },
    { name: "gltf-strict-stops-at-tangent", importer: gltfImporter, source: { bytes: new Uint8Array(read("web/assets/worlds/BoomBox.glb")) }, mode: "strict", expect: /attributes\/TANGENT: .*mode "report" keeps it/ },
    { name: "wow-not-json", importer: wowImporter, source: { bytes: new Uint8Array([1, 2, 3]) }, mode: "strict", expect: /does not parse/ },
    { name: "wow-no-nodes", importer: wowImporter, source: { text: "{}" }, mode: "strict", expect: /has no nodes/ },
    { name: "wow-strict-missing-child", importer: wowImporter, source: { text: JSON.stringify({ root: 0, nodes: [{ id: 0, children: [7] }] }) }, mode: "strict", expect: /names a missing node 7/ },
    { name: "gltf-strict-stops-at-extension", importer: gltfImporter, source: { bytes: new Uint8Array(read("web/assets/worlds/ToyCar.glb")) }, mode: "strict", expect: /extensions\/KHR_materials_clearcoat/ },
    { name: "gltf-required-extension-not-read", importer: gltfImporter, source: { text: readFileSync(join(FIXTURES, "webp-texture.gltf"), "utf8").replaceAll("EXT_texture_webp", "EXT_texture_avif") }, mode: "report", expect: /refused: extensionsRequired\/EXT_texture_avif: .*does not read/, refused: true },
];

/**
 * The layer as JSON text: typed number arrays become their type, length and SHA-256, so a byte change shows. A source
 * header (the author's own head lines, kept as written) is saved as the SHA-256 of its JSON, so equality stays exact.
 */
function canonical(value) {
    const digest = (v) => createHash("sha256").update(JSON.stringify(v)).digest("hex");
    return JSON.stringify(value, (key, v) => (key === "header" && v && typeof v === "object" ? { $sha256: digest(v) } : ArrayBuffer.isView(v)
        ? { $typed: v.constructor.name, length: v.length, sha256: createHash("sha256").update(new Uint8Array(v.buffer, v.byteOffset, v.byteLength)).digest("hex") } : v), 1);
}

async function runImport(fixture, extra = {}) {
    const calls = [];
    const resolve = fixture.linked ? linkedResolve(calls) : undefined;
    const result = await fixture.importer.import(fixture.source, { resolve, mode: fixture.mode, options: { name: "world", ...fixture.options }, ...extra });
    return { ...result, resolveCalls: calls };
}

// Source paths: every node of an X3D document; every item of a glTF file (bufferViews and buffers are packing, not
// content: contract section 9.3), and every declared extension.
async function sourcePaths(fixture) {
    if (fixture.format === "wow") {
        // Every top-level member, every node and every member of every node.
        const graph = JSON.parse(fixture.source.text), paths = Object.keys(graph).map((key) => ({ path: `$.${key}`, type: "member" }));
        for (const [id, node] of normalizeGraph(graph).nodes) {
            paths.push({ path: `nodes/${id}`, type: "node" });
            for (const member of Object.keys(node)) paths.push({ path: `nodes/${id}/${member}`, type: "node member", node: `nodes/${id}`, member });
        }
        return paths;
    }
    if (fixture.format === "x3d") {
        const document = await parseX3dDocument(fixture.source.text, { compatibility: fixture.options.compatibility });
        return document.nodes.map((node) => ({ path: node.path, type: node.type }));
    }
    const json = JSON.parse(fixture.source.text ?? (() => {
        const bytes = fixture.source.bytes, view = new DataView(bytes.buffer, bytes.byteOffset);
        return new TextDecoder().decode(bytes.subarray(20, 20 + view.getUint32(12, true)));
    })());
    const paths = [];
    for (const kind of ["scenes", "nodes", "materials", "textures", "samplers", "images", "cameras", "skins", "animations", "accessors", "files", "externalAssets"]) (json[kind] ?? []).forEach((_, i) => paths.push({ path: `${kind}/${i}`, type: kind }));
    (json.meshes ?? []).forEach((mesh, i) => mesh.primitives.forEach((_, j) => paths.push({ path: `meshes/${i}/primitives/${j}`, type: "primitive" })));
    (json.extensions?.KHR_lights_punctual?.lights ?? []).forEach((_, i) => paths.push({ path: `extensions/KHR_lights_punctual/lights/${i}`, type: "light" }));
    for (const extension of json.extensionsUsed ?? []) paths.push({ path: extension, type: "extension" });
    return paths;
}

function strings(value, out = new Set()) {
    if (typeof value === "string") out.add(value);
    else if (value && typeof value === "object" && !ArrayBuffer.isView(value)) for (const v of Object.values(value)) strings(v, out);
    return out;
}

/** Paths of the source that appear nowhere: not as an entity, part of one, an extras entry, a layer field or a report line. */
function uncovered(fixture, paths, layer, report) {
    const seen = strings({ layer: { ...layer, report: undefined }, report }), all = [...seen];
    const reportPaths = [...report.kept, ...report.skipped, ...report.refused, ...report.diagnostics].map((r) => r.path);
    if (fixture.format === "wow") {
        // A node is an entity or a report line; a node's member is read by its entity, kept in its extras.wow or
        // named by a report line; a top-level member is read into the layer (the header, the nodes, the GeoPose) or kept.
        const entities = new Map(layer.entities.map((e) => [e.source.path, e]));
        const reported = (path) => reportPaths.some((p) => p === path || p.startsWith(`${path}/`));
        return paths.filter(({ path, type, node, member }) => {
            if (reported(path)) return false;
            if (type === "node") return !entities.has(path);
            if (type === "node member") { const e = entities.get(node); return !(e && (e.source.read.includes(member) || Object.hasOwn(e.extras?.wow ?? {}, member))); }
            const key = path.slice(2);
            return !(key === "nodes" || Object.hasOwn(layer.source.header, key) || Object.hasOwn(layer.extras?.wow ?? {}, key) || (key === "world" && layer.geoPose));
        });
    }
    if (fixture.format === "x3d") {
        const entityPaths = layer.entities.map((e) => e.source.path);
        const layerLevel = { Background: layer.environment?.background, NavigationInfo: layer.navigation, WorldInfo: layer.info, EnvironmentLight: layer.environment?.color };
        return paths.filter(({ path, type }) => !(entityPaths.includes(path) || reportPaths.includes(path)
            || entityPaths.some((p) => path.startsWith(`${p}.`)) || (type in layerLevel && layerLevel[type] != null)));
    }
    // A declared extension is read (the importer's own list), or a report line names it.
    return paths.filter(({ path, type }) => (type === "extension"
        ? !(READ_EXTENSIONS.includes(path) || reportPaths.some((p) => p.endsWith(`/extensions/${path}`) || p === `extensionsUsed/${path}`))
        : !(seen.has(path) || all.some((s) => s.startsWith(`${path}/`)))));
}

// The no-renderer rule: the static imports of every importer file, followed through the engine folder.
function importsOf(text) {
    return [...text.matchAll(/\b(?:import|export)\s+(?:[^"';]*?\s+from\s*)?["']([^"']+)["']|\bimport\s*\(\s*["']([^"']+)["']\s*\)/g)].map((m) => m[1] ?? m[2]);
}
function collectMjs(root) {
    const out = [];
    for (const entry of readdirSync(root)) {
        const full = join(root, entry);
        if (statSync(full).isDirectory()) out.push(...collectMjs(full));
        else if (entry.endsWith(".mjs")) out.push(full);
    }
    return out;
}
function rendererImports(extraFiles = {}) {
    const files = collectMjs(IMPORT_DIR);
    const queue = [...files, ...Object.keys(extraFiles)], seen = new Set(), crossings = [];
    while (queue.length) {
        const file = queue.shift();
        if (seen.has(file)) continue;
        seen.add(file);
        const text = extraFiles[file] ?? (existsSync(file) ? readFileSync(file, "utf8") : "");
        for (const specifier of importsOf(text)) {
            const target = specifier.startsWith(".") ? resolvePath(dirname(file), specifier) : specifier;
            const rel = target.startsWith("/") ? relative(join(CODE, "runtime", "scene-core", "public"), target) : target;
            if (/^three(\/|$)/.test(specifier) || /(^|\/)(render|render-adapter|vendor\/three)\//.test(rel) || /x3d\/(own-x3d-render-adapter|scene-renderer)\.mjs$/.test(rel)) crossings.push(`${relative(CODE, file)} -> ${specifier}`);
            else if (target.startsWith("/") && target.startsWith(join(CODE, "runtime"))) queue.push(target);
        }
    }
    return crossings;
}

/** Strings inside every `webofworlds_extension` member of a world file, the world-level one included. */
function extensionStrings(graph) {
    const out = strings(graph.webofworlds_extension ?? {});
    for (const node of normalizeGraph(graph).nodes.values()) strings(node.webofworlds_extension ?? {}, out);
    return out;
}

const expectedPath = (fixture) => join(FIXTURES, `${fixture.name}.layer.json`);

// The checks. Each takes a fixture (or none) and the importer to use, and throws on failure.
const CHECKS = {
    "equals-saved": async (fixture, mutate = (r) => r) => {
        const result = mutate(await runImport(fixture));
        const text = canonical({ layer: result.layer, report: result.report });
        if (WRITE && !mutate.planted) writeFileSync(expectedPath(fixture), `${text}\n`);
        const saved = readFileSync(expectedPath(fixture), "utf8").trimEnd();
        if (text !== saved) throw new Error(`${fixture.name}: the layer differs from ${relative(CODE, expectedPath(fixture))}`);
    },
    "same-bytes": async (fixture) => {
        const a = await runImport(fixture), b = await runImport(fixture);
        if (canonical(a) !== canonical(b)) throw new Error(`${fixture.name}: two runs gave different layers`);
    },
    "coverage": async (fixture, mutate = (r) => r) => {
        const { layer, report } = mutate(await runImport(fixture));
        const missing = uncovered(fixture, await sourcePaths(fixture), layer, report);
        if (missing.length) throw new Error(`${fixture.name}: ${missing.length} source paths appear nowhere: ${missing.slice(0, 5).map((m) => m.path).join(", ")}`);
    },
    "no-fetch": async (fixture) => {
        const real = globalThis.fetch, calls = [];
        globalThis.fetch = (...args) => { calls.push(String(args[0])); return Promise.reject(new Error("the kit refuses fetch")); };
        try { const { resolveCalls } = await runImport(fixture); if (fixture.linked && resolveCalls.join() !== "linked.bin") throw new Error(`${fixture.name}: linked file not taken through resolve (${resolveCalls})`); }
        catch (error) { if (!calls.length) throw error; }
        finally { globalThis.fetch = real; }
        if (calls.length) throw new Error(`${fixture.name}: the importer called fetch(${calls[0]})`);
    },
    "cancel": async (fixture) => {
        for (const when of ["before", "during"]) {
            const controller = new AbortController();
            if (when === "before") controller.abort();
            const pending = runImport(fixture, { signal: controller.signal });
            if (when === "during") controller.abort();
            const outcome = await pending.then((value) => ({ value }), (error) => ({ error }));
            if (!outcome.error || outcome.error.name !== "AbortError") throw new Error(`${fixture.name}: cancelled ${when} the import, it ${outcome.error ? `failed with ${outcome.error.message}` : "returned a layer"}`);
        }
    },
};
// Included sources, for a world file: every include resolved through a recording resolve that answers with Duck.glb.
CHECKS.includes = Object.assign(async (fixture, mutate = (r) => r) => {
    const { layer } = mutate(await runImport(fixture));
    const calls = [], duck = new Uint8Array(read("web/assets/worlds/Duck.glb"));
    const resolve = async (uri) => { calls.push(uri); return { bytes: duck, mediaType: "model/gltf-binary" }; };
    const resolved = await resolveIncludes(layer, { resolve, importers: { "model/gltf-binary": gltfImporter }, mode: "report" });
    const graph = JSON.parse(fixture.source.text), named = new Set();
    for (const node of normalizeGraph(graph).nodes.values()) if (typeof node.spatialAssetURI === "string") named.add(node.spatialAssetURI);
    const onlyExtensions = [...extensionStrings(graph)].filter((s) => !named.has(s));
    const leaked = calls.filter((uri) => onlyExtensions.some((s) => uri === s || uri.endsWith(`/${s}`)));
    if (leaked.length) throw new Error(`${fixture.name}: fetched what only an extension member names: ${leaked.slice(0, 3).join(", ")}`);
    const hosts = layer.entities.filter((e) => e.components.include);
    if (new Set(calls).size !== new Set(hosts.map((e) => e.components.include.uri)).size) throw new Error(`${fixture.name}: ${calls.length} fetches for ${hosts.length} includes`);
    for (const host of hosts) {
        const children = resolved.layer.entities.filter((e) => e.parent === host.id);
        if (!children.length || !children.every((e) => e.id.startsWith(`${host.id}/`))) throw new Error(`${fixture.name}: ${host.id} has no included children under its id`);
    }
    createScene().addLayer(resolved.layer, { name: "world" });
}, { only: "wow" });
const GLOBAL_CHECKS = {
    "no-renderer-imports": async (extraFiles) => {
        const crossings = rendererImports(extraFiles);
        if (crossings.length) throw new Error(`importer files import Three.js or renderer files: ${crossings.join("; ")}`);
    },
    // A file that requires EXT_texture_webp: every texture's image is the WebP one, even where a PNG fallback is named.
    "webp-textures": async (mutate = (r) => r) => {
        const { layer, report } = mutate(await runImport(FIXTURE_LIST.find((f) => f.name === "webp-texture")));
        const textures = Object.entries(layer.assets.textures), webp = (b) => b && new TextDecoder().decode(b.subarray(0, 4)) === "RIFF" && new TextDecoder().decode(b.subarray(8, 12)) === "WEBP";
        if (textures.length !== 2) throw new Error(`webp-texture: ${textures.length} textures, expected 2`);
        for (const [key, texture] of textures) {
            const image = layer.assets.images[texture.image];
            if (!image || image.mimeType !== "image/webp" || !webp(image.bytes)) throw new Error(`webp-texture: ${key} draws ${texture.image} (${image?.mimeType}), not the WebP image`);
        }
        if (report.kept.some((k) => k.path.includes("EXT_texture_webp"))) throw new Error("webp-texture: EXT_texture_webp is reported as not read");
    },
    // glTF 2.1 external assets: the linked one is fetched once and placed under both of its nodes; every external asset
    // that brings no content is named in the report, also when nothing resolves the includes.
    "external-assets": async (mutate = (r) => r) => {
        const { layer, report } = mutate(await runImport(FIXTURE_LIST.find((f) => f.name === "external-parts")));
        const calls = [], glb = new Uint8Array(read("web/assets/worlds/Duck.glb"));
        const resolve = async (uri) => { calls.push(uri); return { bytes: glb, mediaType: "model/gltf-binary" }; };
        const { layer: made } = await resolveIncludes(layer, { resolve, importers: { "model/gltf-binary": gltfImporter }, mode: "report" });
        for (const id of ["nodes/1", "nodes/2"]) {
            const children = made.entities.filter((e) => e.parent === id);
            if (!children.length) throw new Error(`external-parts: ${id} places an external asset and has no children`);
            if (!report.diagnostics.some((d) => d.path === id && d.reason.includes("parts/chair.glb"))) throw new Error(`external-parts: the report does not name the file ${id} waits for`);
        }
        if (calls.join() !== "parts/chair.glb") throw new Error(`external-parts: fetched ${calls.join() || "nothing"}, expected parts/chair.glb once`);
        if (!report.kept.some((k) => k.path === "externalAssets/1")) throw new Error("external-parts: the embedded external asset is not reported");
        createScene().addLayer(made, { name: "world" });
    },
    // A claimed include (the application fills it itself; Scene contract section 14, ruling of the airport crowd): the
    // admit rule answers { claimed: true }; nothing is read for it, its entities stay empty and the report lists them.
    "claimed-includes": async (step = resolveIncludes) => {
        const { layer } = await runImport(FIXTURE_LIST.find((f) => f.name === "denver-skyport"));
        const hosts = layer.entities.filter((e) => e.components.include), claimed = hosts[0].components.include.uri;
        const mine = hosts.filter((e) => e.components.include.uri === claimed), duck = new Uint8Array(read("web/assets/worlds/Duck.glb")), read_ = [];
        const resolve = async (uri) => (uri === claimed ? { claimed: true } : { bytes: duck, mediaType: "model/gltf-binary" });
        const importer = { ...gltfImporter, import: (source, options) => { read_.push(source.uri); return gltfImporter.import(source, options); } };
        const { layer: made, report } = await step(layer, { resolve, importers: { "model/gltf-binary": importer }, mode: "report" });
        if (read_.includes(claimed)) throw new Error(`denver-skyport: the claimed ${claimed} was read`);
        if ((report.claimed ?? []).length !== mine.length) throw new Error(`denver-skyport: ${(report.claimed ?? []).length} claimed lines for ${mine.length} claimed includes`);
        if (report.skipped.some((l) => l.reason.startsWith(claimed)) || report.refused.some((l) => l.reason.startsWith(claimed))) throw new Error("denver-skyport: a claimed include is listed as not fetched or refused");
        if (mine.some((host) => made.entities.some((e) => e.parent === host.id))) throw new Error("denver-skyport: a claimed include has children");
        if (hosts.length === mine.length || made.entities.filter((e) => e.extras?.included).length !== hosts.length - mine.length) throw new Error("denver-skyport: the other includes were not resolved");
    },
    "rejections": async (list = REJECTIONS) => {
        for (const item of list) {
            const outcome = await item.importer.import(item.source, { mode: item.mode, options: { name: "world", ...item.options } }).then((value) => ({ value }), (error) => ({ error }));
            if (!outcome.error) throw new Error(`${item.name}: imported, expected a rejection matching ${item.expect}`);
            if (!item.expect.test(outcome.error.message)) throw new Error(`${item.name}: rejected with "${outcome.error.message}", expected ${item.expect}`);
            if (item.refused && !outcome.error.report?.refused?.length) throw new Error(`${item.name}: the refusal carries no report`);
        }
    },
};

const results = [];
let failed = 0;
for (const fixture of FIXTURE_LIST) {
    for (const [name, check] of Object.entries(CHECKS)) {
        if (check.only && check.only !== fixture.format) continue;
        try { await check(fixture); results.push({ check: name, fixture: fixture.name, ok: true }); }
        catch (error) { failed++; results.push({ check: name, fixture: fixture.name, ok: false, error: error.message }); }
    }
}
for (const [name, check] of Object.entries(GLOBAL_CHECKS)) {
    try { await check(); results.push({ check: name, ok: true }); }
    catch (error) { failed++; results.push({ check: name, ok: false, error: error.message }); }
}

// One planted fault per check. Each must make its check fail.
const planted = (mutate) => Object.assign(mutate, { planted: true });
const anchor = FIXTURE_LIST[0], duck = FIXTURE_LIST[2], extensionWorld = FIXTURE_LIST.find((f) => f.name === "extension-world");
const wrap = (fixture, importFn) => ({ ...fixture, importer: { ...fixture.importer, import: importFn } });
let counter = 0;
const FAULTS = [
    { check: "equals-saved", name: "a changed entity name", run: () => CHECKS["equals-saved"](duck, planted((r) => ({ ...r, layer: { ...r.layer, entities: r.layer.entities.map((e, i) => (i ? e : { ...e, name: "planted" })) } }))) },
    { check: "same-bytes", name: "an importer that stamps a run counter", run: () => CHECKS["same-bytes"](wrap(duck, async (s, o) => { const r = await gltfImporter.import(s, o); return { ...r, layer: { ...r.layer, extras: { run: ++counter } } }; })) },
    { check: "coverage", name: "the first root entity dropped", run: () => CHECKS.coverage(anchor, (r) => ({ ...r, layer: { ...r.layer, entities: r.layer.entities.filter((e) => e !== r.layer.entities.find((x) => x.parent === null)) } })) },
    { check: "coverage", name: "a world node's extension member neither kept nor reported", run: () => CHECKS.coverage(extensionWorld, (r) => ({ layer: { ...r.layer, entities: r.layer.entities.map((e) => (e.id === "node:2" ? { ...e, extras: {} } : e)) },
        report: { ...r.report, kept: r.report.kept.filter((k) => !k.path.startsWith("nodes/2/")) } })) },
    { check: "includes", name: "an importer that includes each extension's module", run: () => CHECKS.includes(extensionWorld, (r) => ({ ...r, layer: { ...r.layer, entities: r.layer.entities.map((e) => {
        const declared = e.extras.wow?.webofworlds_extension?.universal_extensions?.[0]?.module?.url;
        return declared ? { ...e, components: { ...e.components, include: { uri: declared, mediaType: null } } } : e;
    }) } })) },
    { check: "no-fetch", name: "an importer that fetches", run: () => CHECKS["no-fetch"](wrap(duck, async (s, o) => { await fetch("https://example.invalid/Duck.glb"); return gltfImporter.import(s, o); })) },
    { check: "cancel", name: "an importer that ignores its signal", run: () => CHECKS.cancel(wrap(duck, (s, o) => gltfImporter.import(s, { ...o, signal: undefined }))) },
    { check: "no-renderer-imports", name: "an importer file that imports three", run: () => GLOBAL_CHECKS["no-renderer-imports"]({ [join(IMPORT_DIR, "gltf", "planted.mjs")]: 'import * as THREE from "three";\n' }) },
    { check: "webp-textures", name: "an importer that takes a texture's PNG fallback over its WebP image", run: () => GLOBAL_CHECKS["webp-textures"]((r) => ({ ...r, layer: { ...r.layer, assets: { ...r.layer.assets,
        textures: Object.fromEntries(Object.entries(r.layer.assets.textures).map(([k, t]) => [k, t.extras.gltf?.fallbackImage ? { ...t, image: t.extras.gltf.fallbackImage } : t])) } } })) },
    { check: "external-assets", name: "an importer that returns an external asset's node empty", run: () => GLOBAL_CHECKS["external-assets"]((r) => ({ ...r, layer: { ...r.layer,
        entities: r.layer.entities.map((e) => { const { include, ...components } = e.components; return { ...e, components }; }) } })) },
    { check: "claimed-includes", name: "an included-source step that fetches a claimed include", run: () => GLOBAL_CHECKS["claimed-includes"]((layer, options) => resolveIncludes(layer, { ...options,
        resolve: async (uri, o) => { const answer = await options.resolve(uri, o); return answer?.claimed ? { bytes: new Uint8Array(read("web/assets/worlds/Duck.glb")), mediaType: "model/gltf-binary" } : answer; } })) },
    { check: "rejections", name: "an importer that swallows a refusal", run: () => GLOBAL_CHECKS.rejections([{ ...REJECTIONS[3], importer: { import: async (s, o) => gltfImporter.import(s, o).catch(() => ({ layer: null, report: null })) } }]) },
];
const faults = [];
for (const fault of FAULTS) {
    const outcome = await fault.run().then(() => null, (error) => error.message);
    faults.push({ check: fault.check, fault: fault.name, caught: outcome !== null, by: outcome });
}
const missed = faults.filter((f) => !f.caught).length;
const toyCar = (await runImport(FIXTURE_LIST[5])).report;
const summary = {
    kit: "importer-kit/0", importers: ["x3d-json", "gltf", "wow-graph"], fixtures: FIXTURE_LIST.map((f) => f.name), rejections: REJECTIONS.map((r) => r.name),
    checks: results.length, passed: results.length - failed, failed, faultsPlanted: faults.length, faultsCaught: faults.length - missed, faultsMissed: missed,
    toyCarUnreadExtensions: toyCar.kept.filter((k) => k.type === "extension").map((k) => k.path),
    results: results.filter((r) => !r.ok), faults,
};
console.log(JSON.stringify(summary, null, 2));
console.log(`importer kit: ${summary.passed}/${summary.checks} checks pass on ${FIXTURE_LIST.length} fixtures and ${REJECTIONS.length} rejections; ${summary.faultsCaught} of ${faults.length} planted faults caught`);
process.exitCode = failed || missed ? 1 : 0;
