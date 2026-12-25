// The engine boundary check (docs/engine/STRATEGY.md, rule 4): fails when one engine part reaches into another.
//   node src/engine-boundary-check.mjs                 check the engine folder, then one planted fault per rule
//   node src/engine-boundary-check.mjs --root <dir>    check another copy of runtime/scene-core/public (a planted break)
// Rules 1 to 4 are milestone M1's boundary greps made into one check; rules 5 to 7 are milestone M2's; rule 8 is the
// milestone "skins in the Scene" (rule 6 lost its forwards exception there). Rule 8 also reads the document route's
// application files under web/ (from this code folder, also with --root). Rule 9 is the milestone "the first dressed
// avatar": a processor's output reaches the engine only as a file (docs/engine/PROCESSOR-CONTRACT-V0.md), so no engine
// file imports the garment processor (fitting/garments/ in the avatars build), by path or by name. Rules 10 and 11 are the
// milestone "avatar parts get engine folders", step 1 (one copy of the rig code): nothing under process/ imports a renderer
// file, the Scene Manager, an importer or a file outside the engine (web/, the avatars build); and the rig code
// (process/rig/roles.mjs, process/rig/rig.mjs) exists once in this code folder: any other .mjs or .js file that exports at
// least half of a rig file's names, and is not a one-line forward to it, is a second copy. Rule 11 also reads every code
// file outside the engine folder (from this code folder, also with --root). Step 2 (clip mapping) adds
// process/clips/map-clips.mjs to rule 11's one-copy files and rule 12: process/clips/ imports only process/rig/ and
// three.js (three.js is a named exception until the Scene's animation tracks are designed), and process/rig/ imports
// nothing of process/clips/. Step 3 (item placement and equipment) adds rules 13 to 16: nothing under process/items/
// imports a loader; item placement exists once (no file but process/items/holds.mjs and process/items/placement.mjs defines
// fitHold, fitWorn, fitFace, fitBack, heldPlacement or itemRecord; the frozen vendor copy is allowed by name only);
// process/items/ does not import the solvers; and process/rig/ never imports process/items/. Step 4 (body measuring) puts body
// measuring in its own folder, process/body/, which reads clip mapping and the grip and back frames (rule 26: process/body/
// imports only three.js and process/rig/, clips/, items/, mesh/, and none of those four imports it), and adds rules 17 to 21: body measuring and the item measures import
// only their named engine files and three.js; nothing under process/ imports a node: module, a loader or the Node tools
// (runtime/scene-core/tools/, beside the engine folder); nothing in the engine or under web/ imports the Node tools; a
// tool imports only node:, three.js, its own folder and process/; and measureBody and gripError each exist once. Prints
// one JSON summary; exits 1 when a rule is broken or a planted fault is missed.
// Step 6 (the avatar assembled from its record) adds rules 27 to 30: assembly/ imports no three.js, no renderer file, not the
// Scene Manager, no importer but the glTF one and nothing outside the engine, and of the engine only process/rig/, clips/,
// items/, import/gltf/ and core/; nothing else in the engine imports assembly/; assembly/ keeps no value at module level
// that a call changes; and assembleAvatar exists once.
// The image write and the surface pick (contract sections 14 and 15) add rules 33 and 34: the Scene offers only the
// contract's calls, so no call hands a second writer the viewer's pose (section 15.3); and a pick reaches an owner only
// through Interaction (section 15.4): no engine file outside interaction/ and the renderer files calls a renderer's pick.
// Modular avatar representations in the Scene and the composable solver pipeline (SCENE-CONTRACT-V0 section 18,
// MOVER-CONTRACTS-V1 sections 4 to 6) add writeSkinBind, writeTriangleMask and writeSplatMask to rule 33 and add rules
// 38 to 40: animation/solvers/ imports only core/, process/rig/, process/items/holds.mjs, the zero-import IK math and
// its own folder, names no THREE or Three.js object handle and calls no clock, random, network or DOM global; the solver
// pipeline and its stage factories exist once; and render/three/avatar-representations.mjs stays inside render/three/ and
// imports only three, core/, process/rig/roles.mjs and render/three/.
// Milestone M3 Layers (LAYERS-CONTRACT-V0 section 9.2) adds rules 41 to 44: web/application-layer-panel.mjs stays pure DOM;
// post-load include grafting uses CANONICAL_ASSET_ADD_ORDER without silent addAsset catches; scoped writers never mutate
// foreign world or overlay layers; and createScene's frozen surface matches SCENE_CALLS in both directions.
// Swappable modular avatar body providers and the common outer-mesh surface (MODULAR-AVATAR-AND-CLOTHING-CONTRACTS-V0
// sections 3 and 4) add rules 45 to 47: process/bodies/ imports only core/, process/rig/roles.mjs and its own folder,
// names no THREE or Three.js handle, calls no clock, random, network or DOM global and keeps no mutable module-level
// state; no body provider imports another provider or index.mjs and outer-mesh.mjs imports no provider; and each body
// provider factory and outer-mesh inspector exists once.
// M6 Second Renderer (FILAMENT-RENDERER-SPEC-V0.md sections 1.1 and 6.2) adds rules 48 and 49: render/filament/ imports
// only core/, scene/, render-adapter/render-adapter.mjs and render/filament/, names no THREE or Three.js handle and
// fetches nothing; zero filament imports or Filament adapter symbols live outside render/filament/ and registry.mjs.
// M4 Outside Worlds and Compressed glTF Admission (OUTSIDE-WORLDS-AND-COMPRESSED-GLTF-V0.md) adds rules 50 to 53: no
// engine file outside assets/ calls fetch/XHR/WebSocket; no web/ or renderer file calls internal glTF/X3D parser
// primitives; compressed glTF decoders live only under import/gltf/decoders/ with zero remote URLs, libktx or Three
// loaders; and assets/ imports only assets/, core/ and scene/check.mjs.
// Input intent routing and portable avatar expressions (INPUT-AND-EXPRESSION-CONTRACTS-V0) add rules 54 to 56:
// scene/ and process/bodies/ never import interaction/ or input/ and never reference DOM/WebXR/input-device globals;
// interaction/intent-router.mjs imports only core/ and scene/, names no THREE or Three.js handle, calls no DOM, WebXR,
// clock, random or network global and keeps no mutable module-level state; and the intent router and expression solver
// factories and validators exist once.
// Wave-4 milestones add rules 57 to 65: M5 scene-logic/1 and scene-audio/1 purity and layer-writer enforcement (57-58);
// Geospatial & World Model Layers offline uri-resolver/1, float64 earth-crs/1 and read-only world-model-layer/1 (59-61);
// Multi-Visitor Live Presence ENGINE/net/ purity, BroadcastChannel local-preview quarantine, visitors-only writes and
// zero presence/pose export to extensions (62-65).
// Two earlier milestones get their rules here: the glasses fit (rule 70: faceFit scales the arms by the item
// file's face.arm.inner_half_m and solves them against the face's own mesh only, with no every-mesh first pass) and WebP
// textures (rule 71: no importer decodes an image, and each scene view decodes an image from its own mimeType, so a WebP
// image the glTF importer kept as bytes reaches the decoder as image/webp).
// Rule 72 reads the engine files the application loads beside #scene-manager or #scene-description. Those paths are plain
// strings handed to new URL(path, import.meta.resolve("#scene-manager")), so the import rules above do not see them. Each
// application file may load only the engine files listed for it in BESIDE_ALLOWED, and a listed file it no longer loads
// must leave the list.
// Rule 73: the Scene Manager's host gives each content layer its sensors and its physics sink, in the same step that adds,
// rolls back or removes the layer (SCENE-CONTRACT-V0 section 17). So scene/manager.mjs, and no other file of scene/, imports
// interaction/sensors.mjs and physics/bullet/soft-body.mjs, and nothing else of those two systems.
// Rule 74: scene/ imports nothing of process/. The humanoid role set both need is core/humanoid-roles.mjs.
// Rule 75: the portal preview opens its Scenes through the Scene Manager (openPreviewScene). web/neutral-portal-preview.mjs
// makes no Scene, adds no layer and calls no importer itself; rule 72 keeps it from loading them.
// Rule 76: the Web of Worlds importer reads its format inside its own folder: import/wow/ imports only import/wow/, core/ and
// the Scene's checks (scene/check.mjs, as the other importers and assets/ do).
// Rule 77: the Three.js renderer's adapter lives in render/three/; x3d/own-x3d-render-adapter.mjs is only a forward to it, kept
// for the registry and the environment check.
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const CODE = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const rootAt = process.argv.indexOf("--root");
const ENGINE = rootAt > 0 ? resolve(process.argv[rootAt + 1]) : join(CODE, "runtime", "scene-core", "public");

/** The files of a folder of the engine, recursively; `files` overrides contents (planted faults). */
const filesIn = (dir) => {
    const at = join(ENGINE, dir);
    if (!existsSync(at)) return [];
    return readdirSync(at).flatMap((name) => {
        const path = join(at, name);
        return statSync(path).isDirectory() ? filesIn(join(dir, name)) : name.endsWith(".mjs") || name.endsWith(".js") ? [join(dir, name)] : [];
    });
};
// This code folder's .mjs and .js files outside the engine folder, named relative to it (rule 11).
const CODE_SKIP = new Set(["node_modules", ".git", ".dev", ".runtime", "diagnostics", "evidence", "coverage"]);
const codeFilesIn = (dir) => readdirSync(join(CODE, dir)).flatMap((name) => {
    const rel = dir ? `${dir}/${name}` : name, path = join(CODE, rel);
    if (CODE_SKIP.has(name) || rel === "runtime/scene-core") return [];
    return statSync(path).isDirectory() ? codeFilesIn(rel) : /\.m?js$/.test(name) ? [rel] : [];
});
let codeFileSet = null;
const codeFiles = () => [...(codeFileSet ??= new Set(codeFilesIn("")))];
/** Engine files are read under the engine folder; files named "web/...", "runtime/extension-host/..." and the code files of rule 11 under this code folder. */
const disk = new Map();
const reader = (overrides) => (file) => overrides[file] ?? disk.get(file) ?? disk.set(file, readFileSync(file.startsWith("web/") || file.startsWith("runtime/extension-host/") || codeFileSet?.has(file) ? join(CODE, file) : join(ENGINE, file), "utf8")).get(file);
const stripComments = (source) => {
    let out = "";
    let i = 0;
    const len = source.length;
    while (i < len) {
        const ch = source[i], next = source[i + 1];
        if (ch === "/" && next === "/") {
            while (i < len && source[i] !== "\n") { out += " "; i += 1; }
            continue;
        }
        if (ch === "/" && next === "*") {
            out += "  ";
            i += 2;
            while (i < len && !(source[i] === "*" && source[i + 1] === "/")) {
                out += source[i] === "\n" ? "\n" : " ";
                i += 1;
            }
            if (i < len) { out += "  "; i += 2; }
            continue;
        }
        if (ch === '"' || ch === "'" || ch === "`") {
            const q = ch;
            out += q;
            i += 1;
            while (i < len && source[i] !== q) {
                if (source[i] === "\\") {
                    out += source[i];
                    i += 1;
                    if (i < len) { out += source[i]; i += 1; }
                    continue;
                }
                out += source[i];
                i += 1;
            }
            if (i < len) { out += source[i]; i += 1; }
            continue;
        }
        out += ch;
        i += 1;
    }
    return out;
};
const lines = (text) => text.split("\n").map((line, i) => ({ n: i + 1, line }));
const codeLines = (text) => lines(stripComments(text));
const importsOf = (text) => [...text.matchAll(/\b(?:import|export)\s+(?:[^"';]*?\s+from\s*)?["']([^"']+)["']|\bimport\s*\(\s*["']([^"']+)["']\s*\)/g)].map((m) => m[1] ?? m[2]);
/** An import of `file`, as a path inside the engine folder (or the bare specifier). */
const target = (file, specifier) => (specifier.startsWith(".") ? relative(ENGINE, resolve(ENGINE, dirname(file), specifier)).split("\\").join("/") : specifier);

const IMPORTERS = ["import/x3d", "import/gltf"];
// The Web of Worlds importer: rule 5 only, since its declaration checks keep a message that names the fabric backends.
const WOW_IMPORTER = "import/wow";
const INCLUDES = "scene/includes.mjs";
const RENDERER = { dirs: ["render", "render-adapter"], files: ["x3d/own-x3d-render-adapter.mjs"] };
const rendererFiles = () => [...RENDERER.dirs.flatMap(filesIn), ...RENDERER.files.filter((f) => existsSync(join(ENGINE, f)))];
const DOCUMENT_METHODS = /loadDocument|cancelDocument|stepDocument|activateAnchor|pickRay|documentState|isX3dDocument|parseX3dDocument/;
const FORMAT_NAME = /x3d|gltf|\bglb\b|\busdz?\b|collada|\bfbx\b/i;
const MANAGER = "scene/manager.mjs";
// The Web of Worlds viewer route's presentation: it draws a world only from the Scene (rule 35).
const WOW_VIEWER = "web/three-wow-presentation.mjs";
// The airport crowd: application code that builds no Three.js object (rule 37); its engine parts are handed in.
const CROWD = "web/airport-crowd-controller.mjs";
// The document route's application files: the route's own module whole, and the controller's marked pose writer.
const ROUTE_FILE = "web/own-x3d-document.mjs";
const CONTROLLER = "web/scene-runtime-controller.mjs";
const ROUTE_BLOCK = ["// document-route:begin", "// document-route:end"];
const SKIN_CALL = /\b(bindSkin|setSkinPose|disposeSkin)\s*(\?\.)?\s*\(/;
/** Every engine file but vendor/, the root's files included. */
const engineFiles = () => ["", ...readdirSync(ENGINE).filter((name) => statSync(join(ENGINE, name)).isDirectory() && name !== "vendor")]
    .flatMap((dir) => (dir ? filesIn(dir) : readdirSync(ENGINE).filter((name) => /\.m?js$/.test(name))));
// The garment processor, in the avatars build: its folder (fitting/garments/), or any module named for garments.
const GARMENT_PROCESSOR = /(^|[\/])fitting[\/]garments([\/]|$)|garment/i;
const requiresOf = (text) => [...text.matchAll(/\brequire\s*\(\s*["']([^"']+)["']\s*\)/g)].map((m) => m[1]);
// The avatar parts' folder (milestone "avatar parts get engine folders"). A processor needs no engine system (Processor
// contract rule 1); three.js maths is allowed.
const PROCESS = "process";
const resolvesOf = (text) => [...text.matchAll(/\bimport\.meta\.resolve\s*\(\s*["']([^"']+)["']/g)].map((m) => m[1]);
const RIG_FILES = ["process/rig/roles.mjs", "process/rig/rig.mjs", "process/clips/map-clips.mjs"];
const CLIPS = "process/clips";
// Item placement (milestone "avatar parts get engine folders", step 3). The frozen vendor tree holds the old copy of both
// files (fitting/holds.mjs and mannequin/web/avatar/equipment.mjs); it is allowed by name only, as in rule 11.
const ITEMS = "process/items";
const ITEM_FILES = ["process/items/holds.mjs", "process/items/placement.mjs"];
const FACE_FIT_FILE = "process/items/placement.mjs";
const IMAGE_DECODING_VIEWS = ["render/three/scene-view.mjs", "render/filament/scene-view.mjs"];
const ITEM_NAMES = ["fitHold", "fitWorn", "fitFace", "fitBack", "fitChest", "heldPlacement", "itemRecord"];
const ITEM_FROZEN = ["web/vendor/avatar-evaluator-v1/fitting/holds.mjs", "web/vendor/avatar-evaluator-v1/mannequin/web/avatar/equipment.mjs"];
// A definition: a function declaration, or a const/let/var bound to that one name (not a destructured forward or re-export).
const definesOf = (text) => new Set([
    ...[...text.matchAll(/\bfunction\s*\*?\s*([A-Za-z_$][\w$]*)\s*\(/g)].map((m) => m[1]),
    ...[...text.matchAll(/\b(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=/g)].map((m) => m[1]),
]);
const LOADER = /(^|\/)(loaders\/|[A-Za-z]*Loader\.js$)/;
// Body measuring (milestone "avatar parts get engine folders", step 4). The rig code is the two files rules 12 and 16 keep
// free of clips and items; body measuring sits beside it and reads them. The Node tools sit beside the engine folder and
// are read as "../tools/<file>" (with --root, the folder "tools" beside the given copy, when there is one).
const RIG_CODE = ["process/rig/roles.mjs", "process/rig/rig.mjs"];
const MEASURING = {
    "process/body/body-details.mjs": ["process/rig/roles.mjs", "process/rig/rig.mjs", "process/clips/map-clips.mjs", "process/items/holds.mjs", "process/mesh/mesh-math.mjs"],
    "process/items/measures.mjs": ["process/rig/roles.mjs", "process/items/holds.mjs"],
};
const ONCE = { measureBody: "process/body/body-details.mjs", gripError: "process/items/measures.mjs" };
const TOOLS = "../tools";
const toolFiles = () => { const at = join(ENGINE, TOOLS); return existsSync(at) ? readdirSync(at).filter((n) => /\.m?js$/.test(n)).map((n) => `${TOOLS}/${n}`) : []; };
const inTools = (t) => t === TOOLS || t.startsWith(`${TOOLS}/`);
const SOLVERS = /(^|\/)solvers\.mjs$/;
// The names a file exports: declarations, export lists (by their outside name) and destructured forwards.
const exportsOf = (text) => new Set([
    ...[...text.matchAll(/\bexport\s+(?:async\s+)?(?:function\s*\*?|class|const|let|var)\s+([A-Za-z_$][\w$]*)/g)].map((m) => m[1]),
    ...[...text.matchAll(/\bexport\s*\{([^}]*)\}/g)].flatMap((m) => m[1].split(",").map((p) => p.trim().split(/\s+as\s+/).pop())),
    ...[...text.matchAll(/\bexport\s+(?:const|let|var)\s*\{([^}]*)\}\s*=/g)].flatMap((m) => m[1].split(",").map((p) => p.split(":").pop().trim())),
].filter(Boolean));
// A forward: one line of code (comments aside) that names the rig file it forwards to.
const forwardsTo = (text, rigFile) => { const code = text.split("\n").filter((l) => l.trim() && !l.trim().startsWith("//")); return code.length === 1 && code[0].includes(rigFile); };
// A frozen copy is allowed while nothing outside its own tree imports it. web/vendor/avatar-evaluator-v1/ is the avatar
// runtime 1.0.0's vendor source (web/avatar/runtime/RELEASE.json: "the vendor folder stays in place"); deleting it is the Lab's.
const FROZEN = [{ copy: "web/vendor/avatar-evaluator-v1/fitting/", tree: "web/vendor/avatar-evaluator-v1/" }];
const skinCalls = (file, text, offset = 0) => lines(text).filter(({ line }) => SKIN_CALL.test(line)).map(({ n, line }) => `${file}:${n + offset}: ${line.trim().slice(0, 100)}`);

/** Each rule returns its crossings, as "file:line: what". */
// The movers (milestone "avatar parts get engine folders", step 5): the Animator's motion drivers under animation/ and the
// Navigation system's movement models under navigation/ (docs/engine/MOVER-CONTRACTS-V0.md, section 1). A driver never
// moves the body over the floor, so the two folders import nothing of each other. three.js is allowed (the clip player and
// its maths) until the Scene's animation tracks are designed, as for process/clips/.
const MOVERS = ["animation", "navigation"];
const IK = "animation/drivers/humanoid/vendor/avatar-ik.mjs";
const MOVER_FILES = ["animation/drivers/humanoid/avatar-motion.mjs", "animation/drivers/humanoid/solvers.mjs", IK, "navigation/humanoid/locomotion.mjs"];
const MOVER_NAMES = ["AvatarMotion", "SolverStack", "Locomotion", "solveTwoBoneLeg", "solveArmAvoid"];
// The avatar runtime 1.0.0's vendor source holds the old copy of all four; allowed by name while nothing outside its tree imports it.
const MOVER_FROZEN = ["web/vendor/avatar-evaluator-v1/mannequin/web/avatar/avatar-motion.mjs", "web/vendor/avatar-evaluator-v1/mannequin/web/avatar/locomotion.mjs",
    "web/vendor/avatar-evaluator-v1/fitting/solvers.mjs", "web/vendor/avatar-evaluator-v1/fitting/vendor/avatar-ik.mjs"];
const MOVER_FROZEN_TREE = "web/vendor/avatar-evaluator-v1/";
const classesOf = (text) => new Set([...text.matchAll(/\bclass\s+([A-Za-z_$][\w$]*)/g)].map((m) => m[1]));
const specifiersOf = (text) => [...importsOf(text), ...requiresOf(text), ...resolvesOf(text)];

// The avatar assembled from its record (milestone "avatar parts get engine folders", step 6; AVATAR-RECORD-V0 section 8):
// the assembly function reads a record, calls the processors and returns one entity. It reads the rig, clip and item
// processors, the glTF importer (unused while the application passes the model reader) and core/; motion and movement
// are handed on by name, so it imports no mover; body measuring is a tool's step, not the assembly's.
const ASSEMBLY = "assembly";
const ASSEMBLY_FILE = "assembly/avatar-record.mjs";
const ASSEMBLY_READS = /^(process\/(rig|clips|items)|import\/gltf|core|assembly)\//;
// Module-level state a call could change: a top-level let or var, a top-level Map, Set, WeakMap or WeakSet, or a top-level
// array or object literal that is not frozen.
const MODULE_STATE = /^(export\s+)?(let|var)\s|^(export\s+)?const\s+[\w$]+\s*=\s*(new\s+(Weak)?(Map|Set)\b|[\[{])/;

// The engine files application code loads beside a package import (rule 72). The anchors are package.json's "imports".
const BESIDE_ANCHORS = { "#scene-manager": MANAGER, "#scene-description": "scene-description.mjs" };
const BESIDE_ALLOWED = {
    "web/avatar-equipment-layer.js": ["process/body/rig-metrics.mjs", "process/items/seat-item.mjs"],
    "web/avatar/actionforge-avatar.mjs": ["animation/drivers/humanoid/motion-record.mjs", "process/rig/roles.mjs"],
    "web/avatar/runtime/avatar-motion.mjs": ["animation/drivers/humanoid/avatar-motion.mjs"],
    "web/avatar/runtime/clip-library.mjs": ["process/clips/pack-clips.mjs"],
    "web/avatar/runtime/equipment.mjs": ["process/items/overlays.mjs", "process/items/placement.mjs"],
    "web/avatar/runtime/fitting/holds.mjs": ["process/items/holds.mjs"],
    "web/avatar/runtime/fitting/map-clips.mjs": ["process/clips/map-clips.mjs"],
    "web/avatar/runtime/fitting/rig.mjs": ["process/rig/rig.mjs"],
    "web/avatar/runtime/fitting/roles.mjs": ["process/rig/roles.mjs"],
    "web/avatar/runtime/fitting/solvers.mjs": ["animation/drivers/humanoid/solvers.mjs"],
    "web/avatar/runtime/fitting/vendor/avatar-ik.mjs": ["animation/drivers/humanoid/vendor/avatar-ik.mjs"],
    "web/avatar/runtime/locomotion.mjs": ["navigation/humanoid/locomotion.mjs"],
    "web/live-adapter-presence-transport.mjs": ["net/interpolation-buffer.mjs", "net/pose-quantizer.mjs", "net/presence-client.mjs", "net/presence-contract.mjs"],
    "web/neutral-portal-preview.mjs": ["core/math.mjs"],
    "web/own-x3d-document.mjs": ["import/gltf/to-scene.mjs", "import/wow/to-scene.mjs", "import/x3d/to-scene.mjs"],
    "web/peer-avatar-presentation.mjs": ["core/math.mjs", "process/body/visitor-wire.mjs"],
    "web/three-wow-presentation.mjs": [
        "animation/drivers/humanoid/driver.mjs",
        "assembly/avatar-record.mjs",
        "import/gltf/to-scene.mjs",
        "import/wow/to-scene.mjs",
        "interaction/sensors.mjs",
        "navigation/humanoid/locomotion.mjs",
        "render/three/own-x3d-render-adapter.mjs",
        "scene/includes.mjs",
        "scene/scene.mjs",
    ],
    "web/wow-scene.mjs": ["import/wow/declarations.mjs"],
    "web/x3dom-gltf-humanoid-provider.mjs": ["core/math.mjs"],
};
/**
 * The engine files `text` (application file `file`) loads beside an anchor: { paths, unreadable }. A path is any quoted
 * relative .mjs or .js name that is not an import's own specifier and not resolved from the file itself (import.meta.url).
 * A path built from parts, or an anchor that is not a plain string, cannot be read and is reported.
 */
const engineBeside = (text) => {
    if (!text.includes("import.meta.resolve")) return { paths: [], unreadable: [] };
    const code = stripComments(text);
    const anchors = resolvesOf(code).filter((s) => s in BESIDE_ANCHORS).map((s) => BESIDE_ANCHORS[s]);
    const unreadable = [...code.matchAll(/\bimport\.meta\.resolve\s*\(\s*(?!["'\s])[^)]*\)?/g)].map((m) => m[0]);
    if (!anchors.length) return { paths: [], unreadable };
    const paths = new Set();
    for (const m of code.matchAll(/(["'`])(\.\.?\/(?:\\.|(?!\1)[^\\\n])*)\1/g)) {
        if (/(?:\bfrom|\bimport|\bimport\s*\()\s*$/.test(code.slice(Math.max(0, m.index - 40), m.index))) continue;
        if (/^\s*,\s*import\.meta\.url\b/.test(code.slice(m.index + m[0].length, m.index + m[0].length + 40))) continue;
        if (m[2].includes("${") || m[2].endsWith("/")) unreadable.push(m[0]);
        else if (/\.m?js$/.test(m[2])) {
            const at = [...new Set(anchors)].map((a) => target(a, m[2]));
            paths.add(at.find((t) => existsSync(join(ENGINE, t))) ?? at[0]);
        }
    }
    return { paths: [...paths], unreadable };
};
const PORTAL_PREVIEW = "web/neutral-portal-preview.mjs";
const ADAPTER_FILE = "render/three/own-x3d-render-adapter.mjs", ADAPTER_FORWARD = "x3d/own-x3d-render-adapter.mjs";
const MANAGER_SYSTEMS = ["interaction/sensors.mjs", "physics/bullet/soft-body.mjs"];
const besideFiles = () => codeFiles().filter((f) => /^(web|runtime)\//.test(f));

/** Each rule returns its crossings, as "file:line: what". */

// The Scene's calls (contract sections 3, 12 to 15 and 18) and its read helpers; a call is a key of the object createScene returns.
const SCENE_FILE = "scene/scene.mjs";
const SCENE_CALLS = ["schema", "revision", "addLayer", "removeLayer", "setLayerVisible", "layers", "layer", "asset", "get", "find", "worldMatrix",
    "write", "writePose", "addEntity", "removeEntity", "addAsset", "removeAsset", "writeGeometry", "writeImage",
    "writeSkinBind", "writeTriangleMask", "writeSplatMask", "changes"];
const SOLVERS_DIR = "animation/solvers";
const SOLVER_READS = /^(core|process\/rig|animation\/solvers)\//;
const SOLVER_HANDLE = /\.\s*(?:isObject3D|isBone|isSkinnedMesh|isBufferGeometry|matrixWorld|modelViewMatrix)\b|(?:^|[{,\s])(?:isObject3D|isBone|isSkinnedMesh|isBufferGeometry)\s*:/;
const SOLVER_GLOBAL = /\b(?:Date\.now|performance\.now|requestAnimationFrame|Math\.random|fetch|XMLHttpRequest)\b|\b(?:window|document)\s*\./;
const SOLVER_PIPELINE_ONCE = {
    createSolverPipeline: "animation/solvers/pipeline.mjs",
    createRestoreStage: "animation/solvers/pipeline.mjs",
    createBasePoseStage: "animation/solvers/kinematic-solvers.mjs",
    createFootPlantStage: "animation/solvers/kinematic-solvers.mjs",
    createHandReachStage: "animation/solvers/kinematic-solvers.mjs",
    createArmAvoidStage: "animation/solvers/kinematic-solvers.mjs",
    createLookAtStage: "animation/solvers/kinematic-solvers.mjs",
    createRagdollSolver: "animation/solvers/ragdoll-solver.mjs",
    createSecondaryDeformationStage: "animation/solvers/pipeline.mjs",
    createPoseOutputStage: "animation/solvers/pipeline.mjs",
};
const SOLVER_STAGE_ALIASES = ["createPlantFeetStage", "createReachHandsStage", "createRagdollStage"];
const AVATAR_REPS = "render/three/avatar-representations.mjs";
const LAYER_PANEL = "web/application-layer-panel.mjs";
const WOW_EXT_ENTITIES = "web/wow-extension-world-entities.mjs";
const LAYER_MODULE_EXPORTS = [
    "CANONICAL_ASSET_ADD_ORDER",
    "createLayerWriter",
    "orphanedAttachments",
    "resolveActiveEnvironment",
    "resolveActiveNavigation",
    "resolveArrivalCamera",
];
const FOREIGN_WORLD_MUTATION = /\bscene\s*\.\s*(?:addLayer|removeLayer|setLayerVisible|addEntity|removeEntity|addAsset|removeAsset|write|writePose|writeGeometry|writeImage|writeSkinBind|writeTriangleMask|writeSplatMask)\s*\(\s*(?:["'](?:world|overlay[^"']*)["']|\{[^}]*\blayer\s*:\s*["'](?:world|overlay[^"']*)["'])/;
const SILENT_ADD_ASSET_CATCH = /\btry\s*\{[^}]*\baddAsset\s*\([^}]*\}\s*catch\b/s;
const BODIES_DIR = "process/bodies";
const BODY_PROVIDER_DIRS = ["glb-body", "procedural-body", "ragdoll-splat-body"];
const OUTER_MESH_FILE = "process/bodies/outer-mesh.mjs";
const BODIES_BARREL_FILE = "process/bodies/index.mjs";
const BODY_PROVIDERS_ONCE = {
    createGlbBodyProvider: "process/bodies/glb-body/provider.mjs",
    createProceduralBodyProvider: "process/bodies/procedural-body/provider.mjs",
    createRagdollSplatBodyProvider: "process/bodies/ragdoll-splat-body/provider.mjs",
    createOuterMeshInspector: OUTER_MESH_FILE,
    inspectOuterMesh: OUTER_MESH_FILE,
};
const INTENT_ROUTER_FILE = "interaction/intent-router.mjs";
const EXPRESSION_SOLVER_FILE = "animation/solvers/expression-solver.mjs";
const INPUT_DEVICE_GLOBAL = /\b(?:window|document|navigator)\s*\.|\b(?:PointerEvent|KeyboardEvent|TouchEvent|GamepadEvent|XRSession|XRInputSource|XRFrame|addEventListener|getGamepads)\b/;
const INPUT_EXPR_ONCE = {
    createIntentRouter: INTENT_ROUTER_FILE,
    validateInputIntentFrame: INTENT_ROUTER_FILE,
    createExpressionSolver: EXPRESSION_SOLVER_FILE,
    compileExpressionProfileFromOuterMesh: EXPRESSION_SOLVER_FILE,
    textToVisemeTimeline: EXPRESSION_SOLVER_FILE,
    validateAvatarExpressionDoc: EXPRESSION_SOLVER_FILE,
};
const URI_RESOLVER_FILE = "assets/uri-resolver.mjs";
const EARTH_CRS_FILE = "scene/earth-crs.mjs";
const WML_FILE = "scene/world-model-layer.mjs";
const PRESENCE_CLIENT_FILE = "net/presence-client.mjs";
const PRESENCE_TRANSPORT_FILE = "web/live-adapter-presence-transport.mjs";
const PRESENCE_REDUCER_FILE = "web/live-adapter-peer-presence-reducer.mjs";
const PEER_AVATAR_PRES_FILE = "web/peer-avatar-presentation.mjs";
const WAVE4_NET_GLOBAL = /(?:\b(?:globalThis\.)?(?:fetch|XMLHttpRequest|WebSocket)\s*\(|\bnew\s+(?:XMLHttpRequest|WebSocket)\b|\bglobalThis\.(?:fetch|XMLHttpRequest|WebSocket)\b)/;
const WAVE4_DOM_WEBXR_GLOBAL = /(?:\b(?:globalThis\.)?(?:window|document|navigator)\s*[.[]|\btypeof\s+(?:window|document|navigator)\b|\b(?:HTMLElement|XRSession|XRFrame|requestAnimationFrame|cancelAnimationFrame)\b)/;
const WAVE4_CLOCK_RANDOM_GLOBAL = /\b(?:Date\.now|performance\.now|Math\.random)\b/;
const FLOAT32_CONSTRUCT = /\b(?:Math\.fround|Float32Array)\b/;
const WML_FOREIGN_MUTATOR = /\.(?:setTransform|setComponent|addEntity|removeEntity|removeLayer)\s*\(/;
const LOGIC_FORBIDDEN_TARGETS = /^(?:render|render-adapter|vendor|import|audio|physics|navigation|assembly|process|net)\//;
const AUDIO_FORBIDDEN_TARGETS = /^(?:render|render-adapter|vendor|import|logic|physics|navigation|assembly|process|net)\//;
const LOGIC_FORBIDDEN_PATTERNS = [
    { re: /\beval\s*\(/, label: "eval()" },
    { re: /\bnew\s+Function\s*\(/, label: "new Function()" },
    { re: /\bFunction\s*\(/, label: "Function()" },
    { re: /\bWebAssembly\b/, label: "WebAssembly" },
    { re: /\bfetch\s*\(/, label: "fetch()" },
    { re: /\bXMLHttpRequest\b/, label: "XMLHttpRequest" },
    { re: /\bnew\s+WebSocket\s*\(/, label: "WebSocket" },
    { re: /\bsetTimeout\s*\(/, label: "setTimeout()" },
    { re: /\bsetInterval\s*\(/, label: "setInterval()" },
    { re: /\brequestAnimationFrame\s*\(/, label: "requestAnimationFrame()" },
    { re: /\bperformance\.now\s*\(/, label: "performance.now()" },
    { re: /\b(?:window|document)\./, label: "DOM global access" },
    { re: /\bTHREE\b/, label: "Three.js identifier" },
    { re: /\bscene\.write\s*\(/, label: "direct scene.write() bypassing createLayerWriter" },
    { re: /\bscene\.writeGeometry\s*\(/, label: "direct scene.writeGeometry() bypassing createLayerWriter" },
    { re: /\bscene\.addEntity\s*\(/, label: "direct scene.addEntity() bypassing createLayerWriter" },
];
const AUDIO_FORBIDDEN_PATTERNS = [
    { re: /\bfetch\s*\(/, label: "fetch()" },
    { re: /\bXMLHttpRequest\b/, label: "XMLHttpRequest" },
    { re: /\bnew\s+WebSocket\s*\(/, label: "WebSocket" },
    { re: /\bTHREE\b/, label: "Three.js identifier" },
    { re: /\bHTML(?:Audio|Media)Element\b/, label: "HTML media constructor" },
    { re: /createElement\s*\(\s*["'](?:audio|video)["']\s*\)/i, label: "DOM audio/video element" },
    { re: /<\s*(?:audio|video)\b/i, label: "HTML audio/video tag" },
    { re: /\bdocument\./, label: "DOM document access" },
];
const NET_FORBIDDEN_GLOBAL = /\b(?:window|document|navigator|WebSocket|BroadcastChannel|RTCPeerConnection|fetch|XMLHttpRequest|THREE)\b/;
const BROADCAST_CHANNEL_REF = /\b(?:new\s+BroadcastChannel\b|typeof\s+BroadcastChannel\b|globalThis\.BroadcastChannel\b|window\.BroadcastChannel\b)/;
const EXT_PRESENCE_FORBIDDEN = /(?:\/net\/presence-|createPresenceClient|stepNetworkIn|peerPlayerPoses|networkMirrorStates|avatarPoseSnapshot)/;
const sceneCallsOf = (text) => {
    const begin = text.indexOf("const scene = {"), end = text.indexOf("return Object.freeze(scene);");
    if (begin < 0 || end < begin) return [];
    return [...text.slice(begin, end).matchAll(/^ {8}(?:get\s+)?([A-Za-z_$][\w$]*)\s*[(:]/gm)].map((m) => m[1]);
};
const PICK_CALL = /\.pick\s*\(/;
const RULES = {
    // M1
    "1 importers name no Three.js": (read) => IMPORTERS.flatMap(filesIn).flatMap((f) => lines(read(f)).filter(({ line }) => /three/i.test(line)).map(({ n, line }) => `${f}:${n}: ${line.trim()}`)),
    "2 no renderer file imports an importer or the Scene Manager": (read) => rendererFiles().flatMap((f) => importsOf(read(f)).map((s) => [s, target(f, s)])
        .filter(([, t]) => t.startsWith("import/") || t === MANAGER).map(([s]) => `${f}: imports ${s}`)),
    "3 render-adapter/ has no loadDocument": (read) => filesIn("render-adapter").flatMap((f) => lines(read(f)).filter(({ line }) => /loadDocument/.test(line)).map(({ n }) => `${f}:${n}: loadDocument`)),
    "4 no renderer file has a document method": (read) => rendererFiles().flatMap((f) => lines(read(f)).filter(({ line }) => DOCUMENT_METHODS.test(line)).map(({ n, line }) => `${f}:${n}: ${line.trim().slice(0, 100)}`)),
    // M2
    "5 importers import no Three.js and no renderer file": (read) => [...IMPORTERS, WOW_IMPORTER].flatMap(filesIn).flatMap((f) => importsOf(read(f)).map((s) => [s, target(f, s)])
        .filter(([s, t]) => /^three(\/|$)/.test(s) || /^(render|render-adapter|vendor\/three)\//.test(t) || RENDERER.files.includes(t)).map(([s]) => `${f}: imports ${s}`)),
    "6 scene/manager.mjs names no format and imports no importer": (read) => {
        const text = read(MANAGER);
        return [...lines(text).filter(({ line }) => FORMAT_NAME.test(line)).map(({ n, line }) => `${MANAGER}:${n}: ${line.trim().slice(0, 100)}`),
            ...importsOf(text).filter((s) => target(MANAGER, s).startsWith("import/")).map((s) => `${MANAGER}: imports the importer ${s}`)];
    },
    "7 the Scene, Interaction and Physics import no renderer file": (read) => ["scene", "interaction", "physics", "core"].flatMap(filesIn).flatMap((f) => importsOf(read(f)).map((s) => [s, target(f, s)])
        .filter(([s, t]) => /^three(\/|$)/.test(s) || /^render\//.test(t) || t.startsWith("render-adapter/")).map(([s]) => `${f}: imports ${s}`)),
    // Skins in the Scene
    "8 on the document route only the Renderer calls bindSkin, setSkinPose or disposeSkin": (read) => {
        const renderer = new Set(rendererFiles());
        const engine = engineFiles().filter((f) => !renderer.has(f)).flatMap((f) => skinCalls(f, read(f)));
        const controller = read(CONTROLLER), begin = controller.indexOf(ROUTE_BLOCK[0]), end = controller.indexOf(ROUTE_BLOCK[1]);
        if (begin < 0 || end < begin) return [...engine, `${CONTROLLER}: no "${ROUTE_BLOCK[0]}" ... "${ROUTE_BLOCK[1]}" block`];
        return [...engine, ...skinCalls(ROUTE_FILE, read(ROUTE_FILE)),
            ...skinCalls(CONTROLLER, controller.slice(begin, end), controller.slice(0, begin).split("\n").length - 1)];
    },
    // The first dressed avatar
    "9 no engine file imports the garment processor": (read) => engineFiles().flatMap((f) => {
        const text = read(f);
        return [...importsOf(text), ...requiresOf(text)].filter((s) => GARMENT_PROCESSOR.test(s) || GARMENT_PROCESSOR.test(target(f, s)))
            .map((s) => `${f}: imports ${s}`);
    }),
    // Avatar parts get engine folders, step 1: one copy of the rig code
    "10 nothing under process/ imports a renderer file, the Scene Manager, an importer or a file outside the engine": (read) => filesIn(PROCESS).flatMap((f) => {
        const text = read(f);
        return [...importsOf(text), ...requiresOf(text), ...resolvesOf(text)].map((s) => [s, target(f, s)])
            .filter(([s, t]) => /^(render|render-adapter)\//.test(t) || RENDERER.files.includes(t) || t === MANAGER || t.startsWith("import/")
                || t.startsWith("..") || s.startsWith("/") || s.startsWith("#") || /(^|\/)web\//.test(s))
            .map(([s]) => `${f}: imports ${s}`);
    }),
    "11 the rig code and the clip mapping exist once: no second file exports a rig or clip-mapping file's names": (read) => {
        const rig = RIG_FILES.filter((r) => existsSync(join(ENGINE, r)));
        if (rig.length < RIG_FILES.length) return RIG_FILES.filter((r) => !rig.includes(r)).map((r) => `${r}: missing`);
        const names = Object.fromEntries(rig.map((r) => [r, exportsOf(read(r))]));
        const others = [...engineFiles().filter((f) => !RIG_FILES.includes(f)), ...codeFiles()];
        const frozen = (f) => FROZEN.some(({ copy }) => f.startsWith(copy));
        const copies = others.filter((f) => !frozen(f)).flatMap((f) => {
            const text = read(f), mine = exportsOf(text);
            return rig.flatMap((r) => {
                const shared = [...names[r]].filter((n) => mine.has(n));
                return shared.length >= Math.max(2, Math.ceil(names[r].size / 2)) && !forwardsTo(text, r)
                    ? [`${f}: a second copy of ${r} (${shared.length} of its ${names[r].size} exports)`] : [];
            });
        });
        const frozenUsed = codeFiles().filter((f) => !FROZEN.some(({ tree }) => f.startsWith(tree))).flatMap((f) => [...importsOf(read(f)), ...requiresOf(read(f))]
            .filter((s) => s.startsWith(".")).map((s) => relative(CODE, resolve(CODE, dirname(f), s)).split("\\").join("/"))
            .filter((t) => frozen(t)).map((t) => `${f}: imports the frozen copy ${t}`));
        return [...copies, ...frozenUsed];
    },
    // Avatar parts get engine folders, step 2: clip mapping
    "12 process/clips/ imports only process/rig/ and three.js; process/rig/ imports nothing of process/clips/": (read) => [
        ...filesIn(CLIPS).flatMap((f) => {
            const text = read(f);
            return [...importsOf(text), ...requiresOf(text), ...resolvesOf(text)].map((s) => [s, target(f, s)])
                .filter(([s, t]) => !(s === "three" || t.startsWith("process/rig/") || t.startsWith(`${CLIPS}/`))).map(([s]) => `${f}: imports ${s}`);
        }),
        ...filesIn("process/rig").flatMap((f) => {
            const text = read(f);
            return [...importsOf(text), ...requiresOf(text), ...resolvesOf(text)].filter((s) => target(f, s).startsWith(`${CLIPS}/`) || /(^|\/)process\/clips\//.test(s))
                .map((s) => `${f}: imports ${s}`);
        }),
    ],
    // Avatar parts get engine folders, step 3: item placement and equipment
    "13 nothing under process/items/ imports a loader": (read) => filesIn(ITEMS).flatMap((f) => {
        const text = read(f);
        return [...importsOf(text), ...requiresOf(text), ...resolvesOf(text)].filter((s) => LOADER.test(s) || LOADER.test(target(f, s)))
            .map((s) => `${f}: imports ${s}`);
    }),
    "14 item placement exists once: no other file defines fitHold, fitWorn, fitFace, fitBack, fitChest, heldPlacement or itemRecord": (read) => {
        const present = ITEM_FILES.filter((f) => existsSync(join(ENGINE, f)));
        if (present.length < ITEM_FILES.length) return ITEM_FILES.filter((f) => !present.includes(f)).map((f) => `${f}: missing`);
        const others = [...engineFiles().filter((f) => !ITEM_FILES.includes(f)), ...codeFiles().filter((f) => !ITEM_FROZEN.includes(f) && f !== "src/engine-boundary-check.mjs")];
        return others.flatMap((f) => {
            const defined = ITEM_NAMES.filter((n) => definesOf(read(f)).has(n));
            return defined.length ? [`${f}: defines ${defined.join(", ")}`] : [];
        });
    },
    "15 process/items/ does not import the solvers": (read) => filesIn(ITEMS).flatMap((f) => {
        const text = read(f);
        return [...importsOf(text), ...requiresOf(text), ...resolvesOf(text)].filter((s) => SOLVERS.test(s) || SOLVERS.test(target(f, s)))
            .map((s) => `${f}: imports ${s}`);
    }),
    "16 process/rig/ never imports process/items/": (read) => filesIn(`${PROCESS}/rig`).flatMap((f) => {
        const text = read(f);
        return [...importsOf(text), ...requiresOf(text), ...resolvesOf(text)].filter((s) => target(f, s).startsWith(`${ITEMS}/`) || /(^|\/)items\//.test(s))
            .map((s) => `${f}: imports ${s}`);
    }),
    // Avatar parts get engine folders, step 4: body measuring and the body record
    "17 body measuring and the item measures import only three.js and their named engine files": (read) => Object.entries(MEASURING).flatMap(([f, allowed]) => {
        if (!existsSync(join(ENGINE, f))) return [`${f}: missing`];
        const text = read(f);
        return [...importsOf(text), ...requiresOf(text), ...resolvesOf(text)].filter((s) => !(s === "three" || allowed.includes(target(f, s))))
            .map((s) => `${f}: imports ${s}`);
    }),
    "18 nothing under process/ imports a node: module, a loader or the Node tools": (read) => filesIn(PROCESS).flatMap((f) => {
        const text = read(f);
        return [...importsOf(text), ...requiresOf(text), ...resolvesOf(text)].filter((s) => s.startsWith("node:") || LOADER.test(s) || LOADER.test(target(f, s)) || inTools(target(f, s)))
            .map((s) => `${f}: imports ${s}`);
    }),
    "19 nothing in the engine or under web/ imports the Node tools": (read) => [
        ...engineFiles().flatMap((f) => [...importsOf(read(f)), ...requiresOf(read(f)), ...resolvesOf(read(f))].filter((s) => inTools(target(f, s)) || /(^|\/)scene-core\/tools\//.test(s)).map((s) => `${f}: imports ${s}`)),
        ...codeFiles().filter((f) => f.startsWith("web/")).flatMap((f) => [...importsOf(read(f)), ...requiresOf(read(f))]
            .filter((s) => /(^|\/)scene-core\/tools\//.test(s) || (s.startsWith(".") && relative(CODE, resolve(CODE, dirname(f), s)).split("\\").join("/").startsWith("runtime/scene-core/tools/")))
            .map((s) => `${f}: imports ${s}`)),
    ],
    "20 a Node tool imports only node:, three.js, its own folder and process/": (read) => toolFiles().flatMap((f) => {
        const text = read(f);
        return [...importsOf(text), ...requiresOf(text), ...resolvesOf(text)].map((s) => [s, target(f, s)])
            .filter(([s, t]) => !(s.startsWith("node:") || /^three(\/|$)/.test(s) || (s.startsWith(".") && (t.startsWith(`${PROCESS}/`) || inTools(t)))))
            .map(([s]) => `${f}: imports ${s}`);
    }),
    "21 measureBody and gripError each exist once": (read) => {
        const missing = Object.entries(ONCE).filter(([name, f]) => !existsSync(join(ENGINE, f)) || !definesOf(read(f)).has(name)).map(([name, f]) => `${f}: does not define ${name}`);
        const others = [...engineFiles(), ...toolFiles(), ...codeFiles().filter((f) => f !== "src/engine-boundary-check.mjs")].filter((f) => !Object.values(ONCE).includes(f));
        return [...missing, ...others.flatMap((f) => {
            const defined = Object.keys(ONCE).filter((n) => definesOf(read(f)).has(n));
            return defined.length ? [`${f}: defines ${defined.join(", ")}`] : [];
        })];
    },
    // Avatar parts get engine folders, step 5: the motion driver and the movement model
    "22 nothing under animation/ or navigation/ imports a renderer file, the Scene Manager, an importer or a file outside the engine": (read) => MOVERS.flatMap(filesIn).flatMap((f) =>
        specifiersOf(read(f)).map((s) => [s, target(f, s)])
            .filter(([s, t]) => /^(render|render-adapter)\//.test(t) || RENDERER.files.includes(t) || t === MANAGER || t.startsWith("import/")
                || t.startsWith("..") || s.startsWith("/") || s.startsWith("#") || /(^|\/)web\//.test(s))
            .map(([s]) => `${f}: imports ${s}`)),
    "23 animation/ imports nothing of navigation/, and navigation/ nothing of animation/": (read) => MOVERS.flatMap((dir) => {
        const other = MOVERS.find((d) => d !== dir);
        return filesIn(dir).flatMap((f) => specifiersOf(read(f)).filter((s) => target(f, s).startsWith(`${other}/`) || new RegExp(`(^|/)${other}/`).test(s))
            .map((s) => `${f}: imports ${s}`));
    }),
    "24 animation/drivers/humanoid/vendor/avatar-ik.mjs imports nothing": (read) => (existsSync(join(ENGINE, IK)) ? specifiersOf(read(IK)).map((s) => `${IK}: imports ${s}`) : [`${IK}: missing`]),
    "25 the motion driver, its fix-ups, its solver and the movement model exist once: no other file defines AvatarMotion, SolverStack, Locomotion, solveTwoBoneLeg or solveArmAvoid": (read) => {
        const present = MOVER_FILES.filter((f) => existsSync(join(ENGINE, f)));
        if (present.length < MOVER_FILES.length) return MOVER_FILES.filter((f) => !present.includes(f)).map((f) => `${f}: missing`);
        const others = [...engineFiles().filter((f) => !MOVER_FILES.includes(f)), ...codeFiles().filter((f) => !MOVER_FROZEN.includes(f) && f !== "src/engine-boundary-check.mjs")];
        const copies = others.flatMap((f) => {
            const text = read(f), defined = MOVER_NAMES.filter((n) => definesOf(text).has(n) || classesOf(text).has(n));
            return defined.length ? [`${f}: defines ${defined.join(", ")}`] : [];
        });
        const frozenUsed = codeFiles().filter((f) => !f.startsWith(MOVER_FROZEN_TREE)).flatMap((f) => [...importsOf(read(f)), ...requiresOf(read(f))]
            .filter((s) => s.startsWith(".")).map((s) => relative(CODE, resolve(CODE, dirname(f), s)).split("\\").join("/"))
            .filter((t) => MOVER_FROZEN.includes(t)).map((t) => `${f}: imports the frozen copy ${t}`));
        return [...copies, ...frozenUsed];
    },
    // Body measuring has its own folder: it reads the rig, clip, item and mesh code; none of those reads it.
    "26 process/body/ imports only three.js and process/rig/, clips/, items/, mesh/; none of those four imports process/body/": (read) => [
        ...filesIn(`${PROCESS}/body`).flatMap((f) => [...importsOf(read(f)), ...requiresOf(read(f)), ...resolvesOf(read(f))].map((s) => [s, target(f, s)])
            .filter(([s, t]) => !(s === "three" || /^process\/(rig|clips|items|mesh|body)\//.test(t))).map(([s]) => `${f}: imports ${s}`)),
        ...["rig", "clips", "items", "mesh"].flatMap((d) => filesIn(`${PROCESS}/${d}`)).flatMap((f) => [...importsOf(read(f)), ...requiresOf(read(f)), ...resolvesOf(read(f))]
            .filter((s) => target(f, s).startsWith(`${PROCESS}/body/`) || /(^|\/)body\//.test(s)).map((s) => `${f}: imports ${s}`)),
    ],
    // Avatar parts get engine folders, step 6: the avatar assembled from its record
    "27 assembly/ imports only process/rig/, clips/, items/, import/gltf/ and core/: no three.js, renderer file, Scene Manager, other importer or file outside the engine": (read) => {
        const files = filesIn(ASSEMBLY);
        if (!files.length) return [`${ASSEMBLY}/: missing`];
        return files.flatMap((f) => specifiersOf(read(f)).map((s) => [s, target(f, s)])
            .filter(([s, t]) => !(s.startsWith(".") && ASSEMBLY_READS.test(t))).map(([s]) => `${f}: imports ${s}`));
    },
    "28 nothing in the engine outside assembly/ imports assembly/": (read) => engineFiles().filter((f) => !f.startsWith(`${ASSEMBLY}/`)).flatMap((f) =>
        specifiersOf(read(f)).filter((s) => target(f, s).startsWith(`${ASSEMBLY}/`) || /(^|\/)assembly\//.test(s)).map((s) => `${f}: imports ${s}`)),
    "29 assembly/ keeps no value at module level that a call changes": (read) => filesIn(ASSEMBLY).flatMap((f) => lines(read(f))
        .filter(({ line }) => MODULE_STATE.test(line) && !/=\s*Object\.freeze\(/.test(line)).map(({ n, line }) => `${f}:${n}: ${line.trim().slice(0, 100)}`)),
    "30 the assembly function exists once: assembly/avatar-record.mjs defines assembleAvatar, no other file does": (read) => {
        if (!existsSync(join(ENGINE, ASSEMBLY_FILE)) || !definesOf(read(ASSEMBLY_FILE)).has("assembleAvatar")) return [`${ASSEMBLY_FILE}: does not define assembleAvatar`];
        return [...engineFiles(), ...toolFiles(), ...codeFiles().filter((f) => f !== "src/engine-boundary-check.mjs")].filter((f) => f !== ASSEMBLY_FILE)
            .filter((f) => definesOf(read(f)).has("assembleAvatar")).map((f) => `${f}: defines assembleAvatar`);
    },
    // The Web of Worlds graph importer: included sources are resolved by the Scene Manager's step, which knows no format.
    "31 scene/includes.mjs names no format and imports no importer": (read) => {
        if (!existsSync(join(ENGINE, INCLUDES))) return [`${INCLUDES}: missing`];
        const text = read(INCLUDES);
        return [...lines(text).filter(({ line }) => FORMAT_NAME.test(line)).map(({ n, line }) => `${INCLUDES}:${n}: ${line.trim().slice(0, 100)}`),
            ...specifiersOf(text).filter((s) => target(INCLUDES, s).startsWith("import/")).map((s) => `${INCLUDES}: imports the importer ${s}`)];
    },
    // One importer never needs another: shared maths lives in core/ (core/math.mjs), not in an importer's folder.
    "32 no file under import/<a>/ imports from import/<b>/": (read) => engineFiles().filter((f) => f.startsWith("import/")).flatMap((f) => {
        const own = f.split("/")[1];
        return specifiersOf(read(f)).map((s) => [s, target(f, s)]).filter(([, t]) => t.startsWith("import/") && t.split("/")[1] !== own)
            .map(([s]) => `${f}: imports ${s}`);
    }),
    // The image write and the surface pick (contract sections 14 and 15)
    "33 the Scene offers only the contract's calls: none hands out the viewer's pose or anything else the contract does not name": (read) => {
        if (!existsSync(join(ENGINE, SCENE_FILE))) return [`${SCENE_FILE}: missing`];
        const calls = sceneCallsOf(read(SCENE_FILE));
        if (!calls.length) return [`${SCENE_FILE}: no Scene object ("const scene = {" ... "return Object.freeze(scene);")`];
        return calls.filter((name) => !SCENE_CALLS.includes(name)).map((name) => `${SCENE_FILE}: the Scene offers ${name}, which the contract does not name`);
    },
    "34 a pick reaches an owner only through Interaction: no engine file outside interaction/ and the renderer files calls a renderer's pick": (read) => {
        const renderer = new Set(rendererFiles());
        return engineFiles().filter((f) => !f.startsWith("interaction/") && !renderer.has(f))
            .flatMap((f) => lines(read(f)).filter(({ line }) => PICK_CALL.test(line)).map(({ n, line }) => `${f}:${n}: ${line.trim().slice(0, 100)}`));
    },
    "35 the Web of Worlds viewer draws a world only from the Scene: web/three-wow-presentation.mjs calls no graph builder and imports none": (read) => lines(read(WOW_VIEWER))
        .filter(({ line }) => /\bbuildWowScene\s*\(|\bbuildMsfScene\s*\(|\bbuildOmbWorldScene\s*\(/.test(line) || (/^\s*import\b/.test(line) && /\bbuild(?:Wow|Msf|OmbWorld)Scene\b/.test(line)))
        .map(({ n, line }) => `${WOW_VIEWER}:${n}: ${line.trim().slice(0, 100)}`),
    "36 scene/manager.mjs fetches nothing: an included source reaches it only through scene/includes.mjs and the caller's admit rule": (read) => lines(read(MANAGER))
        .filter(({ line }) => /\bfetch\s*\(|XMLHttpRequest|\bWebSocket\b/.test(line))
        .map(({ n, line }) => `${MANAGER}:${n}: ${line.trim().slice(0, 100)}`),
    "37 the airport crowd builds no Three.js object: web/airport-crowd-controller.mjs imports nothing (no three.js, no renderer file, no engine file) and names no THREE": (read) => {
        if (!existsSync(join(CODE, CROWD))) return [`${CROWD}: missing`];
        const text = read(CROWD);
        return [...specifiersOf(text).map((s) => `${CROWD}: imports ${s}`),
            ...lines(text).filter(({ line }) => /\bTHREE\b/.test(line)).map(({ n, line }) => `${CROWD}:${n}: ${line.trim().slice(0, 100)}`)];
    },
    "38 animation/solvers/ imports only core/, process/rig/, process/items/holds.mjs, the zero-import IK math and its own folder, names no THREE or Three.js object handle, and calls no clock, random, network or DOM global": (read) => {
        const files = filesIn(SOLVERS_DIR);
        if (!files.length) return [`${SOLVERS_DIR}/: missing`];
        return files.flatMap((f) => {
            const text = read(f);
            const badImports = specifiersOf(text).map((s) => [s, target(f, s)])
                .filter(([s, t]) => !(s.startsWith(".") && (SOLVER_READS.test(t) || t === "process/items/holds.mjs" || t === IK)))
                .map(([s]) => `${f}: imports ${s}`);
            const badLines = lines(text).filter(({ line }) => !/^\s*\/\//.test(line)
                && (/\bTHREE\b/.test(line) || SOLVER_HANDLE.test(line) || SOLVER_GLOBAL.test(line)))
                .map(({ n, line }) => `${f}:${n}: ${line.trim().slice(0, 100)}`);
            return [...badImports, ...badLines];
        });
    },
    "39 the solver pipeline and its stages exist once: only animation/solvers/ defines createSolverPipeline, createRestoreStage, createBasePoseStage, createFootPlantStage, createHandReachStage, createArmAvoidStage, createLookAtStage, createRagdollSolver, createSecondaryDeformationStage or createPoseOutputStage": (read) => {
        const missing = Object.entries(SOLVER_PIPELINE_ONCE)
            .filter(([name, f]) => !existsSync(join(ENGINE, f)) || !definesOf(read(f)).has(name))
            .map(([name, f]) => `${f}: does not define ${name}`);
        const allCandidates = [...engineFiles(), ...toolFiles(), ...codeFiles().filter((f) => f !== "src/engine-boundary-check.mjs")];
        const duplicateCore = allCandidates.flatMap((f) => {
            const text = read(f), defs = definesOf(text), cls = classesOf(text);
            const defined = Object.entries(SOLVER_PIPELINE_ONCE)
                .filter(([name, home]) => f !== home && (defs.has(name) || cls.has(name)))
                .map(([name]) => name);
            const aliases = !f.startsWith(`${SOLVERS_DIR}/`)
                ? SOLVER_STAGE_ALIASES.filter((name) => defs.has(name) || cls.has(name))
                : [];
            const bad = [...defined, ...aliases];
            return bad.length ? [`${f}: defines ${bad.join(", ")}`] : [];
        });
        return [...missing, ...duplicateCore];
    },
    "40 render/three/avatar-representations.mjs imports only three, core/, process/rig/roles.mjs and render/three/, and nothing outside render/three/ imports it": (read) => {
        if (!existsSync(join(ENGINE, AVATAR_REPS))) return [`${AVATAR_REPS}: missing`];
        const badOwn = specifiersOf(read(AVATAR_REPS)).map((s) => [s, target(AVATAR_REPS, s)])
            .filter(([s, t]) => !(s === "three" || (s.startsWith(".") && (t.startsWith("core/") || t === "process/rig/roles.mjs" || t.startsWith("render/three/")))))
            .map(([s]) => `${AVATAR_REPS}: imports ${s}`);
        const badEngine = [...engineFiles().filter((f) => !f.startsWith("render/three/")), ...toolFiles()]
            .flatMap((f) => specifiersOf(read(f)).filter((s) => target(f, s) === AVATAR_REPS || /(^|\/)avatar-representations\.mjs$/.test(s))
                .map((s) => `${f}: imports ${s}`));
        const badOutside = codeFiles().filter((f) => f !== "src/engine-boundary-check.mjs")
            .flatMap((f) => specifiersOf(read(f)).filter((s) => /(^|\/)avatar-representations\.mjs$/.test(s))
                .map((s) => `${f}: imports ${s}`));
        return [...badOwn, ...badEngine, ...badOutside];
    },
    // M3 Layers (LAYERS-CONTRACT-V0.md section 9.2)
    "41 web/application-layer-panel.mjs names no THREE, builds no Three.js object, calls no renderer syncScene or pick, and imports no renderer or importer module": (read) => {
        if (!existsSync(join(CODE, LAYER_PANEL))) return [`${LAYER_PANEL}: missing`];
        const text = read(LAYER_PANEL);
        const badImports = specifiersOf(text).map((s) => `${LAYER_PANEL}: imports ${s}`);
        const badLines = lines(text).filter(({ line }) => !/^\s*\/\//.test(line)
            && (/\bTHREE\b/.test(line) || /\.syncScene\s*\(/.test(line) || PICK_CALL.test(line) || SOLVER_HANDLE.test(line)))
            .map(({ n, line }) => `${LAYER_PANEL}:${n}: ${line.trim().slice(0, 100)}`);
        return [...badImports, ...badLines];
    },
    "42 post-load include grafting uses CANONICAL_ASSET_ADD_ORDER (images before textures before materials before geometries) in scene/manager.mjs with no silent catch around addAsset": (read) => {
        const problems = [];
        const sceneText = read(SCENE_FILE);
        const orderMatch = /CANONICAL_ASSET_ADD_ORDER\s*=\s*Object\.freeze\(\s*\[([^\]]+)\]\s*\)/s.exec(sceneText);
        if (!orderMatch) {
            problems.push(`${SCENE_FILE}: missing CANONICAL_ASSET_ADD_ORDER`);
        } else {
            const items = [...orderMatch[1].matchAll(/["']([^"']+)["']/g)].map((m) => m[1]);
            const expected = ["images", "textures", "materials", "geometries", "skeletons", "splats"];
            if (items.length !== expected.length || items.some((v, i) => v !== expected[i])) {
                problems.push(`${SCENE_FILE}: CANONICAL_ASSET_ADD_ORDER is [${items.join(", ")}], expected [${expected.join(", ")}]`);
            }
        }
        const managerText = read(MANAGER);
        if (!/\basync\s+addIncluded\s*\(/.test(managerText) || !/\bCANONICAL_ASSET_ADD_ORDER\b/.test(managerText)) {
            problems.push(`${MANAGER}: missing host.addIncluded using CANONICAL_ASSET_ADD_ORDER`);
        }
        if (SILENT_ADD_ASSET_CATCH.test(managerText)) {
            problems.push(`${MANAGER}: wraps addAsset in try/catch`);
        }
        let extText = null;
        try { extText = read(WOW_EXT_ENTITIES); } catch { extText = null; }
        if (typeof extText === "string") {
            if (SILENT_ADD_ASSET_CATCH.test(extText) || /\bfor\s*\([^)]*(?:geometries|materials|textures|images)[^)]*\)[\s\S]{0,160}\baddAsset\s*\(/.test(extText)) {
                problems.push(`${WOW_EXT_ENTITIES}: bypasses host.addIncluded with direct included addAsset loop`);
            }
        }
        return problems;
    },
    "43 single-layer writer isolation: scoped writer modules never mutate foreign world or overlay layers, and only scene/manager.mjs loads world or overlay layers": (read) => {
        const problems = [];
        const scopedFiles = [CROWD, LAYER_PANEL];
        try {
            if (typeof read(WOW_EXT_ENTITIES) === "string") scopedFiles.push(WOW_EXT_ENTITIES);
        } catch {
            // Optional file when extension entities module is absent on this branch.
        }
        for (const f of scopedFiles) {
            const text = read(f);
            for (const { n, line } of lines(text)) {
                if (/^\s*\/\//.test(line)) continue;
                if (FOREIGN_WORLD_MUTATION.test(line)) {
                    problems.push(`${f}:${n}: ${line.trim().slice(0, 100)}`);
                }
            }
        }
        for (const f of codeFiles().filter((name) => name.startsWith("web/"))) {
            const text = read(f);
            for (const { n, line } of lines(text)) {
                if (/^\s*\/\//.test(line)) continue;
                if (/\bscene\.addLayer\s*\([^;\n]*\brole\s*:\s*["'](?:world|overlay)["']/.test(line)) {
                    problems.push(`${f}:${n}: ${line.trim().slice(0, 100)}`);
                }
            }
        }
        return problems;
    },
    "44 createScene's frozen surface matches SCENE_CALLS in both directions and scene/scene.mjs exports canonical M3 layer helpers at module scope": (read) => {
        if (!existsSync(join(ENGINE, SCENE_FILE))) return [`${SCENE_FILE}: missing`];
        const text = read(SCENE_FILE);
        const calls = sceneCallsOf(text);
        if (!calls.length) return [`${SCENE_FILE}: no Scene object ("const scene = {" ... "return Object.freeze(scene);")`];
        const extra = calls.filter((name) => !SCENE_CALLS.includes(name)).map((name) => `${SCENE_FILE}: unexpected Scene method ${name}`);
        const missingCalls = SCENE_CALLS.filter((name) => !calls.includes(name)).map((name) => `${SCENE_FILE}: missing Scene method ${name}`);
        const exported = exportsOf(text);
        const missingExports = LAYER_MODULE_EXPORTS.filter((name) => !exported.has(name)).map((name) => `${SCENE_FILE}: missing module export ${name}`);
        return [...extra, ...missingCalls, ...missingExports];
    },
    // Modular avatar body providers & common outer-mesh surface (MODULAR-AVATAR-AND-CLOTHING-CONTRACTS-V0 sections 3 and 4)
    "45 process/bodies/ imports only core/, process/rig/roles.mjs and process/bodies/, names no THREE or Three.js object handle, calls no clock, random, network or DOM global, and keeps no mutable module-level state": (read) => {
        const missingDirs = BODY_PROVIDER_DIRS.filter((d) => !filesIn(`${BODIES_DIR}/${d}`).length).map((d) => `${BODIES_DIR}/${d}/: missing`);
        const files = filesIn(BODIES_DIR);
        if (!files.length) return [`${BODIES_DIR}/: missing`];
        return [...missingDirs, ...files.flatMap((f) => {
            const text = read(f);
            const badImports = specifiersOf(text).map((s) => [s, target(f, s)])
                .filter(([s, t]) => !(s.startsWith(".") && (t.startsWith("core/") || t === "process/rig/roles.mjs" || t.startsWith(`${BODIES_DIR}/`))))
                .map(([s]) => `${f}: imports ${s}`);
            const badLines = lines(text).filter(({ line }) => !/^\s*\/\//.test(line)
                && (/\bTHREE\b/.test(line) || SOLVER_HANDLE.test(line) || SOLVER_GLOBAL.test(line)
                    || (MODULE_STATE.test(line) && !/=\s*(?:Object\.freeze|deepFreeze)\(/.test(line))))
                .map(({ n, line }) => `${f}:${n}: ${line.trim().slice(0, 100)}`);
            return [...badImports, ...badLines];
        })];
    },
    "46 no body provider under process/bodies/<provider>/ imports another provider or process/bodies/index.mjs, and process/bodies/outer-mesh.mjs imports no provider": (read) => {
        const peerCrossings = BODY_PROVIDER_DIRS.flatMap((own) => filesIn(`${BODIES_DIR}/${own}`).flatMap((f) =>
            specifiersOf(read(f)).map((s) => [s, target(f, s)])
                .filter(([, t]) => t === BODIES_BARREL_FILE || (t.startsWith(`${BODIES_DIR}/`) && BODY_PROVIDER_DIRS.some((other) => other !== own && t.startsWith(`${BODIES_DIR}/${other}/`))))
                .map(([s]) => `${f}: imports ${s}`)));
        const outerCrossings = existsSync(join(ENGINE, OUTER_MESH_FILE))
            ? specifiersOf(read(OUTER_MESH_FILE)).map((s) => [s, target(OUTER_MESH_FILE, s)])
                .filter(([, t]) => t === BODIES_BARREL_FILE || BODY_PROVIDER_DIRS.some((d) => t.startsWith(`${BODIES_DIR}/${d}/`)))
                .map(([s]) => `${OUTER_MESH_FILE}: imports ${s}`)
            : [`${OUTER_MESH_FILE}: missing`];
        return [...peerCrossings, ...outerCrossings];
    },
    "47 the modular body providers and outer-mesh inspector exist once: only process/bodies/ defines createGlbBodyProvider, createProceduralBodyProvider, createRagdollSplatBodyProvider, createOuterMeshInspector or inspectOuterMesh": (read) => {
        const missing = Object.entries(BODY_PROVIDERS_ONCE)
            .filter(([name, f]) => !existsSync(join(ENGINE, f)) || !definesOf(read(f)).has(name))
            .map(([name, f]) => `${f}: does not define ${name}`);
        const allCandidates = [...engineFiles(), ...toolFiles(), ...codeFiles().filter((f) => f !== "src/engine-boundary-check.mjs")];
        const duplicates = allCandidates.flatMap((f) => {
            const text = read(f), defs = definesOf(text), cls = classesOf(text);
            const defined = Object.entries(BODY_PROVIDERS_ONCE)
                .filter(([name, home]) => f !== home && (defs.has(name) || cls.has(name)))
                .map(([name]) => name);
            return defined.length ? [`${f}: defines ${defined.join(", ")}`] : [];
        });
        return [...missing, ...duplicates];
    },
    // M6 Second Renderer: Google Filament (FILAMENT-RENDERER-SPEC-V0.md sections 1.1 and 6.2)
    "48 render/filament/ imports only core/, scene/, render-adapter/render-adapter.mjs and render/filament/: no three, importer, Scene Manager, node: module or file outside the engine, names no THREE or Three.js object handle, and fetches nothing": (read) => {
        const files = filesIn("render/filament");
        if (!files.length) return ["render/filament/: missing"];
        return files.flatMap((f) => {
            const text = read(f);
            const badImports = specifiersOf(text).map((s) => [s, target(f, s)])
                .filter(([s, t]) => !(s.startsWith(".") && (
                    t.startsWith("core/") ||
                    t === "scene/scene.mjs" ||
                    t === "scene/check.mjs" ||
                    t === "render-adapter/render-adapter.mjs" ||
                    t.startsWith("render/filament/")
                )))
                .map(([s]) => `${f}: imports ${s}`);
            const badLines = lines(text).filter(({ line }) => !/^\s*\/\//.test(line)
                && (/\bTHREE\b/.test(line) || SOLVER_HANDLE.test(line) || /\bfetch\s*\(|XMLHttpRequest|\bWebSocket\b/.test(line)))
                .map(({ n, line }) => `${f}:${n}: ${line.trim().slice(0, 100)}`);
            return [...badImports, ...badLines];
        });
    },
    "49 zero filament imports or Filament adapter symbols outside render/filament/ and render-adapter/registry.mjs": (read) => {
        const allowed = new Set(["render-adapter/registry.mjs", "src/engine-boundary-check.mjs", "src/filament-parity-kit-check.mjs"]);
        const candidates = [
            ...engineFiles().filter((f) => !f.startsWith("render/filament/") && !allowed.has(f)),
            ...toolFiles(),
            ...codeFiles().filter((f) => !allowed.has(f) && !f.startsWith("tools/renderer/")),
        ];
        const filSymbol = /\b(?:FilamentRenderAdapter|createFilamentSceneView|createCleanRoomFilamentAbi)\b|\bFilament\s*\.\s*(?:Engine|EntityManager|VertexBuffer|IndexBuffer|SkinningBuffer|MorphTargetBuffer|Texture|IndirectLight|Skybox|RenderTarget)\b/;
        return candidates.flatMap((f) => {
            const text = read(f);
            const badImports = specifiersOf(text).filter((s) => {
                const t = f.startsWith("web/") || codeFileSet?.has(f)
                    ? (s.startsWith(".") ? relative(CODE, resolve(CODE, dirname(f), s)).split("\\").join("/") : s)
                    : target(f, s);
                return s === "filament" || /(^|\/)render\/filament(\/|$)/.test(s) || /(^|\/)render\/filament(\/|$)/.test(t);
            }).map((s) => `${f}: imports ${s}`);
            const badLines = lines(text).filter(({ line }) => !/^\s*\/\//.test(line) && filSymbol.test(line))
                .map(({ n, line }) => `${f}:${n}: ${line.trim().slice(0, 100)}`);
            return [...badImports, ...badLines];
        });
    },
    // M4 Outside Worlds & Compressed glTF Admission (OUTSIDE-WORLDS-AND-COMPRESSED-GLTF-V0.md)
    "50 no engine file outside assets/ calls fetch, XMLHttpRequest or WebSocket": (read) => {
        const NET_CALL = /\bfetch\s*\(|\bXMLHttpRequest\b|\bnew\s+WebSocket\s*\(/;
        return engineFiles().filter((f) => !f.startsWith("assets/")).flatMap((f) =>
            lines(read(f))
                .filter(({ line }) => !/^\s*\/\//.test(line) && NET_CALL.test(line))
                .map(({ n, line }) => `${f}:${n}: ${line.trim().slice(0, 100)}`));
    },
    "51 no web/ or renderer file imports or calls internal glTF or X3D parser primitives directly": (read) => {
        const INTERNAL_IMPORT = /(^|\/)import\/(?:gltf\/(?:read|decoder-|decoders\/)|x3d\/(?:xml-document|vrml-document|outside-to-scene))/;
        const INTERNAL_CALL = /\b(?:readContainer|gltfToLayer|parseX3dXmlDocument|parseClassicVrmlDocument|outsideDocumentToLayer)\s*\(/;
        const targets = [
            ...rendererFiles(),
            ...codeFiles().filter((f) => f.startsWith("web/") && !f.startsWith(MOVER_FROZEN_TREE)),
        ];
        return targets.flatMap((f) => {
            const text = read(f);
            const badImports = specifiersOf(text)
                .filter((s) => INTERNAL_IMPORT.test(s) || INTERNAL_IMPORT.test(target(f, s)))
                .map((s) => `${f}: imports ${s}`);
            const badCalls = lines(text)
                .filter(({ line }) => !/^\s*\/\//.test(line) && INTERNAL_CALL.test(line))
                .map(({ n, line }) => `${f}:${n}: ${line.trim().slice(0, 100)}`);
            return [...badImports, ...badCalls];
        });
    },
    "52 compressed glTF decoders live only under import/gltf/decoders/ with zero remote CDN URLs, libktx or Three.js loader imports": (read) => {
        const requiredBundles = [
            "import/gltf/decoders/draco/draco-codec.mjs",
            "import/gltf/decoders/meshopt/meshopt-codec.mjs",
            "import/gltf/decoders/basisu/basisu-codec.mjs",
        ];
        const missing = requiredBundles.filter((f) => !existsSync(join(ENGINE, f))).map((f) => `${f}: missing`);
        const FORBIDDEN_SPEC = /(?:DRACOLoader|KTX2Loader|GLTFLoader|MeshoptDecoder)|^https?:\/\//;
        const FORBIDDEN_LINE = /https?:\/\/[^\s"']*(?:gstatic|jsdelivr|unpkg|cdnjs|draco|basis|ktx|meshopt)|\b(?:libktx|etcdec)\b|KTX-Software/i;
        const badImports = [...filesIn("import"), ...filesIn("assets")].flatMap((f) =>
            specifiersOf(read(f)).filter((s) => FORBIDDEN_SPEC.test(s)).map((s) => `${f}: imports ${s}`));
        const badLines = filesIn("import/gltf").flatMap((f) =>
            lines(read(f))
                .filter(({ line }) => !/^\s*\/\//.test(line) && FORBIDDEN_LINE.test(line))
                .map(({ n, line }) => `${f}:${n}: ${line.trim().slice(0, 100)}`));
        return [...missing, ...badImports, ...badLines];
    },
    "53 assets/ imports only assets/, core/ and scene/check.mjs (no Three.js, renderer, importer, node: module or file outside the engine)": (read) => {
        const requiredAssets = ["assets/admission-gatekeeper.mjs", "assets/cas-store.mjs"];
        const missing = requiredAssets.filter((f) => !existsSync(join(ENGINE, f))).map((f) => `${f}: missing`);
        const ALLOWED = /^(assets|core)\/|^scene\/check\.mjs$/;
        const bad = filesIn("assets").flatMap((f) =>
            specifiersOf(read(f))
                .map((s) => [s, target(f, s)])
                .filter(([s, t]) => !s.startsWith(".") || t.startsWith("..") || !ALLOWED.test(t))
                .map(([s]) => `${f}: imports ${s}`));
        return [...missing, ...bad];
    },
    // Input intent routing & portable avatar expressions (INPUT-AND-EXPRESSION-CONTRACTS-V0)
    "54 scene/ and process/bodies/ never import interaction/intent-router.mjs or input/ (and process/bodies/ imports nothing from interaction/) and never reference DOM, WebXR or input-device globals": (read) => {
        const targets = [...filesIn("scene"), ...filesIn(BODIES_DIR)];
        return targets.flatMap((f) => {
            const text = read(f);
            const badImports = specifiersOf(text).map((s) => [s, target(f, s)])
                .filter(([, t]) => t === INTENT_ROUTER_FILE || t.startsWith("input/") || (f.startsWith(`${BODIES_DIR}/`) && t.startsWith("interaction/")))
                .map(([s]) => `${f}: imports ${s}`);
            const badLines = lines(text).filter(({ line }) => !/^\s*\/\//.test(line) && INPUT_DEVICE_GLOBAL.test(line))
                .map(({ n, line }) => `${f}:${n}: ${line.trim().slice(0, 100)}`);
            return [...badImports, ...badLines];
        });
    },
    "55 interaction/intent-router.mjs imports only core/ and scene/, names no THREE or Three.js handle, calls no DOM, WebXR, clock, random or network global, and keeps no mutable module-level state": (read) => {
        if (!existsSync(join(ENGINE, INTENT_ROUTER_FILE))) return [`${INTENT_ROUTER_FILE}: missing`];
        const text = read(INTENT_ROUTER_FILE);
        const badImports = specifiersOf(text).map((s) => [s, target(INTENT_ROUTER_FILE, s)])
            .filter(([s, t]) => !(s.startsWith(".") && (t.startsWith("core/") || t.startsWith("scene/"))))
            .map(([s]) => `${INTENT_ROUTER_FILE}: imports ${s}`);
        const badLines = lines(text).filter(({ line }) => !/^\s*\/\//.test(line)
            && (/\bTHREE\b/.test(line) || SOLVER_HANDLE.test(line) || SOLVER_GLOBAL.test(line) || INPUT_DEVICE_GLOBAL.test(line)
                || (MODULE_STATE.test(line) && !/=\s*(?:Object\.freeze|deepFreeze)\(/.test(line))))
            .map(({ n, line }) => `${INTENT_ROUTER_FILE}:${n}: ${line.trim().slice(0, 100)}`);
        return [...badImports, ...badLines];
    },
    "56 the input intent router and portable expression solver exist once: only interaction/intent-router.mjs defines createIntentRouter or validateInputIntentFrame, and only animation/solvers/expression-solver.mjs defines createExpressionSolver, compileExpressionProfileFromOuterMesh, textToVisemeTimeline or validateAvatarExpressionDoc": (read) => {
        const missing = Object.entries(INPUT_EXPR_ONCE)
            .filter(([name, f]) => !existsSync(join(ENGINE, f)) || !definesOf(read(f)).has(name))
            .map(([name, f]) => `${f}: does not define ${name}`);
        const allCandidates = [...engineFiles(), ...toolFiles(), ...codeFiles().filter((f) => f !== "src/engine-boundary-check.mjs")];
        const duplicates = allCandidates.flatMap((f) => {
            const text = read(f), defs = definesOf(text), cls = classesOf(text);
            const defined = Object.entries(INPUT_EXPR_ONCE)
                .filter(([name, home]) => f !== home && (defs.has(name) || cls.has(name)))
                .map(([name]) => name);
            return defined.length ? [`${f}: defines ${defined.join(", ")}`] : [];
        });
        return [...missing, ...duplicates];
    },
    // M5 Scene Logic & Spatial Audio (SCENE-LOGIC-AND-AUDIO-CONTRACTS-V0)
    "57 logic/ imports no renderer, three, import, audio, or node modules, uses zero eval/Function/network/timer globals, and writes Scene state strictly via createLayerWriter": (read) => {
        const files = filesIn("logic");
        if (!files.length) return ["logic/: missing"];
        return files.flatMap((f) => {
            const clean = stripComments(read(f));
            const badImports = specifiersOf(clean).map((s) => [s, target(f, s)])
                .filter(([s, t]) => !s.startsWith(".") || t.startsWith("..") || LOGIC_FORBIDDEN_TARGETS.test(t))
                .map(([s]) => `${f}: imports ${s}`);
            const badLines = lines(clean).flatMap(({ n, line }) => LOGIC_FORBIDDEN_PATTERNS
                .filter(({ re }) => re.test(line))
                .map(({ label }) => `${f}:${n}: uses forbidden ${label}`));
            return [...badImports, ...badLines];
        });
    },
    "58 audio/ imports no renderer, three, import, logic, or node modules, holds zero THREE audio/DOM media element constructors or tags, and calls zero fetch/XHR/WebSocket": (read) => {
        const files = filesIn("audio");
        if (!files.length) return ["audio/: missing"];
        return files.flatMap((f) => {
            const clean = stripComments(read(f));
            const badImports = specifiersOf(clean).map((s) => [s, target(f, s)])
                .filter(([s, t]) => !s.startsWith(".") || t.startsWith("..") || AUDIO_FORBIDDEN_TARGETS.test(t))
                .map(([s]) => `${f}: imports ${s}`);
            const badLines = lines(clean).flatMap(({ n, line }) => AUDIO_FORBIDDEN_PATTERNS
                .filter(({ re }) => re.test(line))
                .map(({ label }) => `${f}:${n}: uses forbidden ${label}`));
            return [...badImports, ...badLines];
        });
    },
    // Geospatial Earth CRS, Pre-Fetch URI Resolver & World Model Layers (Plan #15)
    "59 uri-resolver/1 stays strictly offline pre-fetch (no fetch/WS/XHR, no raw binary payload reads, allowed imports only, no DID/SpatialDDS logic in manager.mjs)": (read) => {
        if (!existsSync(join(ENGINE, URI_RESOLVER_FILE))) return [`${URI_RESOLVER_FILE}: missing`];
        const src = read(URI_RESOLVER_FILE);
        const clean = stripComments(src);
        const crossings = [];
        for (const s of specifiersOf(clean)) {
            const t = target(URI_RESOLVER_FILE, s);
            if (!s.startsWith(".") || t.startsWith("..") || !(t.startsWith("assets/") || t.startsWith("core/") || t === "scene/check.mjs")) {
                crossings.push(`${URI_RESOLVER_FILE}: forbidden import ${s}`);
            }
        }
        for (const { n, line } of lines(clean)) {
            if (WAVE4_NET_GLOBAL.test(line)) crossings.push(`${URI_RESOLVER_FILE}:${n}: calls network primitive (${line.trim().slice(0, 80)})`);
            if (WAVE4_DOM_WEBXR_GLOBAL.test(line)) crossings.push(`${URI_RESOLVER_FILE}:${n}: references DOM/WebXR global`);
        }
        if (!src.includes("resolverFetchedRawContent: false")) crossings.push(`${URI_RESOLVER_FILE}: missing resolverFetchedRawContent: false invariant`);
        if (!src.includes('"asset-admission/1"')) crossings.push(`${URI_RESOLVER_FILE}: missing asset-admission/1 handoff target`);
        for (const { n, line } of codeLines(read(MANAGER))) {
            if (/\b(?:did:|spatialdds:\/\/)/.test(line)) crossings.push(`${MANAGER}:${n}: direct DID/SpatialDDS parsing belongs only in ${URI_RESOLVER_FILE}`);
        }
        return crossings;
    },
    "60 earth-crs/1 keeps WGS-84/ECEF/EUS/RTC math strictly float64 on CPU with zero Float32/Math.fround, renderer, Three.js, DOM, clock, or network coupling": (read) => {
        if (!existsSync(join(ENGINE, EARTH_CRS_FILE))) return [`${EARTH_CRS_FILE}: missing`];
        const src = read(EARTH_CRS_FILE);
        const clean = stripComments(src);
        const crossings = [];
        for (const s of specifiersOf(clean)) {
            const t = target(EARTH_CRS_FILE, s);
            if (!s.startsWith(".") || t.startsWith("..") || !(t.startsWith("core/") || t.startsWith("scene/"))) {
                crossings.push(`${EARTH_CRS_FILE}: forbidden import ${s}`);
            }
        }
        for (const { n, line } of lines(clean)) {
            if (FLOAT32_CONSTRUCT.test(line)) crossings.push(`${EARTH_CRS_FILE}:${n}: forbidden float32 precision truncation (${line.trim().slice(0, 80)})`);
            if (WAVE4_NET_GLOBAL.test(line)) crossings.push(`${EARTH_CRS_FILE}:${n}: calls network global`);
            if (WAVE4_DOM_WEBXR_GLOBAL.test(line)) crossings.push(`${EARTH_CRS_FILE}:${n}: references DOM/WebXR global`);
            if (WAVE4_CLOCK_RANDOM_GLOBAL.test(line)) crossings.push(`${EARTH_CRS_FILE}:${n}: calls clock/random global`);
            if (/\bTHREE\b/.test(line)) crossings.push(`${EARTH_CRS_FILE}:${n}: references THREE`);
        }
        const exported = exportsOf(src);
        if (!exported.has("WGS84") || !exported.has("ROTATION_CONVENTION")) crossings.push(`${EARTH_CRS_FILE}: must export WGS84 and ROTATION_CONVENTION`);
        for (const f of rendererFiles()) {
            for (const s of specifiersOf(stripComments(read(f)))) {
                if (target(f, s) === EARTH_CRS_FILE) {
                    crossings.push(`${f}: must read RTC frames via scene/scene.mjs instead of importing ${EARTH_CRS_FILE}`);
                }
            }
        }
        return crossings;
    },
    "61 world-model-layer/1 enforces read-only semantic overlay invariants and retain-inactive-orphan lifecycle with zero foreign layer/entity mutations": (read) => {
        if (!existsSync(join(ENGINE, WML_FILE))) return [`${WML_FILE}: missing`];
        const src = read(WML_FILE);
        const clean = stripComments(src);
        const crossings = [];
        for (const s of specifiersOf(clean)) {
            const t = target(WML_FILE, s);
            if (!s.startsWith(".") || t.startsWith("..") || !(t.startsWith("core/") || t.startsWith("scene/"))) {
                crossings.push(`${WML_FILE}: forbidden import ${s}`);
            }
        }
        for (const { n, line } of lines(clean)) {
            if (WML_FOREIGN_MUTATOR.test(line)) crossings.push(`${WML_FILE}:${n}: forbidden foreign target mutation (${line.trim().slice(0, 80)})`);
            if (WAVE4_NET_GLOBAL.test(line)) crossings.push(`${WML_FILE}:${n}: calls network global`);
            if (WAVE4_DOM_WEBXR_GLOBAL.test(line)) crossings.push(`${WML_FILE}:${n}: references DOM/WebXR global`);
            if (/\bTHREE\b/.test(line)) crossings.push(`${WML_FILE}:${n}: references THREE`);
        }
        if (!src.includes('"retain-inactive-orphan"') || !src.includes("readOnlyTargetLayers: true")) {
            crossings.push(`${WML_FILE}: must enforce retain-inactive-orphan and readOnlyTargetLayers: true`);
        }
        return crossings;
    },
    // Multi-Visitor Live Presence Synchronization (PRESENCE-SYNC-CONTRACT-V0)
    "62 ENGINE/net/ purity: imports only core/math.mjs and net/* with zero renderer, DOM, WebSocket, BroadcastChannel, WebRTC, fetch, or web imports/globals": (read) => {
        const files = filesIn("net");
        if (!files.length) return ["net/: missing"];
        return files.flatMap((f) => {
            const clean = stripComments(read(f));
            const badImports = specifiersOf(clean).map((s) => [s, target(f, s)])
                .filter(([s, t]) => !s.startsWith(".") || t.startsWith("..") || (!t.startsWith("net/") && t !== "core/math.mjs"))
                .map(([s]) => `${f}: imports ${s}`);
            const badLines = lines(clean)
                .filter(({ line }) => NET_FORBIDDEN_GLOBAL.test(line))
                .map(({ n, line }) => `${f}:${n}: forbidden DOM/network/renderer global (${line.trim().slice(0, 80)})`);
            return [...badImports, ...badLines];
        });
    },
    "63 zero live BroadcastChannel leak: live presence modules never reference or instantiate BroadcastChannel outside an explicit sessionMode === 'local-preview' guard": (read) => {
        const targets = [PRESENCE_TRANSPORT_FILE, PRESENCE_REDUCER_FILE, ...filesIn("net")];
        const crossings = [];
        for (const f of targets) {
            const cleanLines = stripComments(read(f)).split("\n");
            for (let i = 0; i < cleanLines.length; i += 1) {
                if (!BROADCAST_CHANNEL_REF.test(cleanLines[i])) continue;
                const block = cleanLines.slice(Math.max(0, i - 8), i + 1).join("\n");
                if (!/sessionMode\s*===\s*["']local-preview["']/.test(block)) {
                    crossings.push(`${f}:${i + 1}: BroadcastChannel referenced outside explicit sessionMode === 'local-preview' guard`);
                }
            }
        }
        return crossings;
    },
    "64 visitors-layer-only presence writes: live presence scene sync targets strictly layer 'visitors' owned by app:visitors": (read) => {
        const crossings = [];
        const netClient = stripComments(read(PRESENCE_CLIENT_FILE));
        const peerPres = stripComments(read(PEER_AVATAR_PRES_FILE));
        const syncIdx = peerPres.indexOf("export function createVisitorsLayerPeerSync");
        if (syncIdx < 0) {
            crossings.push(`${PEER_AVATAR_PRES_FILE}: missing createVisitorsLayerPeerSync`);
        } else {
            const syncSection = peerPres.slice(syncIdx);
            const forbiddenTargets = /createLayerWriter\s*\(\s*[^,]+,\s*["'](?:world|extensions|overlay|debug)["']|scene\.(?:addLayer|removeLayer|addEntity|removeEntity|write|writePose|writeGeometry)\s*\([^)]*["'](?:world|extensions|overlay|debug)["']/;
            if (forbiddenTargets.test(syncSection)) crossings.push(`${PEER_AVATAR_PRES_FILE}: presence visitors sync referenced non-visitors layer`);
            if (!/VISITORS_LAYER_NAME\s*=\s*["']visitors["']/.test(peerPres) || !/writerId:\s*["']app:visitors["']/.test(peerPres)) {
                crossings.push(`${PEER_AVATAR_PRES_FILE}: visitors layer owner app:visitors not enforced`);
            }
        }
        if (!/targetLayer:\s*["']visitors["']/.test(netClient) || /targetLayer:\s*["'](?:world|extensions|overlay|debug)["']/.test(netClient)) {
            crossings.push(`${PRESENCE_CLIENT_FILE}: presence-client emitted non-visitors targetLayer`);
        }
        return crossings;
    },
    "65 zero viewer-pose or ENGINE/net/ export to extensions: extension mounts and extension-host never import net/ or read presence pose buffers": (read) => {
        const extFiles = codeFiles().filter((f) => /^web\/wow-extension-.*\.m?js$/.test(f) || f.startsWith("runtime/extension-host/"));
        const crossings = [];
        for (const f of extFiles) {
            const clean = stripComments(read(f));
            for (const s of specifiersOf(clean)) {
                if (/(^|\/)scene-core\/public\/net(\/|$)/.test(s)) crossings.push(`${f}: imports ${s}`);
            }
            for (const { n, line } of lines(clean)) {
                if (EXT_PRESENCE_FORBIDDEN.test(line)) crossings.push(`${f}:${n}: extension module accessed ENGINE/net or presence pose buffers`);
            }
        }
        return crossings;
    },
    // Quiet discovery packet 3, part B: glances and panels in the world (QD-3B approved rules, renumbered 66-69 after Wave-4 1-65)
    "66 the extension mount builds no Three.js object: web/wow-extension-mount.mjs uses no THREE member or constructor and imports no marker or label builder": (read) => {
        const EXT_MOUNT = "web/wow-extension-mount.mjs";
        const codeLines = (text) => lines(text).filter(({ line }) => {
            const t = line.trim();
            return t && !t.startsWith("//") && !t.startsWith("*") && !t.startsWith("/*");
        });
        return codeLines(read(EXT_MOUNT)).filter(({ line }) => /\bTHREE\s*\.|\bnew\s+THREE\b/.test(line)
            || (/^\s*import\b/.test(line) && /\b(makeExtensionMarker|createUnavailableAssetPlaceholder|drawLabelCanvas)\b/.test(line)))
            .map(({ n, line }) => `${EXT_MOUNT}:${n}: ${line.trim().slice(0, 100)}`);
    },
    "67 the extension mount writes only its own layer: web/wow-extension-world-entities.mjs targets only its layer, and mount and world-panel call no Scene writer": (read) => {
        const EXT_MOUNT = "web/wow-extension-mount.mjs";
        const EXT_ENTITIES = "web/wow-extension-world-entities.mjs";
        const EXT_WORLD_PANEL = "web/wow-extension-world-panel.mjs";
        const codeLines = (text) => lines(text).filter(({ line }) => {
            const t = line.trim();
            return t && !t.startsWith("//") && !t.startsWith("*") && !t.startsWith("/*");
        });
        const ent = read(EXT_ENTITIES);
        const badEnt = codeLines(ent).filter(({ line }) => /\bscene\.(add|write|remove)\w*\s*\(/.test(line)).filter(({ line }) =>
            [...line.matchAll(/\bscene\.(\w+)\s*\(([^)]*)/g)].some(([, fn, args]) => {
                const a = args.trim();
                if (["addEntity", "addAsset", "removeAsset", "writeImage"].includes(fn)) return !/^layer\s*,/.test(a);
                if (["write", "removeEntity"].includes(fn)) return !/^ref\s*\(/.test(a);
                if (fn === "removeLayer") return !/^layer\s*$/.test(a);
                if (fn === "addLayer") return !/\{\s*name:\s*layer\s*\}/.test(ent);
                return true;
            })).map(({ n, line }) => `${EXT_ENTITIES}:${n}: ${line.trim().slice(0, 100)}`);
        const badOther = [EXT_MOUNT, EXT_WORLD_PANEL].flatMap((f) => codeLines(read(f))
            .filter(({ line }) => /\bscene\.(add|write|remove)\w*\s*\(/.test(line))
            .map(({ n, line }) => `${f}:${n}: ${line.trim().slice(0, 100)}`));
        return [...badEnt, ...badOther];
    },
    "68 the extension files read no viewer pose and call no renderer: mount, world-entities and world-panel name no camera, syncScene or pick": (read) => {
        const EXT_WORLD_FILES = ["web/wow-extension-mount.mjs", "web/wow-extension-world-entities.mjs", "web/wow-extension-world-panel.mjs"];
        return EXT_WORLD_FILES.flatMap((f) => lines(read(f))
            .filter(({ line }) => /\bsyncScene\s*\(|\.\s*pick\s*\(|\bcamera\b/i.test(line))
            .map(({ n, line }) => `${f}:${n}: ${line.trim().slice(0, 100)}`));
    },
    "69 the world card's picture is a data: URL only: web/wow-extension-world-panel.mjs uses no Blob or createObjectURL": (read) => {
        const EXT_WORLD_PANEL = "web/wow-extension-world-panel.mjs";
        const codeLines = (text) => lines(text).filter(({ line }) => {
            const t = line.trim();
            return t && !t.startsWith("//") && !t.startsWith("*") && !t.startsWith("/*");
        });
        return codeLines(read(EXT_WORLD_PANEL))
            .filter(({ line }) => /\bcreateObjectURL\s*\(|\bBlob\s*\(/.test(line))
            .map(({ n, line }) => `${EXT_WORLD_PANEL}:${n}: ${line.trim().slice(0, 100)}`);
    },
    "70 the glasses fit takes the arm width from the item file and solves the arms against the face's own mesh only: process/items/placement.mjs's faceFit scales by face.arm.inner_half_m and calls solve only on the own mesh's triangles": (read) => {
        const text = read(FACE_FIT_FILE), start = text.indexOf("export function faceFit(");
        if (start < 0) return [`${FACE_FIT_FILE}: no faceFit`];
        const end = text.indexOf("\n}\n", start);
        const body = lines(text.slice(start, end < 0 ? undefined : end)).filter(({ line }) => !line.trim().startsWith("//"));
        const at = (n) => `${FACE_FIT_FILE}:${lines(text.slice(0, start)).length + n - 1}`;
        const crossings = [];
        if (!body.some(({ line }) => /\/\s*face\.arm\.inner_half_m\b/.test(line))) crossings.push(`${FACE_FIT_FILE}: faceFit does not divide by the item file's face.arm.inner_half_m`);
        for (const { n, line } of body) {
            for (const call of line.matchAll(/\bsolve\s*\(([^;]*)/g)) if (!/\bown\b/.test(call[1])) crossings.push(`${at(n)}: solve on triangles that are not the own mesh's: ${line.trim().slice(0, 100)}`);
            if (/max_scale_x\b[^;]*[<>]|[<>][^;]*max_scale_x\b/.test(line)) crossings.push(`${at(n)}: a max_scale_x fallback: ${line.trim().slice(0, 100)}`);
        }
        return crossings;
    },
    "71 a WebP texture stays bytes until the renderer: no file under import/ decodes an image, and the Three.js and Filament scene views decode an image only from its own mimeType": (read) => {
        const code = (f) => lines(read(f)).filter(({ line }) => line.trim() && !line.trim().startsWith("//") && !line.trim().startsWith("*"));
        const decoders = filesIn("import").flatMap((f) => code(f)
            .filter(({ line }) => /\bcreateImageBitmap\s*\(|\bImageDecoder\b|\bOffscreenCanvas\b|\bnew\s+Image\s*\(|\bdecodeWebP\b/.test(line))
            .map(({ n, line }) => `${f}:${n}: decodes an image: ${line.trim().slice(0, 100)}`));
        const fixedType = IMAGE_DECODING_VIEWS.flatMap((f) => code(f)
            .filter(({ line }) => /\bnew\s+Blob\s*\(\s*\[\s*image\.bytes\s*\]/.test(line) && !/type:\s*image\.mimeType\b/.test(line))
            .map(({ n, line }) => `${f}:${n}: decodes image bytes without their own mimeType: ${line.trim().slice(0, 100)}`));
        return [...decoders, ...fixedType];
    },
    "72 application code loads engine files beside #scene-manager or #scene-description only as BESIDE_ALLOWED lists them": (read) => {
        const files = besideFiles();
        return [
            ...files.flatMap((f) => {
                const { paths, unreadable } = engineBeside(read(f)), allowed = BESIDE_ALLOWED[f] ?? [];
                return [...paths.filter((t) => !allowed.includes(t)).map((t) => `${f}: loads ${t} beside the Scene Manager; it is not on its list`),
                    ...allowed.filter((t) => !paths.includes(t)).map((t) => `${f}: no longer loads ${t}; take it off its list`),
                    ...unreadable.map((p) => `${f}: loads an engine file by a path this check cannot read: ${p.slice(0, 80)}`)];
            }),
            ...Object.keys(BESIDE_ALLOWED).filter((f) => !files.includes(f)).map((f) => `${f}: missing; take it off the list`),
        ];
    },
    "73 of Interaction and Physics, scene/ imports only interaction/sensors.mjs and physics/bullet/soft-body.mjs, and only from scene/manager.mjs": (read) => filesIn("scene").flatMap((f) =>
        specifiersOf(read(f)).map((s) => target(f, s)).filter((t) => /^(interaction|physics)\//.test(t) && !(f === MANAGER && MANAGER_SYSTEMS.includes(t)))
            .map((t) => `${f}: imports ${t}`)),
    "74 scene/ imports nothing of process/": (read) => filesIn("scene").flatMap((f) =>
        specifiersOf(read(f)).map((s) => target(f, s)).filter((t) => t.startsWith(`${PROCESS}/`)).map((t) => `${f}: imports ${t}`)),
    "75 the portal preview opens its Scenes through the Scene Manager: web/neutral-portal-preview.mjs makes no Scene, adds no layer and calls no importer": (read) => [
        ...codeLines(read(PORTAL_PREVIEW)).filter(({ line }) => /\bcreateScene\b|\.addLayer\s*\(|\.import\s*\(/.test(line)).map(({ n, line }) => `${PORTAL_PREVIEW}:${n}: ${line.trim().slice(0, 100)}`),
        ...(/\bopenPreviewScene\s*\(/.test(stripComments(read(PORTAL_PREVIEW))) ? [] : [`${PORTAL_PREVIEW}: does not call openPreviewScene`]),
    ],
    "76 import/wow/ imports only import/wow/, core/ and scene/check.mjs": (read) => filesIn(WOW_IMPORTER).flatMap((f) => specifiersOf(read(f))
        .map((s) => [s, target(f, s)]).filter(([s, t]) => !s.startsWith(".") || !(/^(import\/wow|core)\//.test(t) || t === "scene/check.mjs")).map(([s]) => `${f}: imports ${s}`)),
    "77 x3d/ holds no renderer code: x3d/own-x3d-render-adapter.mjs is a one-line forward to render/three/": (read) => {
        const text = read(ADAPTER_FORWARD);
        return forwardsTo(text, ADAPTER_FILE) ? [] : [`${ADAPTER_FORWARD}: holds code; the adapter is ${ADAPTER_FILE}`];
    },
};

const RULE_10 = Object.keys(RULES).find((r) => r.startsWith("10 ")), RULE_11 = Object.keys(RULES).find((r) => r.startsWith("11 ")), RULE_12 = Object.keys(RULES).find((r) => r.startsWith("12 "));
const [RULE_13, RULE_14, RULE_15, RULE_16] = ["13 ", "14 ", "15 ", "16 "].map((n) => Object.keys(RULES).find((r) => r.startsWith(n)));
const [RULE_17, RULE_18, RULE_19, RULE_20, RULE_21] = ["17 ", "18 ", "19 ", "20 ", "21 "].map((n) => Object.keys(RULES).find((r) => r.startsWith(n)));
const [RULE_22, RULE_23, RULE_24, RULE_25] = ["22 ", "23 ", "24 ", "25 "].map((n) => Object.keys(RULES).find((r) => r.startsWith(n)));
const RULE_26 = Object.keys(RULES).find((r) => r.startsWith("26 "));
const RULE_5 = Object.keys(RULES).find((r) => r.startsWith("5 ")), RULE_31 = Object.keys(RULES).find((r) => r.startsWith("31 "));
const RULE_72 = Object.keys(RULES).find((r) => r.startsWith("72 "));
const RULE_73 = Object.keys(RULES).find((r) => r.startsWith("73 "));
const RULE_74 = Object.keys(RULES).find((r) => r.startsWith("74 "));
const RULE_75 = Object.keys(RULES).find((r) => r.startsWith("75 "));
const RULE_76 = Object.keys(RULES).find((r) => r.startsWith("76 "));
const RULE_77 = Object.keys(RULES).find((r) => r.startsWith("77 "));
const RULE_32 = Object.keys(RULES).find((r) => r.startsWith("32 "));
const [RULE_33, RULE_34] = ["33 ", "34 "].map((n) => Object.keys(RULES).find((r) => r.startsWith(n)));
const [RULE_35, RULE_36, RULE_37] = ["35 ", "36 ", "37 "].map((n) => Object.keys(RULES).find((r) => r.startsWith(n)));
const [RULE_38, RULE_39, RULE_40] = ["38 ", "39 ", "40 "].map((n) => Object.keys(RULES).find((r) => r.startsWith(n)));
const [RULE_41, RULE_42, RULE_43, RULE_44] = ["41 ", "42 ", "43 ", "44 "].map((n) => Object.keys(RULES).find((r) => r.startsWith(n)));
const [RULE_45, RULE_46, RULE_47] = ["45 ", "46 ", "47 "].map((n) => Object.keys(RULES).find((r) => r.startsWith(n)));
const [RULE_48, RULE_49] = ["48 ", "49 "].map((n) => Object.keys(RULES).find((r) => r.startsWith(n)));
const [RULE_50, RULE_51, RULE_52, RULE_53] = ["50 ", "51 ", "52 ", "53 "].map((n) => Object.keys(RULES).find((r) => r.startsWith(n)));
const [RULE_54, RULE_55, RULE_56] = ["54 ", "55 ", "56 "].map((n) => Object.keys(RULES).find((r) => r.startsWith(n)));
const [RULE_57, RULE_58] = ["57 ", "58 "].map((n) => Object.keys(RULES).find((r) => r.startsWith(n)));
const [RULE_59, RULE_60, RULE_61] = ["59 ", "60 ", "61 "].map((n) => Object.keys(RULES).find((r) => r.startsWith(n)));
const [RULE_62, RULE_63, RULE_64, RULE_65] = ["62 ", "63 ", "64 ", "65 "].map((n) => Object.keys(RULES).find((r) => r.startsWith(n)));
const [RULE_66, RULE_67, RULE_68, RULE_69] = ["66 ", "67 ", "68 ", "69 "].map((n) => Object.keys(RULES).find((r) => r.startsWith(n)));
const [RULE_70, RULE_71] = ["70 ", "71 "].map((n) => Object.keys(RULES).find((r) => r.startsWith(n)));
const swap = (file, find, replace) => {
    const text = readFileSync(join(ENGINE, file), "utf8");
    if (text.split(find).length !== 2) throw new Error(`a planted fault no longer applies: ${file}: ${find.slice(0, 80)}`);
    return { [file]: text.replace(find, () => replace) };
};
const [RULE_27, RULE_28, RULE_29, RULE_30] = ["27 ", "28 ", "29 ", "30 "].map((n) => Object.keys(RULES).find((r) => r.startsWith(n)));
const results = Object.entries(RULES).map(([rule, check]) => ({ rule, crossings: check(reader({})) }));
const broken = results.filter((r) => r.crossings.length);

// One planted fault per rule: a file's text changed in memory; the rule must report a crossing.
const append = (file, text) => ({ [file]: `${readFileSync(join(ENGINE, file), "utf8")}\n${text}\n` });
const FAULTS = rootAt > 0 ? [] : [
    { rule: "1 importers name no Three.js", edit: append("import/x3d/to-scene.mjs", "// three") },
    { rule: "2 no renderer file imports an importer or the Scene Manager", edit: append("render/three/scene-view.mjs", 'import { gltfImporter } from "../../import/gltf/to-scene.mjs";') },
    { rule: "3 render-adapter/ has no loadDocument", edit: append("render-adapter/three-render-adapter.mjs", "function loadDocument() {}") },
    { rule: "4 no renderer file has a document method", edit: append("render/three/own-x3d-render-adapter.mjs", "const pickRay = null;") },
    { rule: "5 importers import no Three.js and no renderer file", edit: append("import/gltf/read.mjs", 'import { createSceneView } from "../../render/three/scene-view.mjs";') },
    { rule: "6 scene/manager.mjs names no format and imports no importer", edit: append(MANAGER, 'const preferred = "gltf";') },
    { rule: "7 the Scene, Interaction and Physics import no renderer file", edit: append("interaction/sensors.mjs", 'import { createSceneView } from "../render/three/scene-view.mjs";') },
    { rule: "7 the Scene, Interaction and Physics import no renderer file", edit: append("core/math.mjs", 'export * from "../render-adapter/spatial-math.mjs";') },
    { rule: "8 on the document route only the Renderer calls bindSkin, setSkinPose or disposeSkin", edit: { [CONTROLLER]: readFileSync(join(CODE, CONTROLLER), "utf8")
        .replace(ROUTE_BLOCK[1], `adapter.setSkinPose(binding, pose);\n  ${ROUTE_BLOCK[1]}`) } },
    { rule: "9 no engine file imports the garment processor", edit: append("scene/scene.mjs", 'import { loadSkinned } from "../../../../fitting/garments/skinned.mjs";') },
    { rule: RULE_10, edit: append("process/rig/rig.mjs", 'import { createSceneView } from "../../render/three/scene-view.mjs";') },
    { rule: RULE_10, edit: append("process/rig/roles.mjs", 'const manager = await import("../../scene/manager.mjs");') },
    { rule: RULE_10, edit: append("process/rig/rig.mjs", 'import { gltfImporter } from "../../import/gltf/to-scene.mjs";') },
    { rule: RULE_10, edit: append("process/rig/rig.mjs", 'import { fitHold } from "../../../../../web/avatar/runtime/fitting/holds.mjs";') },
    { rule: RULE_11, edit: { "web/avatar/runtime/fitting/rig.mjs": readFileSync(join(ENGINE, "process/rig/rig.mjs"), "utf8") } },
    { rule: RULE_11, edit: { "scene/check.mjs": `${readFileSync(join(ENGINE, "scene/check.mjs"), "utf8")}\n${readFileSync(join(ENGINE, "process/rig/roles.mjs"), "utf8")}` } },
    { rule: RULE_11, edit: { "web/avatar/actionforge-avatar.mjs": `${readFileSync(join(CODE, "web/avatar/actionforge-avatar.mjs"), "utf8")}\nimport { detectRig } from "../vendor/avatar-evaluator-v1/fitting/roles.mjs";` } },
    { rule: RULE_10, edit: append("process/clips/map-clips.mjs", 'import { createSceneView } from "../../render/three/scene-view.mjs";') },
    { rule: RULE_10, edit: append("process/clips/map-clips.mjs", 'const manager = await import("../../scene/manager.mjs");') },
    { rule: RULE_10, edit: append("process/clips/map-clips.mjs", 'import { fitHold } from "../../../../../web/avatar/runtime/fitting/holds.mjs";') },
    { rule: RULE_11, edit: { "web/avatar/runtime/fitting/map-clips.mjs": readFileSync(join(ENGINE, "process/clips/map-clips.mjs"), "utf8") } },
    { rule: RULE_11, edit: { "web/avatar/runtime/clip-library.mjs": `${readFileSync(join(CODE, "web/avatar/runtime/clip-library.mjs"), "utf8")}\nimport { mapPoseAt } from "../../vendor/avatar-evaluator-v1/fitting/map-clips.mjs";` } },
    { rule: RULE_12, edit: append("process/clips/map-clips.mjs", 'import { check } from "../../scene/check.mjs";') },
    { rule: RULE_12, edit: append("process/clips/map-clips.mjs", 'import { GLTFLoader } from "three/addons/loaders/GLTFLoader.js";') },
    { rule: RULE_12, edit: append("process/rig/rig.mjs", 'import { mapClip } from "../clips/map-clips.mjs";') },
    { rule: RULE_10, edit: append("process/items/placement.mjs", 'import { createSceneView } from "../../render/three/scene-view.mjs";') },
    { rule: RULE_10, edit: append("process/items/holds.mjs", 'const manager = await import("../../scene/manager.mjs");') },
    { rule: RULE_10, edit: append("process/items/placement.mjs", 'import { Equipment } from "../../../../../web/avatar/runtime/equipment.mjs";') },
    { rule: RULE_13, edit: append("process/items/placement.mjs", "import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';") },
    { rule: RULE_14, edit: { "web/avatar/runtime/fitting/holds.mjs": readFileSync(join(ENGINE, "process/items/holds.mjs"), "utf8") } },
    { rule: RULE_14, edit: { "web/avatar/runtime/equipment.mjs": `${readFileSync(join(CODE, "web/avatar/runtime/equipment.mjs"), "utf8")}\nfunction itemRecord() {}` } },
    { rule: RULE_14, edit: { "scene/check.mjs": `${readFileSync(join(ENGINE, "scene/check.mjs"), "utf8")}\nexport const fitFace = () => null;` } },
    { rule: RULE_14, edit: { "scene/check.mjs": `${readFileSync(join(ENGINE, "scene/check.mjs"), "utf8")}\nexport const fitChest = () => null;` } },
    { rule: RULE_15, edit: append("process/items/placement.mjs", "import { SolverStack } from '../../../../../web/avatar/runtime/fitting/solvers.mjs';") },
    { rule: RULE_16, edit: append("process/rig/rig.mjs", "import { backAnchor } from '../items/holds.mjs';") },
    { rule: RULE_17, edit: append("process/body/body-details.mjs", "import { itemRecord } from '../items/placement.mjs';") },
    { rule: RULE_17, edit: append("process/items/measures.mjs", "import { mapPoseAt } from '../clips/map-clips.mjs';") },
    { rule: RULE_18, edit: append("process/body/body-details.mjs", "import { readFileSync } from 'node:fs';") },
    { rule: RULE_18, edit: append("process/items/measures.mjs", "import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';") },
    { rule: RULE_18, edit: append("process/body/body-details.mjs", "import { loadGlbScene } from '../../../tools/node-context.mjs';") },
    { rule: RULE_19, edit: append("scene/check.mjs", "import { makeInPlace } from '../../tools/in-place.mjs';") },
    { rule: RULE_19, edit: { "web/avatar/runtime/equipment.mjs": `${readFileSync(join(CODE, "web/avatar/runtime/equipment.mjs"), "utf8")}\nimport { makeInPlace } from '../../../runtime/scene-core/tools/in-place.mjs';` } },
    { rule: RULE_20, edit: append("../tools/measure-body.mjs", "import { Equipment } from '../../../web/avatar/runtime/equipment.mjs';") },
    { rule: RULE_20, edit: append("../tools/node-context.mjs", "import { createSceneManager } from '../public/scene/manager.mjs';") },
    { rule: RULE_21, edit: append("scene/check.mjs", "export function measureBody() {}") },
    { rule: RULE_21, edit: { "web/avatar/runtime/equipment.mjs": `${readFileSync(join(CODE, "web/avatar/runtime/equipment.mjs"), "utf8")}\nconst gripError = () => 0;` } },
    { rule: RULE_21, edit: append("../tools/in-place.mjs", "export const measureBody = () => null;") },
    { rule: RULE_22, edit: append("animation/drivers/humanoid/driver.mjs", 'import { createSceneView } from "../../../render/three/scene-view.mjs";') },
    { rule: RULE_22, edit: append("navigation/humanoid/locomotion.mjs", 'const manager = await import("../../scene/manager.mjs");') },
    { rule: RULE_22, edit: append("animation/drivers/humanoid/avatar-motion.mjs", 'import { gltfImporter } from "../../../import/gltf/to-scene.mjs";') },
    { rule: RULE_22, edit: append("animation/drivers/humanoid/driver.mjs", 'import { readEvaluatedAvatarPose } from "../../../../../../web/evaluated-avatar-pose.mjs";') },
    { rule: RULE_23, edit: append("animation/drivers/humanoid/driver.mjs", 'import { Locomotion } from "../../../navigation/humanoid/locomotion.mjs";') },
    { rule: RULE_23, edit: append("navigation/humanoid/locomotion.mjs", 'import { AvatarMotion } from "../../animation/drivers/humanoid/avatar-motion.mjs";') },
    { rule: RULE_24, edit: append(IK, 'import * as THREE from "three";') },
    { rule: RULE_25, edit: { "web/avatar/runtime/avatar-motion.mjs": readFileSync(join(ENGINE, "animation/drivers/humanoid/avatar-motion.mjs"), "utf8") } },
    { rule: RULE_25, edit: { "scene/check.mjs": `${readFileSync(join(ENGINE, "scene/check.mjs"), "utf8")}\nexport class SolverStack {}` } },
    { rule: RULE_25, edit: { "web/avatar/runtime/index.mjs": `${readFileSync(join(CODE, "web/avatar/runtime/index.mjs"), "utf8")}\nimport { Locomotion as Frozen } from "../../vendor/avatar-evaluator-v1/mannequin/web/avatar/locomotion.mjs";` } },
    { rule: RULE_26, edit: append("process/body/body-details.mjs", 'import { check } from "../../scene/check.mjs";') },
    { rule: RULE_26, edit: append("process/rig/rig.mjs", "import { measureBody } from '../body/body-details.mjs';") },
    { rule: RULE_26, edit: append("process/mesh/mesh-math.mjs", "import { measureBody } from '../body/body-details.mjs';") },
    { rule: RULE_27, edit: append(ASSEMBLY_FILE, 'import * as THREE from "three";') },
    { rule: RULE_27, edit: append(ASSEMBLY_FILE, 'import { createSceneView } from "../render/three/scene-view.mjs";') },
    { rule: RULE_27, edit: append(ASSEMBLY_FILE, 'const manager = await import("../scene/manager.mjs");') },
    { rule: RULE_27, edit: append(ASSEMBLY_FILE, 'import { x3dImporter } from "../import/x3d/to-scene.mjs";') },
    { rule: RULE_27, edit: append(ASSEMBLY_FILE, 'import { readAvatarBindDescription } from "../../../../web/evaluated-avatar-pose.mjs";') },
    { rule: RULE_27, edit: append(ASSEMBLY_FILE, 'import { bind } from "../animation/drivers/humanoid/driver.mjs";') },
    { rule: RULE_27, edit: append(ASSEMBLY_FILE, 'import { measureBody } from "../process/body/body-details.mjs";') },
    { rule: RULE_28, edit: append("process/items/placement.mjs", 'import { assembleAvatar } from "../../assembly/avatar-record.mjs";') },
    { rule: RULE_28, edit: append("animation/drivers/humanoid/driver.mjs", 'const assembly = await import("../../../assembly/avatar-record.mjs");') },
    { rule: RULE_29, edit: append(ASSEMBLY_FILE, "let lastRecord = null;") },
    { rule: RULE_29, edit: append(ASSEMBLY_FILE, "const bodies = new Map();") },
    { rule: RULE_29, edit: append(ASSEMBLY_FILE, "export const seen = [];") },
    { rule: RULE_30, edit: append("scene/check.mjs", "export async function assembleAvatar() { return null; }") },
    { rule: RULE_30, edit: { "web/app.js": `${readFileSync(join(CODE, "web/app.js"), "utf8")}\nconst assembleAvatar = async () => null;` } },
    { rule: RULE_5, edit: append("import/wow/to-scene.mjs", 'import * as THREE from "three";') },
    { rule: RULE_5, edit: append("import/wow/declarations.mjs", 'import { createSceneView } from "../../render/three/scene-view.mjs";') },
    { rule: RULE_31, edit: append(INCLUDES, 'const preferred = "model/gltf-binary";') },
    { rule: RULE_31, edit: append(INCLUDES, 'import { wowImporter } from "../import/wow/to-scene.mjs";') },
    { rule: RULE_32, edit: append("import/wow/to-scene.mjs", 'import { gltfImporter } from "../gltf/to-scene.mjs";') },
    { rule: RULE_32, edit: append("import/gltf/to-scene.mjs", 'import { x3dImporter } from "../x3d/to-scene.mjs";') },
    { rule: RULE_33, edit: { [SCENE_FILE]: readFileSync(join(ENGINE, SCENE_FILE), "utf8").replace("        get(ref) { return entityOf(ref); },", "        get(ref) { return entityOf(ref); },\n        viewerPose() { return null; },") } },
    { rule: RULE_33, edit: { [SCENE_FILE]: readFileSync(join(ENGINE, SCENE_FILE), "utf8").replace("        get(ref) { return entityOf(ref); },", "        get(ref) { return entityOf(ref); },\n        get camera() { return null; },") } },
    { rule: RULE_33, edit: { [SCENE_FILE]: readFileSync(join(ENGINE, SCENE_FILE), "utf8").replace("        get(ref) { return entityOf(ref); },", "        get(ref) { return entityOf(ref); },\n        writeSkin() { return 0; },") } },
    { rule: RULE_34, edit: append(MANAGER, "export const peek = (renderer, ray) => renderer.pick(ray);") },
    { rule: RULE_34, edit: append("physics/bullet/soft-body.mjs", "export const under = (renderer, ray) => renderer?.pick ( ray );") },
    { rule: RULE_35, edit: { [WOW_VIEWER]: `${readFileSync(join(CODE, WOW_VIEWER), "utf8")}\nconst graphBuilt = (graph, THREE) => buildWowScene(graph, THREE, { bare: true });` } },
    { rule: RULE_36, edit: append(MANAGER, 'const fetched = async (uri) => (await fetch(uri)).arrayBuffer();') },
    { rule: RULE_37, edit: { [CROWD]: `import * as THREE from "three";\n${readFileSync(join(CODE, CROWD), "utf8")}` } },
    { rule: RULE_37, edit: { [CROWD]: `${readFileSync(join(CODE, CROWD), "utf8")}\nconst view = await import("../runtime/scene-core/public/render/three/scene-view.mjs");` } },
    { rule: RULE_38, edit: append("animation/solvers/pipeline.mjs", 'import * as THREE from "three";') },
    { rule: RULE_38, edit: append("animation/solvers/kinematic-solvers.mjs", 'import { createScene } from "../../scene/scene.mjs";') },
    { rule: RULE_38, edit: append("animation/solvers/ragdoll-solver.mjs", "const v = new THREE.Vector3();") },
    { rule: RULE_38, edit: append("animation/solvers/pipeline.mjs", "const leaked = (x) => Boolean(x.isObject3D);") },
    { rule: RULE_38, edit: append("animation/solvers/ragdoll-solver.mjs", "const t = Date.now();") },
    { rule: RULE_39, edit: append("scene/check.mjs", "export function createSolverPipeline() { return null; }") },
    { rule: RULE_39, edit: { "web/app.js": `${readFileSync(join(CODE, "web/app.js"), "utf8")}\nconst createRagdollSolver = () => null;` } },
    { rule: RULE_39, edit: { "web/app.js": `${readFileSync(join(CODE, "web/app.js"), "utf8")}\nconst createRagdollStage = () => null;` } },
    { rule: RULE_40, edit: append(AVATAR_REPS, 'import { createSolverPipeline } from "../../animation/solvers/index.mjs";') },
    { rule: RULE_40, edit: append(SCENE_FILE, 'import { bindModularSkin } from "../render/three/avatar-representations.mjs";') },
    { rule: RULE_40, edit: { "web/app.js": `${readFileSync(join(CODE, "web/app.js"), "utf8")}\nimport { bindSplatAvatar } from "../runtime/scene-core/public/render/three/avatar-representations.mjs";` } },
    { rule: RULE_41, edit: { [LAYER_PANEL]: `import * as THREE from "three";\n${readFileSync(join(CODE, LAYER_PANEL), "utf8")}` } },
    { rule: RULE_41, edit: { [LAYER_PANEL]: `${readFileSync(join(CODE, LAYER_PANEL), "utf8")}\nconst leak = (r) => r.syncScene();` } },
    { rule: RULE_41, edit: { [LAYER_PANEL]: `${readFileSync(join(CODE, LAYER_PANEL), "utf8")}\nconst group = new THREE.Group();` } },
    { rule: RULE_42, edit: { [SCENE_FILE]: readFileSync(join(ENGINE, SCENE_FILE), "utf8").replace('"images",\n    "textures",\n    "materials",', '"materials",\n    "textures",\n    "images",') } },
    { rule: RULE_42, edit: append(MANAGER, 'function badGraft(scene, k, v) { try { scene.addAsset("world", "images", k, v); } catch {} }') },
    { rule: RULE_42, edit: { [WOW_EXT_ENTITIES]: 'export function includeBad(scene, k, v) { try { scene.addAsset("extensions", "materials", k, v); } catch {} }' } },
    { rule: RULE_43, edit: { [CROWD]: `${readFileSync(join(CODE, CROWD), "utf8")}\nconst crossWrite = (scene, trs) => scene.write({ layer: "world", id: "floor" }, "transform", trs);` } },
    { rule: RULE_43, edit: { [LAYER_PANEL]: `${readFileSync(join(CODE, LAYER_PANEL), "utf8")}\nconst crossAdd = (scene, e) => scene.addEntity("world", e);` } },
    { rule: RULE_43, edit: { [WOW_EXT_ENTITIES]: 'export const crossRemove = (scene) => scene.removeEntity({ layer: "world", id: "carrier" });' } },
    { rule: RULE_43, edit: { "web/app.js": `${readFileSync(join(CODE, "web/app.js"), "utf8")}\nconst rogueLayer = (scene, l) => scene.addLayer(l, { name: "extra", role: "overlay" });` } },
    { rule: RULE_44, edit: { [SCENE_FILE]: readFileSync(join(ENGINE, SCENE_FILE), "utf8").replace("        get(ref) { return entityOf(ref); },", "        get(ref) { return entityOf(ref); },\n        activeCamera() { return null; },") } },
    { rule: RULE_44, edit: { [SCENE_FILE]: readFileSync(join(ENGINE, SCENE_FILE), "utf8").replace("        writeSplatMask(ref, hiding, { actor = null } = {}) {", "        _droppedWriteSplatMask(ref, hiding, { actor = null } = {}) {") } },
    { rule: RULE_44, edit: { [SCENE_FILE]: readFileSync(join(ENGINE, SCENE_FILE), "utf8").replace("export function resolveActiveEnvironment(", "function resolveActiveEnvironment(") } },
    { rule: RULE_45, edit: append("process/bodies/glb-body/provider.mjs", 'import * as THREE from "three";') },
    { rule: RULE_45, edit: append("process/bodies/procedural-body/provider.mjs", 'import { createScene } from "../../../scene/scene.mjs";') },
    { rule: RULE_45, edit: append("process/bodies/ragdoll-splat-body/provider.mjs", 'import { createRagdollSolver } from "../../../animation/solvers/ragdoll-solver.mjs";') },
    { rule: RULE_45, edit: append(OUTER_MESH_FILE, "const leaked = (x) => Boolean(x.isSkinnedMesh);") },
    { rule: RULE_45, edit: append("process/bodies/procedural-body/provider.mjs", "const r = Math.random();") },
    { rule: RULE_45, edit: append("process/bodies/glb-body/provider.mjs", "let cachedGlb = null;") },
    { rule: RULE_46, edit: append("process/bodies/glb-body/provider.mjs", 'import { createProceduralBodyProvider } from "../procedural-body/provider.mjs";') },
    { rule: RULE_46, edit: append("process/bodies/procedural-body/provider.mjs", 'import { createRagdollSplatBodyProvider } from "../ragdoll-splat-body/provider.mjs";') },
    { rule: RULE_46, edit: append("process/bodies/ragdoll-splat-body/provider.mjs", 'import { createGlbBodyProvider } from "../index.mjs";') },
    { rule: RULE_46, edit: append(OUTER_MESH_FILE, 'import { createGlbBodyProvider } from "./glb-body/provider.mjs";') },
    { rule: RULE_47, edit: append("scene/check.mjs", "export function createProceduralBodyProvider() { return null; }") },
    { rule: RULE_47, edit: { "web/app.js": `${readFileSync(join(CODE, "web/app.js"), "utf8")}\nconst inspectOuterMesh = () => null;` } },
    { rule: RULE_48, edit: append("render/filament/scene-view.mjs", 'import * as THREE from "three";') },
    { rule: RULE_48, edit: append("render/filament/filament-render-adapter.mjs", 'import { gltfImporter } from "../../import/gltf/to-scene.mjs";') },
    { rule: RULE_48, edit: append("render/filament/scene-view.mjs", 'import { createSceneHost } from "../../scene/manager.mjs";') },
    { rule: RULE_48, edit: append("render/filament/wasm-abi-bridge.mjs", "const leaked = (obj) => Boolean(obj.isObject3D);") },
    { rule: RULE_48, edit: append("render/filament/filament-render-adapter.mjs", "const remote = (u) => fetch(u);") },
    { rule: RULE_49, edit: append(SCENE_FILE, 'import { FilamentRenderAdapter } from "../render/filament/filament-render-adapter.mjs";') },
    { rule: RULE_49, edit: { "web/app.js": `${readFileSync(join(CODE, "web/app.js"), "utf8")}\nimport { createFilamentSceneView } from "../runtime/scene-core/public/render/filament/scene-view.mjs";` } },
    { rule: RULE_49, edit: append("interaction/sensors.mjs", "const leaked = () => Filament.Engine.create(null);") },
    { rule: RULE_50, edit: append("import/gltf/read.mjs", 'const leaked = async (u) => fetch(u);') },
    { rule: RULE_50, edit: append("import/x3d/outside-to-scene.mjs", "const xhr = new XMLHttpRequest();") },
    { rule: RULE_50, edit: append("scene/scene.mjs", 'const ws = new WebSocket("wss://example.invalid");') },
    { rule: RULE_51, edit: append("render/three/scene-view.mjs", 'import { parseX3dXmlDocument } from "../../import/x3d/xml-document.mjs";') },
    { rule: RULE_51, edit: { "web/app.js": `${readFileSync(join(CODE, "web/app.js"), "utf8")}\nconst raw = (bytes) => readContainer({ bytes });` } },
    { rule: RULE_51, edit: { "web/own-x3d-document.mjs": `${readFileSync(join(CODE, "web/own-x3d-document.mjs"), "utf8")}\nconst bypass = (doc) => outsideDocumentToLayer(doc);` } },
    { rule: RULE_52, edit: append("import/gltf/decoder-pool.mjs", 'const cdn = "https://www.gstatic.com/draco/versioned/decoders/1.5.7/";') },
    { rule: RULE_52, edit: append("import/gltf/to-scene.mjs", 'import { DRACOLoader } from "three/addons/loaders/DRACOLoader.js";') },
    { rule: RULE_52, edit: append("import/gltf/decoder-worker-guest.mjs", 'const forbidden = "libktx";') },
    { rule: RULE_53, edit: append("assets/admission-gatekeeper.mjs", 'import * as THREE from "three";') },
    { rule: RULE_53, edit: append("assets/cas-store.mjs", 'import { readFileSync } from "node:fs";') },
    { rule: RULE_53, edit: append("assets/admission-gatekeeper.mjs", 'import { gltfImporter } from "../import/gltf/to-scene.mjs";') },
    { rule: RULE_54, edit: append(SCENE_FILE, 'import { createIntentRouter } from "../interaction/intent-router.mjs";') },
    { rule: RULE_54, edit: append("process/bodies/glb-body/provider.mjs", 'import { createIntentRouter } from "../../../interaction/intent-router.mjs";') },
    { rule: RULE_54, edit: append(SCENE_FILE, "const pad = navigator.getGamepads();") },
    { rule: RULE_54, edit: append("process/bodies/procedural-body/provider.mjs", "const isXr = (s) => s instanceof XRInputSource;") },
    { rule: RULE_55, edit: append(INTENT_ROUTER_FILE, 'import * as THREE from "three";') },
    { rule: RULE_55, edit: append(INTENT_ROUTER_FILE, 'import { createExpressionSolver } from "../animation/solvers/expression-solver.mjs";') },
    { rule: RULE_55, edit: append(INTENT_ROUTER_FILE, "const now = Date.now();") },
    { rule: RULE_55, edit: append(INTENT_ROUTER_FILE, "window.addEventListener('keydown', () => {});") },
    { rule: RULE_55, edit: append(INTENT_ROUTER_FILE, "let cachedFrame = null;") },
    { rule: RULE_56, edit: append("scene/check.mjs", "export function createIntentRouter() { return null; }") },
    { rule: RULE_56, edit: append("scene/check.mjs", "export function createExpressionSolver() { return null; }") },
    { rule: RULE_56, edit: { "web/app.js": `${readFileSync(join(CODE, "web/app.js"), "utf8")}\nconst textToVisemeTimeline = () => null;` } },
    { rule: RULE_57, edit: append("logic/evaluator.mjs", 'import * as THREE from "three";') },
    { rule: RULE_57, edit: append("logic/evaluator.mjs", "const badTimer = () => setTimeout(() => {}, 10);") },
    { rule: RULE_57, edit: append("logic/evaluator.mjs", 'const bypass = (scene) => scene.write("a", "visible", false);') },
    { rule: RULE_58, edit: append("audio/audio-slot.mjs", 'import { PositionalAudio } from "three";') },
    { rule: RULE_58, edit: append("audio/audio-slot.mjs", 'const leak = () => fetch("https://example.invalid/x.ogg") && document.createElement("audio");') },
    { rule: RULE_59, edit: append(URI_RESOLVER_FILE, "const sneaky = () => fetch('https://evil.example/a.glb');") },
    { rule: RULE_59, edit: append(MANAGER, "const parsed = 'did:web:evil.example?service=x';") },
    { rule: RULE_60, edit: append(EARTH_CRS_FILE, "const badPrecision = (x) => Math.fround(x);") },
    { rule: RULE_60, edit: { "render/filament/scene-view.mjs": `import { geodeticToEcef } from "../../scene/earth-crs.mjs";\n${readFileSync(join(ENGINE, "render/filament/scene-view.mjs"), "utf8")}` } },
    { rule: RULE_61, edit: append(WML_FILE, "const mutate = (scene, ref) => scene.setTransform(ref, {});") },
    { rule: RULE_61, edit: append(WML_FILE, 'import * as THREE from "three";') },
    { rule: RULE_62, edit: append(PRESENCE_CLIENT_FILE, 'const leak = new WebSocket("ws://localhost");') },
    { rule: RULE_62, edit: append(PRESENCE_CLIENT_FILE, 'import * as THREE from "three";') },
    { rule: RULE_63, edit: { [PRESENCE_TRANSPORT_FILE]: `${readFileSync(join(CODE, PRESENCE_TRANSPORT_FILE), "utf8")}\nfunction badChannel() { return new BroadcastChannel("leak"); }\n` } },
    { rule: RULE_63, edit: { [PRESENCE_REDUCER_FILE]: readFileSync(join(CODE, PRESENCE_REDUCER_FILE), "utf8").replace('sessionMode === "local-preview" && typeof BroadcastChannel !== "undefined"', 'typeof BroadcastChannel !== "undefined"') } },
    { rule: RULE_64, edit: { [PEER_AVATAR_PRES_FILE]: readFileSync(join(CODE, PEER_AVATAR_PRES_FILE), "utf8").replace('const VISITORS_LAYER_NAME = "visitors";', 'const VISITORS_LAYER_NAME = "extensions";\ncreateLayerWriter(scene, "extensions");') } },
    { rule: RULE_64, edit: append(PRESENCE_CLIENT_FILE, 'const wrongLayer = { targetLayer: "world" };') },
    { rule: RULE_65, edit: { "web/wow-extension-mount.mjs": `${readFileSync(join(CODE, "web/wow-extension-mount.mjs"), "utf8")}\nconst leaked = networkMirrorStates;\n` } },
    { rule: RULE_65, edit: { "runtime/extension-host/extension-host.mjs": `${readFileSync(join(CODE, "runtime/extension-host/extension-host.mjs"), "utf8")}\nconst leaked = createPresenceClient;\n` } },
    { rule: RULE_66, edit: { "web/wow-extension-mount.mjs": `${readFileSync(join(CODE, "web/wow-extension-mount.mjs"), "utf8")}\nconst box = new THREE.Group();\n` } },
    { rule: RULE_67, edit: { "web/wow-extension-world-panel.mjs": `${readFileSync(join(CODE, "web/wow-extension-world-panel.mjs"), "utf8")}\nscene.write({ layer: "world", id: "x" }, "transform", t);\n` } },
    { rule: RULE_67, edit: { "web/wow-extension-world-entities.mjs": `${readFileSync(join(CODE, "web/wow-extension-world-entities.mjs"), "utf8")}\nscene.addEntity("world", {});\n` } },
    { rule: RULE_68, edit: { "web/wow-extension-mount.mjs": `${readFileSync(join(CODE, "web/wow-extension-mount.mjs"), "utf8")}\nconst seen = renderer.pick(ray);\n` } },
    { rule: RULE_68, edit: { "web/wow-extension-world-panel.mjs": `${readFileSync(join(CODE, "web/wow-extension-world-panel.mjs"), "utf8")}\nconst pose = camera.position;\n` } },
    { rule: RULE_69, edit: { "web/wow-extension-world-panel.mjs": readFileSync(join(CODE, "web/wow-extension-world-panel.mjs"), "utf8").replace('`data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`', 'View.URL.createObjectURL(new View.Blob([svg], { type: "image/svg+xml" }))') } },
    { rule: RULE_70, edit: swap(FACE_FIT_FILE, "(half + face.clearance_m) / face.arm.inner_half_m)", "(half + face.clearance_m) / 0.07)") },
    { rule: RULE_70, edit: swap(FACE_FIT_FILE, "const got = solve([...own].flatMap((m) => m.tris));", "const got = solve(tris);") },
    { rule: RULE_71, edit: append("import/gltf/to-scene.mjs", "const decoded = (bytes) => createImageBitmap(new Blob([bytes], { type: \"image/webp\" }));") },
    { rule: RULE_71, edit: swap("render/three/scene-view.mjs", "new Blob([image.bytes], { type: image.mimeType ?? \"\" })", "new Blob([image.bytes], { type: \"image/png\" })") },
    ...[
        'const rigFile = "../process/rig/rig.mjs"; const rigParts = () => import(new URL(rigFile, import.meta.resolve("#scene-manager")).href);',
        'const partFile = (part) => `../process/${part}.mjs`; const loadPart = (part) => import(new URL(partFile(part), import.meta.resolve("#scene-manager")).href);',
        'const anchor = "#scene-manager"; const parts = () => import(new URL("../process/rig/rig.mjs", import.meta.resolve(anchor)).href);',
    ].map((text) => ({ rule: RULE_72, edit: { "web/app.js": `${readFileSync(join(CODE, "web/app.js"), "utf8")}\n${text}\n` } })),
    { rule: RULE_72, edit: { "web/x3dom-gltf-humanoid-provider.mjs": readFileSync(join(CODE, "web/x3dom-gltf-humanoid-provider.mjs"), "utf8").replace('"../core/math.mjs"', '"../process/items/head-seat.mjs"') } },
    { rule: RULE_73, edit: append(MANAGER, 'import { loadAmmo } from "../physics/bullet/ammo.mjs";') },
    { rule: RULE_73, edit: append(SCENE_FILE, 'import { createSensors } from "../interaction/sensors.mjs";') },
    { rule: RULE_73, edit: append("scene/includes.mjs", 'const physics = () => import("../physics/bullet/soft-body.mjs");') },
    { rule: RULE_74, edit: append(SCENE_FILE, 'import { REQUIRED_ROLES as roles } from "../process/rig/roles.mjs";') },
    ...["const own = (manager) => manager.createScene();", "const more = (scene, layer) => scene.addLayer(layer, {});", "const read = (importer, source) => importer.import(source, {});"]
        .map((text) => ({ rule: RULE_75, edit: { [PORTAL_PREVIEW]: `${readFileSync(join(CODE, PORTAL_PREVIEW), "utf8")}\n${text}\n` } })),
    { rule: RULE_76, edit: append("import/wow/to-scene.mjs", 'import { describeScene } from "../../scene-description.mjs";') },
    { rule: RULE_77, edit: append(ADAPTER_FORWARD, "export const extra = 1;") },
];
// Only the fault's own rule runs on the edited files: the other rules' answers are not read, and running all of them for
// every fault took the step past its time limit on a busy machine.
const faults = FAULTS.map(({ rule, edit }) => {
    const found = RULES[rule](reader(edit));
    return { rule, file: Object.keys(edit)[0], caught: found.length > 0, by: found[0] ?? null };
});
const missed = faults.filter((f) => !f.caught).length;
console.log(JSON.stringify({ engine: relative(CODE, ENGINE) || ENGINE, rules: results.length, broken: broken.length, results,
    engineBeside: Object.fromEntries(besideFiles().map((f) => [f, engineBeside(reader({})(f)).paths]).filter(([, paths]) => paths.length)),
    frozenCopies: codeFiles().filter((f) => FROZEN.some(({ copy }) => f.startsWith(copy))), faultsPlanted: faults.length, faultsCaught: faults.length - missed, faults }, null, 2));
console.log(`engine boundary: ${results.length - broken.length}/${results.length} rules hold${broken.length ? ` (broken: ${broken.map((b) => b.rule.split(" ")[0]).join(", ")})` : ""}; ${faults.length - missed} of ${faults.length} planted faults caught`);
process.exitCode = broken.length || missed ? 1 : 0;
