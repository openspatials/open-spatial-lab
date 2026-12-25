// What a page is made to do by what strangers send it: items another visitor wears, model files that ask for far more than
// they hold, and clocks that are set while people walk. No browser. The server's side is hostile-visitor-check.mjs.
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { nodeChecks } from "../tools/behavior/node-checks.mjs";
import { createLivePresenceChannel } from "../web/live-adapter-live-channel.mjs";
import { createPeerSmoother } from "../web/live-adapter-peer-smoothing.mjs";
import { createInterpolationBuffer } from "../runtime/scene-core/public/net/interpolation-buffer.mjs";
import { packPoseSnapshot } from "../runtime/scene-core/public/net/pose-quantizer.mjs";
import { gltfToLayer } from "../runtime/scene-core/public/import/gltf/to-scene.mjs";
import { pose, sleep, until, visitor } from "./hostile-visitor-kit.mjs";

const { createServer } = createRequire(import.meta.url)("../runtime/world-server/src/server.js");
const { check, finish } = nodeChecks("hostile-content", { alone: true });
async function inWorld(run) {
  const log = console.log; console.log = () => {};
  const built = createServer("a", { bind_port: 0, http_port: 0 });
  await new Promise((done) => built.server.listen(0, "127.0.0.1", done));
  try { await run({ port: built.server.address().port }); } finally { console.log = log; await built.closeAll(); }
}

await check("own-catalog", "What another visitor wears is taken from this page's own catalog: no address of theirs, and no empty item", () => inWorld(async (lab) => {
  const heard = [], hat = { itemId: "hat", mode: "worn", assetUri: "/assets/hat.glb" };
  const channel = createLivePresenceChannel({ getEndpointKey: () => "a", urlFor: () => `ws://127.0.0.1:${lab.port}/presence`, catalog: () => [hat], locationLike: null });
  channel.onmessage = ({ data }) => heard.push(data);
  const before = await visitor(lab, "bob", { join: { avatarRecord: { avatar_variant: { not: "a word" }, equippedItems: [null, 7, { ...hat, assetUri: "http://eve.example/track.glb" }] } } });
  channel.postMessage({ type: "player-pose", client_id: "me", location_id: "l", position: [0, 0, 0], rotation_y: 0 });
  await until(() => channel.debug().connected, "the page did not join");
  const eve = await visitor(lab, "eve", { join: { avatarRecord: { avatar_variant: "y-bot", equippedItems: [null, { itemId: "hat", assetUri: "http://eve.example/track.glb" }, { itemId: "hat" }, { itemId: "unknown", assetUri: "http://eve.example/x.glb" }] } } });
  for (const who of [before, eve]) { who.raw({ kind: "pose", seq: 1, payload: { poseSnapshot: pose([1, 0, 1]) } }); await until(() => heard.some((m) => m.type === "player-pose" && m.client_id === who.id && m.seq === 1), `${who.name} is not seen`); }
  channel.close();
  for (const message of heard.filter((m) => m.type === "player-pose")) assert.deepEqual(message.equippedItems, [hat], `the page is told to draw ${JSON.stringify(message.equippedItems)}`);
  assert.equal(heard.find((m) => m.client_id === before.id).avatar_variant, null, "an avatar's name that is no word was passed on");
  before.ws.close(); eve.ws.close();
}));

await check("server-clock-set", "Visitors see each other move on when the server's clock is set back", () => inWorld(async (lab) => {
  const ann = await visitor(lab, "ann"), crowd = [], real = Date.now;
  for (let i = 0; i < 8; i += 1) crowd.push(await visitor(lab, `walker ${i}`, { at: [2, 0, i / 5] }));
  const walk = async (steps) => { const from = ann.frames.length; for (let i = 0; i < steps; i += 1) { for (const one of crowd) one.go([2, 0, i / 100]); await sleep(60); } await sleep(200); return ann.of("pose", null, from).length; };
  const before = await walk(15);
  let after;
  // A limit that counts in seconds of the clock is full after the first few steps, and stays so for an hour.
  try { Date.now = () => real() - 3600000; await walk(50); after = await walk(15); } finally { Date.now = real; }
  assert.ok(before >= 20, `too slow to judge: ${before} of 120 steps`);
  assert.ok(after >= before / 3, `ann got ${before} of the walkers' steps, and ${after} after the clock was set back an hour`);
}));

await check("page-clock-set", "Another visitor is drawn where they are when this page's clock is set back", () => {
  for (const back of [2, 60, 3600]) {
    const smoother = createPeerSmoother({ createInterpolationBuffer }), speed = 1.4, set = 10000, clock = (t) => 5e6 + (t < set ? t : t - back * 1000);
    let worst = 0, sent = -1;
    for (let t = 0; t < 30000; t += 1000 / 60) {
      const n = Math.floor(t / 66.7);
      if (n !== sent) { sent = n; smoother.push("o", packPoseSnapshot({ jointSubsetMode: "root-locomotion-only", capturedAt_ms: 9e6 + n * 66.7, root: { position_m: [0, 0, speed * n * 0.0667], velocity_mps: [0, 0, speed], yaw_rad: 0, gait: "walk" } }), n + 1, clock(t)); }
      const place = smoother.placeOf("o", clock(t));
      if (place && t > set + 5000) worst = Math.max(worst, t / 1000 - place.position[2] / speed);
    }
    assert.ok(worst <= 0.6, `${back} s back: the other is drawn up to ${worst.toFixed(2)} s late`);
  }
});

const SPLAT = "KHR_gaussian_splatting", FLOAT = 5126;
/** A splat file with `n` splats from few bytes: with a stride of 4 bytes, one short run of numbers serves every splat. */
function splats({ n, nodes = 1, change = () => {} }) {
  const data = new Uint8Array(new Float32Array(n + 4).fill(0.5).buffer), list = (type) => ({ bufferView: 0, componentType: FLOAT, type, count: n });
  const json = { asset: { version: "2.0" }, extensionsUsed: [SPLAT], buffers: [{ byteLength: data.length, uri: "splats.bin" }], bufferViews: [{ buffer: 0, byteOffset: 0, byteLength: data.length, byteStride: 4 }],
    accessors: [list("VEC3"), list("VEC4"), list("VEC3"), list("SCALAR"), list("VEC3")],
    meshes: [{ primitives: [{ mode: 0, attributes: { POSITION: 0, [`${SPLAT}:ROTATION`]: 1, [`${SPLAT}:SCALE`]: 2, [`${SPLAT}:OPACITY`]: 3, [`${SPLAT}:SH_DEGREE_0_COEF_0`]: 4 }, extensions: { [SPLAT]: { kernel: "ellipse", colorSpace: "srgb_rec709_display" } } }] }],
    nodes: Array.from({ length: nodes }, (_, i) => ({ mesh: 0, translation: [i, 0, 0] })), scenes: [{ nodes: Array.from({ length: nodes }, (_, i) => i) }], scene: 0 };
  change(json);
  return { source: { text: JSON.stringify(json), uri: "http://x/a.gltf" }, resolve: async () => data };
}
/** Opens a file and counts the memory asked for in lists of numbers. */
async function open(file) {
  const real = globalThis.Float32Array;
  let asked = 0, error = null;
  globalThis.Float32Array = new Proxy(real, { construct(target, args, made) { if (typeof args[0] === "number") { asked += 4 * args[0]; if (asked > 4e8) throw new Error("the check ends here: over 400 MB asked for"); } return Reflect.construct(target, args, made === globalThis.Float32Array ? target : made); } });
  try { await gltfToLayer(file.source, { resolve: file.resolve, mode: "report" }); } catch (e) { error = e.message; } finally { globalThis.Float32Array = real; }
  return { error, mb: Math.round(asked / 1e6) };
}

await check("small-file-large-list", "A small model file that names a list of numbers it does not hold is refused before the memory is asked for", async () => {
  assert.equal((await open(splats({ n: 100 }))).error, null, "a good file is refused");
  const huge = (type) => ({ componentType: FLOAT, type, count: 150_000_000 });
  const files = {
    "a splat's size list": (j) => { j.accessors[2] = huge("VEC3"); },
    "an attribute nobody reads": (j) => { j.accessors.push(huge("VEC4")); j.meshes[0].primitives[0].attributes._JUNK = 5; },
    "a mesh's normals": (j) => { j.extensionsUsed = []; j.accessors.push(huge("VEC3")); j.meshes[0].primitives = [{ attributes: { POSITION: 0, NORMAL: 5 } }]; },
    "a list of a type that does not exist": (j) => { j.accessors[2] = huge("constructor"); },
  };
  for (const [name, change] of Object.entries(files)) { const { error, mb } = await open(splats({ n: 4, change })); assert.ok(mb < 200 && error, `${name}: ${mb} MB were asked for`); }
  assert.match((await open(splats({ n: 4, change: (j) => { for (const a of j.accessors) a.count = "4"; } }))).error ?? "", /whole number/, "a count that is a word is taken");
});

await check("one-field-many-places", "One splat field placed many times counts at each place", async () => {
  assert.equal((await open(splats({ n: 1000, nodes: 20 }))).error, null, "a field at 20 places is refused");
  assert.match((await open(splats({ n: 100_000, nodes: 200 }))).error ?? "opened", /splats are placed/, "100,000 splats at 200 places are opened");
});

const WS = "runtime/world-server/src/runtime-presence-ws.js", CHANNEL = "web/live-adapter-live-channel.mjs", GLTF = "runtime/scene-core/public/import/gltf/to-scene.mjs";
const fault = (statement, name, file, find, replace, expect) => ({ statement, name, expect, edits: [{ file, find, replace }] });
await finish({ checkFile: "src/hostile-content-check.mjs", faults: [
  fault("own-catalog", "a newcomer's items are passed on as they come", CHANNEL, "peers.set(id, { record: ownRecord(message.payload?.avatarRecord),", "peers.set(id, { record: message.payload?.avatarRecord,", /told to draw/),
  fault("own-catalog", "the items of those already there are passed on as they come", CHANNEL, "const record = ownRecord(peer.avatarRecord);", "const record = peer.avatarRecord;", /told to draw/),
  fault("server-clock-set", "the server counts with the time of day", WS, "const clock = () => Math.round(STARTED_MS + performance.now());", "const clock = () => Date.now();", /after the clock was set back/),
  { statement: "page-clock-set", name: "trips and waits measured before the clock was set are kept", expect: /s late/, edits: [
    { file: "web/live-adapter-peer-smoothing.mjs", find: "received_ms >= t.at && received_ms - t.at <", replace: "received_ms - t.at <" },
    { file: "web/live-adapter-peer-smoothing.mjs", find: "Math.max(0, now_ms - (clock.sampled ?? now_ms))", replace: "(now_ms - (clock.sampled ?? now_ms))" }] },
  fault("small-file-large-list", "a list is made at the length it says", GLTF, "if (Math.max(bytes, emptyBytes) > activeLimits.maxDecompressedBytes)", "if (false)", /MB were asked for/),
  fault("small-file-large-list", "a count may be a word", GLTF, "if (!Number.isInteger(count) || count < 0)", "if (false)", /a count that is a word/),
  fault("one-field-many-places", "places are not counted", GLTF, "if (placedSplats > activeLimits.maxVertices)", "if (false)", /at 200 places are opened/),
] });
