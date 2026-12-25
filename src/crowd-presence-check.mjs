// A crowd in one world (runtime/world-server/src/runtime-presence-ws.js): who is near whom is worked out once for
// everybody, a connected visitor stays on the world's list and is on it once, the newest of a bunch of movements is the one
// that goes on, and far visitors get fewer updates while more people are seen to move. No sockets, no browser.
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { nodeChecks } from "../tools/behavior/node-checks.mjs";

const require = createRequire(import.meta.url), { createServer } = require("../runtime/world-server/src/server.js"), { createVisitorIndex } = require("../runtime/world-server/src/runtime-presence-interest.js");
const { check, finish } = nodeChecks("crowd-presence"), sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function person(world, { at = [0, 0, 0], ...join } = {}) {
  const frames = [], line = world.presenceWs.attach({ sendFrame: (frame) => frames.push(JSON.parse(JSON.stringify(frame))), closeStream() {}, authResult: null });
  let seq = 0;
  line.onMessage(JSON.stringify({ kind: "join", payload: { bodyKind: "glb-body", position_m: at, ...join } }));
  const go = (position_m, { gait = "walk", joints } = {}) => { seq += 1; line.onMessage(JSON.stringify({ kind: "pose", seq, payload: { poseSnapshot: { payloadSchema: "avatar-pose-snapshot/1", frameKind: seq === 1 ? "keyframe" : "delta", capturedAt_ms: Date.now(), bodyKind: "glb-body", sceneRepresentation: "skinned-mesh", jointSubsetMode: "root-locomotion-only",
    root: { position_m, velocity_mps: [0, 0, 0], yaw_rad: 0, turnRate_radps: 0, grounded: true, gait, jumpPhase: "none", posture: "kinematic" }, ...(joints ? { jointLocalRotations: joints } : {}), quantizationApplied: { positionResolution_mm: 1, quaternionEncoding: "smallest-three-10bit", encodedBytes: 24 } } } })); };
  const id = frames.find((f) => f.kind === "hello").sessionVisitorId;
  return { id, at, frames, go, leave: line.cleanup, poses: (from) => frames.filter((f) => /^pose/.test(f.kind) && (!from || f.sessionVisitorId === from.id)) };
}
async function inWorld(run) {
  const log = console.log; console.log = () => {};
  const world = createServer("a", { bind_port: 0, http_port: 0 });
  try { await run(world, () => world.runtime.getFabricPresence().occupancy.avatars); } finally { console.log = log; await world.closeAll(); }
}
/** Everybody walks on the spot, 15 times a second, for a while. */
async function walk(people, ms) {
  for (let tick = 0, start = Date.now(); Date.now() - start < ms; tick += 1) { for (const p of people) p.go([p.at[0], 0, p.at[2] + 0.01 * (tick % 2)]); await sleep(Math.max(0, start + (tick + 1) * 1000 / 15 - Date.now())); }
}

await check("nearness-once-for-all", "Who is near whom is worked out about five times a second, not once for each movement, and each visitor is compared only with those in the cells around it", () => inWorld(async (world) => {
  const people = Array.from({ length: 20 }, (_, i) => person(world, { at: [i, 0, 0] }));
  await walk(people, 200);
  const before = world.presenceWs.getMetrics().nearnessRuns;
  await walk(people, 1000);
  const runs = world.presenceWs.getMetrics().nearnessRuns - before;
  assert.ok(runs >= 2 && runs <= 8, `nearness was worked out ${runs} times in a second of 300 movements`);
  const index = createVisitorIndex(Array.from({ length: 1000 }, (_, i) => ({ visitorId: i, position_m: [i * 10, 0, 0] })), 15), near = index.near([5000, 0, 0], 48).map((v) => v.visitorId);
  assert.ok(near.length <= 14 && [496, 500, 504].every((id) => near.includes(id)), `${near.length} of 1000 were compared`);
}));

await check("on-the-list-once", "A connected visitor stays on the world's list, a page already on the list is not counted twice, and one that has left does not come back", () => inWorld(async (world, list) => {
  const walker = person(world);
  world.runtime.registerPresence({ player_id: "page-1", display_name: "Page" });
  const stranger = person(world, { listedAs: "page-1", listedSecret: "x".repeat(40) });
  assert.equal(list().length, 3, "a stranger was taken for the page that is on the list");
  stranger.leave();
  world.runtime.departPresence({ player_id: "page-1", reason: "comes again with its secret" });
  const page = person(world, { listedAs: "page-1", listedSecret: "s".repeat(40) });
  world.runtime.registerPresence({ player_id: "page-1", display_name: "Page" });
  assert.deepEqual(list().map((a) => a.player_id).sort(), ["page-1", walker.id].sort(), "the page is on the list twice");
  await walk([walker, page], 4200);
  for (const entry of list()) assert.ok(entry.expires_in_ms > 7500, `${entry.player_id === "page-1" ? "the page" : "the walker"} is connected and would leave the list in ${entry.expires_in_ms} ms`);
  assert.equal(list().length, 2, "a connected visitor left the list");
  assert.ok(!JSON.stringify(walker.frames).includes("page-1"), "a visitor was told the page's own id");
  walker.leave();
  assert.deepEqual(list().map((a) => a.player_id), ["page-1"], "a visitor who left is still on the list");
  world.runtime.departPresence({ player_id: "page-1", reason: "pagehide" });
  await walk([page], 3600);
  assert.deepEqual(list(), [], "a page that left came back on the list");
}));

await check("newest-of-a-bunch", "Of ten movements that arrive at once, the last is where the visitor is seen, with the joints of those before it", () => inWorld(async (world) => {
  const seer = person(world), mover = person(world, { at: [1, 0, 0] });
  mover.go([1, 0, 0]);
  await sleep(80);
  for (let i = 1; i <= 10; i += 1) mover.go([1 + i, 0, 0], { gait: i === 10 ? "idle" : "walk", joints: i === 4 ? { head: [0, 0, 0, 1] } : undefined });
  await sleep(120);
  const seen = seer.poses(mover), last = seen.at(-1).payload.poseSnapshot;
  assert.equal(last.root.position_m[0], 11, `the visitor is seen at ${last.root.position_m[0]} m, not at 11 m`);
  assert.equal(last.root.gait, "idle", "the visitor is still seen walking");
  assert.deepEqual(last.jointLocalRotations, { head: [0, 0, 0, 1] }, "a joint of a skipped movement was lost");
  assert.ok(seen.length <= 4, `${seen.length} of 11 movements went on; the uplink limit is not kept`);
}));

await check("more-are-seen-to-move", "In a crowd of 40, the nearest are seen at every step, and twelve or more move steadily", () => inWorld(async (world) => {
  const seer = person(world), crowd = Array.from({ length: 39 }, (_, i) => person(world, { at: [i < 20 ? 1 + i * 0.5 : 27 + (i - 20) * 0.5, 0, 0] })), all = [seer, ...crowd];
  await walk(all, 1000);
  const start = seer.frames.length;
  await walk(all, 3000);
  const rates = crowd.map((p) => seer.frames.slice(start).filter((f) => f.sessionVisitorId === p.id && /^pose/.test(f.kind)).length / 3);
  assert.ok(rates[0] >= 12, `the nearest visitor is seen ${rates[0].toFixed(1)} times a second`);
  assert.ok(rates.filter((r) => r >= 5).length >= 12, `only ${rates.filter((r) => r >= 5).length} others are seen to move steadily`);
  assert.ok(rates.reduce((a, b) => a + b) <= 121, "a visitor gets more than 120 updates a second");
}));

await check("ring-limit-kept", "A visitor 30 m away is seen four times a second, the limit of that ring, one at 2 m at every step, and a far visitor who stops is seen where they stopped", () => inWorld(async (world) => {
  const seer = person(world), near = person(world, { at: [2, 0, 0] }), far = person(world, { at: [30, 0, 0] });
  await walk([seer, near, far], 600);
  const from = seer.frames.length;
  await walk([seer, near, far], 3000);
  const rate = (p) => seer.frames.slice(from).filter((f) => f.sessionVisitorId === p.id && /^pose/.test(f.kind)).length / 3;
  assert.ok(rate(near) >= 12, `the near visitor is seen ${rate(near).toFixed(1)} times a second`);
  assert.ok(rate(far) >= 3 && rate(far) <= 5, `the far visitor is seen ${rate(far).toFixed(1)} times a second; the ring's limit is 4`);
  far.go([31, 0, 0], { gait: "idle" });
  await sleep(600);
  assert.equal(seer.poses(far).at(-1).payload.poseSnapshot.root.position_m[0], 31, "the far visitor's stop was not seen");
}));

const WS = "runtime/world-server/src/runtime-presence-ws.js", NEAR = "runtime/world-server/src/runtime-presence-interest.js";
const fault = (statement, name, file, find, replace, expect) => ({ statement, name, expect, edits: [{ file, find, replace }] });
await finish({ checkFile: "src/crowd-presence-check.mjs", faults: [
  fault("nearness-once-for-all", "nearness is worked out for every movement", WS, "if (nearnessIsDue(at)) refreshNearness(at); else deliverPose(session, at);", "refreshNearness(at);", /nearness was worked out \d+ times/),
  fault("nearness-once-for-all", "every visitor is compared with everybody", NEAR, "if ((x1 - x0 + 1) * (z1 - z0 + 1) > cells.size)", "if (true)", /of 1000 were compared/),
  fault("on-the-list-once", "a connected visitor's entry is not renewed", WS, "nowMs - session.listedAt_ms >= LIST_RENEW_MS", "false", /would leave the list in|left the list/),
  fault("on-the-list-once", "a page is listed again under its connection's id", WS, "player_id : session.listedAs || session.sessionVisitorId", "player_id : session.sessionVisitorId", /on the list twice/),
  fault("newest-of-a-bunch", "the first of a bunch goes on and the rest are dropped", WS, "        if (session.latest && seq <= session.latest.seq) return;", "        if (session.latest && (seq <= session.latest.seq || nowMs - session.lastUplink_ms < 48)) return;", /not at 11 m/),
  fault("newest-of-a-bunch", "a subscriber that missed movements gets only the last change", WS, "? snapshot : source.whole;", "? snapshot : snapshot;", /joint of a skipped movement/),
  fault("ring-limit-kept", "the ring's limit is announced and not kept", WS, "if (!info.everyUpdate && nowMs < pair.nextDue_ms) continue;", "", /the ring's limit is 4/),
  fault("more-are-seen-to-move", "the nearest take the whole budget", NEAR, "const STEADY_PPS = 6;", "const STEADY_PPS = 0;", /others are seen to move steadily/),
] });
