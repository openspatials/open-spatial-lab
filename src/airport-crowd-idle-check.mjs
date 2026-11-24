// The airport crowd idles through the engine (web/airport-crowd-controller.mjs), checked in Node with the real parts: the
// airport's world file through the Web of Worlds importer and the included-source step with the viewer's claim rule, the
// Scene, the crowd's four records, the engine's assembly function, the avatar runtime's library and the Animator's
// humanoid motion driver (the viewer's own crowdAnimator, web/three-wow-presentation.mjs). Textures are not decoded (each
// texture is left blank); nothing is drawn.
//   node src/airport-crowd-idle-check.mjs
// Statements:
//   claimed     the nine characters' includes are claimed: listed under `claimed`, nothing fetched for them, entities empty
//   no-import   the crowd controller imports nothing: no three.js, no renderer file
//   one-body    nine entities in the layer `crowd`, one body per model (four), and every file fetched at most once
//   placed      each character's rootMatrix is its claimed entity's world matrix
//   moves       after one second (60 frames) every character's pose has changed
//   out-of-step two neighbours of the same model with different phase offsets hold different poses at the same time
//   reduced     with reduced motion each frame advances the driver by delta x 0.42
//   brain       each controller has the contract's five calls and decide returns []
// Then one planted fault per statement, each in a scratch copy of the controller; every fault must be caught.
// Prints one line per statement and fault, then a summary; exits 1 when a statement fails or a fault is missed.
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, extname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import * as THREE from "three";
import { GLTFLoader } from "three/addons/loaders/GLTFLoader.js";

const CODE = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const WEB = join(CODE, "web");
const CONTROLLER = "web/airport-crowd-controller.mjs";
const ORIGIN = "http://lab.test";
const WORLD = `${ORIGIN}/worlds/denver-skyport.json`;
const FRAME = 1 / 60;

// Node only: no texture is decoded (the check is about motion); a blank texture stands in for each one.
const blankTexture = () => { const t = new THREE.Texture({ width: 1, height: 1, data: new Uint8Array([128, 128, 128, 255]) }); t.flipY = false; return t; };
globalThis.self ??= globalThis;
const parse = GLTFLoader.prototype.parse;
GLTFLoader.prototype.parse = function (...args) {
  this.register(() => ({ name: "EXT_texture_webp", loadTexture: () => Promise.resolve(blankTexture()) }));
  return parse.apply(this, args);
};

const engine = (path) => import(pathToFileURL(join(CODE, "runtime/scene-core/public", path)).href);
const [{ wowImporter }, { resolveIncludes }, { createScene }, assembly, { crowdAnimator }] = await Promise.all([
  engine("import/wow/to-scene.mjs"), engine("scene/includes.mjs"), engine("scene/scene.mjs"), engine("assembly/avatar-record.mjs"),
  import(pathToFileURL(join(WEB, "three-wow-presentation.mjs")).href)]);

const TYPES = { ".glb": "model/gltf-binary", ".json": "application/json" };
/** The Lab's web folder as a server at ORIGIN; every request is logged. */
function labFetch(log) {
  return async (url) => {
    const at = new URL(String(url));
    log.push(at.href);
    try {
      const bytes = readFileSync(join(WEB, decodeURIComponent(at.pathname)));
      return new Response(bytes, { status: 200, headers: { "content-type": TYPES[extname(at.pathname)] ?? "application/octet-stream" } });
    } catch { return new Response("not found", { status: 404 }); }
  };
}
const admit = (url) => { try { return new URL(url).origin === ORIGIN; } catch { return false; } };

// The model reader is the slow part (glTF parsing); it is read once and shared by every run, faults included.
let animatorParts = null;
const bodies = new Map();
async function animator(fetchOnce, steps) {
  animatorParts ??= await crowdAnimator(fetchOnce, `${ORIGIN}/`);
  return {
    loadBody: (files) => { const key = files.tuning?.uri; if (!bodies.has(key)) bodies.set(key, animatorParts.loadBody(files)); return bodies.get(key); },
    bind: (library, options) => { const body = animatorParts.bind(library, options); return { ...body, step: (dt) => { steps.push(dt); return body.step(dt); } }; },
  };
}

/** One run: the world into a Scene with the viewer's claim rule, then the crowd. */
async function runCrowd(controllerUrl, { reduced = false } = {}) {
  const crowdModule = await import(controllerUrl);
  const log = [], steps = [];
  const fetchOnce = crowdModule.createFetchOnce(labFetch(log));
  const records = await crowdModule.loadCrowdRecords({ fetch: fetchOnce, admit, base: `${ORIGIN}/` ,
    addresses: crowdModule.CROWD_RECORDS.map((path) => new URL(path.replace(/^\.\//, "/"), ORIGIN).href) });
  const text = readFileSync(join(WEB, "worlds/denver-skyport.json"), "utf8");
  const imported = await wowImporter.import({ uri: WORLD, text }, { mode: "report" });
  const claimedAsked = [], loadFetched = [];
  const resolveRule = async (uri) => {
    if (records.has(uri)) { claimedAsked.push(uri); return { claimed: true }; }
    loadFetched.push(uri);
    throw new Error("not served in this check");
  };
  const resolved = await resolveIncludes(imported.layer, { resolve: resolveRule, importers: {}, mode: "report" });
  const scene = createScene();
  scene.addLayer(resolved.layer, { name: "world" });
  const characters = crowdModule.crowdCharacters(scene, "world", records, `${ORIGIN}/`);
  let reducedNow = reduced;
  const crowd = await crowdModule.startAirportCrowd({ scene, characters, assembly, animator: await animator(fetchOnce, steps), admit, base: `${ORIGIN}/`,
    fetch: fetchOnce, reducedMotion: () => reducedNow });
  return { crowdModule, scene, crowd, characters, resolved, claimedAsked, loadFetched, log, steps, setReduced: (v) => { reducedNow = v; } };
}

const maxDiff = (a, b) => { let d = 0; a.forEach((m, i) => m.forEach((v, k) => { d = Math.max(d, Math.abs(v - b[i][k])); })); return d; };
const byId = (poses) => new Map(poses.map(({ id, pose }) => [id, pose]));
const frames = (crowd, count, dt = FRAME) => { let last = null; for (let i = 0; i < count; i++) last = crowd.poses(dt); return byId(last); };

const STATEMENTS = {
  "no-import": async ({ source }) => {
    const imports = source.split("\n").filter((line) => /^\s*import\b|\bimport\s*\(|\brequire\s*\(/.test(line));
    assert.deepEqual(imports, [], `the controller imports: ${imports.join(" | ")}`);
    assert.doesNotMatch(source, /\bTHREE\.|new\s+THREE\b|from\s+["']three/, "the controller names three.js");
    return "no import line, no three.js name";
  },
  claimed: async ({ run }) => {
    const claimed = run.resolved.report.claimed;
    assert.equal(claimed.length, 9, `claimed lines: ${claimed.length}`);
    assert.equal(run.loadFetched.length, 0, `fetched while loading: ${run.loadFetched.join(", ")}`);
    assert.equal(run.resolved.report.skipped.filter((l) => l.type === "include").length, 0, "a character's include is listed as not fetched");
    const hosts = run.resolved.layer.entities.filter((e) => e.components.include);
    const children = hosts.filter((host) => run.resolved.layer.entities.some((e) => e.parent === host.id));
    assert.equal(children.length, 0, "a claimed include has children");
    return `${claimed.length} includes listed as claimed (${new Set(run.claimedAsked).size} addresses), nothing fetched while loading, entities empty`;
  },
  "one-body": async ({ run }) => {
    const ids = run.scene.find({ layer: "crowd" }).map((ref) => ref.id);
    assert.equal(ids.length, 9, `crowd entities: ${ids.length}; refused: ${JSON.stringify(run.crowd.report.refused)}`);
    const used = new Set(ids.map((id) => run.scene.get({ layer: "crowd", id }).components.skin.body));
    assert.equal(used.size, 4, `bodies used: ${used.size}`);
    const counts = {};
    for (const href of run.log) counts[href] = (counts[href] ?? 0) + 1;
    const twice = Object.entries(counts).filter(([, n]) => n > 1);
    assert.deepEqual(twice, [], `fetched more than once: ${twice.map(([h, n]) => `${new URL(h).pathname} x${n}`).join(", ")}`);
    const models = run.log.filter((h) => h.endsWith(".glb")).map((h) => new URL(h).pathname);
    return `9 entities, ${used.size} bodies; ${run.log.length} requests, none repeated; models: ${models.join(", ")}`;
  },
  placed: async ({ run }) => {
    assert.equal(run.crowd.movers().length, 9, `characters placed: ${run.crowd.movers().length}; ${JSON.stringify(run.crowd.report.refused)}`);
    const poses = byId(run.crowd.poses(FRAME));
    for (const mover of run.crowd.movers()) {
      const want = run.scene.worldMatrix(mover.claimed), got = poses.get(mover.id).rootMatrix;
      assert.ok(want.every((v, i) => Math.abs(v - got[i]) < 1e-9), `${mover.name}: rootMatrix is not its claimed entity's world matrix`);
    }
    const at = run.crowd.movers().map((m) => run.scene.worldMatrix(m.claimed)).map((m) => `(${m[12].toFixed(1)}, ${m[14].toFixed(1)})`);
    return `9 characters at their claimed entities: ${at.join(" ")}`;
  },
  moves: async ({ run }) => {
    assert.equal(run.crowd.movers().length, 9, `characters placed: ${run.crowd.movers().length}`);
    const before = byId(run.crowd.poses(0));
    const after = frames(run.crowd, 60);
    const still = [...before].filter(([id, pose]) => maxDiff(pose.jointLocalMatrices, after.get(id).jointLocalMatrices) < 1e-4).map(([id]) => id);
    assert.deepEqual(still, [], `did not move in one second: ${still.join(", ")}`);
    const least = Math.min(...[...before].map(([id, pose]) => maxDiff(pose.jointLocalMatrices, after.get(id).jointLocalMatrices)));
    return `after 60 frames of 1/60 s every pose changed (least largest change ${least.toFixed(4)})`;
  },
  "out-of-step": async ({ run }) => {
    const movers = run.crowd.movers(), world = (m) => run.scene.worldMatrix(m.claimed);
    const model = (m) => run.scene.get({ layer: "crowd", id: m.id }).components.skin.body;
    // The world's own offsets pick the pair (the offsets the world file authors), not what the crowd made of them.
    const authored = (m) => run.scene.get(m.claimed).extras?.wow?.webofworlds_extension?.idle_animation?.phase_offset;
    const pairs = movers.flatMap((a, i) => movers.slice(i + 1).map((b) => [a, b])).filter(([a, b]) => model(a) === model(b) && authored(a) !== authored(b));
    assert.ok(pairs.length, "no two characters of one model");
    const distance = ([a, b]) => Math.hypot(world(a)[12] - world(b)[12], world(a)[14] - world(b)[14]);
    const [a, b] = pairs.sort((x, y) => distance(x) - distance(y))[0];
    const now = byId(run.crowd.poses(FRAME)), later = frames(run.crowd, 60);
    const d0 = maxDiff(now.get(a.id).jointLocalMatrices, now.get(b.id).jointLocalMatrices);
    const d1 = maxDiff(later.get(a.id).jointLocalMatrices, later.get(b.id).jointLocalMatrices);
    assert.ok(d0 > 1e-3 && d1 > 1e-3, `${a.name} and ${b.name} hold the same pose (largest difference ${d0.toFixed(5)}, one second later ${d1.toFixed(5)})`);
    return `${a.name} (offset ${authored(a)}) and ${b.name} (offset ${authored(b)}), ${distance([a, b]).toFixed(1)} m apart: poses differ by ${d0.toFixed(3)}, one second later ${d1.toFixed(3)}`;
  },
  reduced: async ({ run }) => {
    run.steps.length = 0;
    run.crowd.poses(0.04);
    const plain = [...run.steps];
    run.setReduced(true);
    run.steps.length = 0;
    run.crowd.poses(0.04);
    const slow = [...run.steps];
    run.setReduced(false);
    assert.ok(plain.every((dt) => Math.abs(dt - 0.04) < 1e-12), `plain frame steps ${plain.join(", ")}`);
    assert.ok(slow.length === 9 && slow.every((dt) => Math.abs(dt - 0.04 * 0.42) < 1e-12), `reduced frame steps ${slow.join(", ")}`);
    return `a 0.04 s frame steps each driver by 0.04, with reduced motion by ${slow[0].toFixed(4)}`;
  },
  brain: async ({ run }) => {
    const brain = run.crowdModule.createIdleController();
    for (const call of ["attach", "observe", "decide", "onReply", "detach"]) assert.equal(typeof brain[call], "function", `no ${call}`);
    brain.attach({ layer: "crowd", id: "x" }, {});
    assert.deepEqual(brain.decide(FRAME), [], "decide asks for something");
    return "attach, observe, decide (returns []), onReply, detach";
  },
};

const FAULTS = [
  ["no-import", "the controller imports three.js", "export const CROWD_LAYER = \"crowd\";", "import * as THREE from \"three\";\nexport const CROWD_LAYER = \"crowd\";"],
  ["claimed", "the controller finds no record by its model address", "if (at) byModel.set(at, { address, record });", "if (at) byModel.set(address, { address, record });"],
  ["one-body", "each file is fetched again for each use", "if (!answers.has(href)) {", "if (true) {"],
  ["placed", "a character is placed at the world's origin", "rootMatrix: [...scene.worldMatrix(ref)]", "rootMatrix: [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]"],
  ["moves", "the crowd advances no time in a frame", "return { id, pose: placeAt(body.step(delta), character.ref) };", "return { id, pose: placeAt(body.step(0), character.ref) };"],
  ["out-of-step", "every phase offset forced to 0", "phaseOffset: Number.isFinite(offset) ? offset : 0 }", "phaseOffset: 0 }"],
  ["reduced", "the reduced-motion rule is dropped", "const delta = reducedMotion() ? step * REDUCED_MOTION_RATE : step;", "const delta = step;"],
  ["brain", "the controller asks for something", "decide() { return []; },", "decide() { return [{ type: \"act\", name: \"wave\" }]; },"],
];

/** Every statement against one copy of the controller. -> { name: null | failure } */
async function statements(source, url) {
  const out = {};
  out["no-import"] = await STATEMENTS["no-import"]({ source }).then(() => null, (e) => e.message);
  let run = null;
  try { run = await runCrowd(url); } catch (error) { for (const name of Object.keys(STATEMENTS)) if (name !== "no-import") out[name] = `the crowd did not start: ${error.message}`; return { out, run }; }
  for (const name of Object.keys(STATEMENTS).filter((n) => n !== "no-import")) {
    // A fresh crowd for each statement that steps time, so one statement's frames do not move another's start.
    if (["moves", "out-of-step", "reduced", "placed"].includes(name)) run = await runCrowd(url);
    try { out[name] = { ok: await STATEMENTS[name]({ run, source }) }; } catch (error) { out[name] = error.message; }
  }
  return { out, run };
}

const real = readFileSync(join(CODE, CONTROLLER), "utf8");
const lines = [];
let failed = 0, caught = 0, missed = 0, harness = 0;
const { out } = await statements(real, pathToFileURL(join(CODE, CONTROLLER)).href);
for (const name of Object.keys(STATEMENTS)) {
  const result = out[name];
  if (result === null || result?.ok) lines.push(`PASS  ${name}${result?.ok ? ` -> ${result.ok}` : " -> no import line, no three.js name"}`);
  else { failed += 1; lines.push(`FAIL  ${name} -> ${result}`); }
}
const scratch = mkdtempSync(join(tmpdir(), "crowd-idle-"));
try {
  for (const [i, [expect, label, find, replace]] of FAULTS.entries()) {
    if (real.split(find).length !== 2) { harness += 1; lines.push(`HARNESS ERROR  ${expect}: planted: ${label} -> the fault no longer applies: ${CONTROLLER}: "${find}"`); continue; }
    const source = real.replace(find, replace);
    const file = join(scratch, `fault-${i}.mjs`);
    writeFileSync(file, source);
    const { out: got } = await statements(source, pathToFileURL(file).href);
    const result = got[expect];
    if (result === null || result?.ok) { missed += 1; lines.push(`MISSED  ${expect}: planted: ${label} -> the statement still passes`); }
    else { caught += 1; lines.push(`CAUGHT  ${expect}: planted: ${label} -> ${String(result).split("\n")[0].slice(0, 200)}`); }
  }
} finally { rmSync(scratch, { recursive: true, force: true }); }
for (const line of lines) console.log(line);
console.log(`airport-crowd-idle: ${Object.keys(STATEMENTS).length - failed} checks pass; ${caught} faults caught, ${missed} missed, ${harness} harness errors`);
process.exit(failed || missed || harness ? 1 : 0);
