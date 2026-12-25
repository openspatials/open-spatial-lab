// Another visitor between two updates (web/live-adapter-peer-smoothing.mjs, over the engine's interpolation buffer): at six
// updates a second the drawn avatar walks no faster than the visitor, a stop stays a stop, a jump is not a slide, and
// the page puts the avatar there before each frame. A pretend clock, no server, no browser.
import assert from "node:assert/strict";
import { nodeChecks } from "../tools/behavior/node-checks.mjs";
import { createInterpolationBuffer } from "../runtime/scene-core/public/net/interpolation-buffer.mjs";
import { packPoseSnapshot } from "../runtime/scene-core/public/net/pose-quantizer.mjs";
import { createPeerSmoother } from "../web/live-adapter-peer-smoothing.mjs";
import { createPeerAvatarPresentation } from "../web/peer-avatar-presentation.mjs";

const { check, finish } = nodeChecks("peer-smoothing");
const FRAME = 1000 / 60, SEND = 1000 / 15, WALK = 1.4;
/**
 * A visitor who sends 15 places a second to a world server that passes on `rate` of them, each a little late, as the server
 * does (runtime-presence-ws.js): one that is due goes at once, and the newest unsent one goes at the next 200 ms tick.
 * `motion(t)` gives { z, speed }; `mine(t)` is the watching machine's clock. Returns what is drawn at each frame.
 */
function watch(motion, { rate = 6, until = 6000, mine = (now) => now } = {}) {
  const smoother = createPeerSmoother({ createInterpolationBuffer }), arrivals = [], drawn = [], late = (n) => 20 + 15 * Math.sin(n * 2.4);
  let due = 0, unsent = null, seq = 0, tick = 200;
  const pass = (pose, now) => { due = Math.max(due, now - 500 / rate) + 1000 / rate; arrivals.push({ at: now + late(arrivals.length), ...pose }); unsent = null; };
  let before = null;
  for (let n = 0; n * SEND < until; n += 1) {
    const now = n * SEND, { z, speed } = motion(now);
    while (tick <= now) { if (unsent && tick >= due) pass(unsent, tick); tick += 200; }
    if (before && before.z === z && before.speed === speed) continue;
    before = { z, speed };
    const pose = { seq: ++seq, z, snapshot: packPoseSnapshot({ jointSubsetMode: "root-locomotion-only", capturedAt_ms: 50000 + now, root: { position_m: [0, 0, z], velocity_mps: [0, 0, speed], yaw_rad: 0, gait: speed ? "walk" : "idle" } }) };
    if (now >= due) pass(pose, now); else unsent = pose;
  }
  while (unsent) { if (tick >= due) pass(unsent, tick); tick += 200; }
  for (let now = 0, next = 0; now < until; now += FRAME) {
    for (; next < arrivals.length && arrivals[next].at <= now; next += 1) smoother.push("other", arrivals[next].snapshot, arrivals[next].seq, mine(arrivals[next].at));
    const place = smoother.placeOf("other", mine(now));
    if (place) drawn.push({ now, z: place.position[2], moving: place.locomotion.moving });
  }
  return { drawn, arrivals };
}
const steps = (drawn) => drawn.slice(1).map((d, i) => ({ now: d.now, step: d.z - drawn[i].z }));
const walkFrom = (start, end = Infinity) => (t) => ({ z: WALK * (Math.min(t, end) - Math.min(t, start)) / 1000, speed: t >= start && t < end ? WALK : 0 });

await check("no-step-longer-than-the-walk", "At six updates a second the avatar moves at every frame, never back, and never farther than the walk allows", () => {
  for (const rate of [6, 15]) {
    const { drawn, arrivals } = watch(walkFrom(1000), { rate }), all = steps(drawn), longest = all.reduce((a, b) => (b.step > a.step ? b : a)), allowed = WALK * FRAME / 1000 * 1.15 + 0.001;
    if (rate === 6) assert.ok(arrivals.length > 28 && arrivals.length < 34, `${arrivals.length} updates in five seconds`);
    assert.ok(longest.step <= allowed, `a drawn step of ${(longest.step * 1000).toFixed(0)} mm at ${longest.now.toFixed(0)} ms; the walk allows ${(allowed * 1000).toFixed(0)} mm`);
    assert.ok(all.every((s) => s.step > -0.001), `the avatar was drawn going back ${(-Math.min(...all.map((s) => s.step)) * 1000).toFixed(0)} mm`);
    assert.ok(all.filter((s) => s.now > 2000).every((s) => s.step > WALK * FRAME / 1000 * 0.6), "the avatar stood still between two updates");
    const behind = drawn.at(-1).now / 1000 * WALK - WALK - drawn.at(-1).z;
    assert.ok(behind / WALK < (rate === 6 ? 0.36 : 0.2), `the avatar is drawn ${(behind / WALK * 1000).toFixed(0)} ms late at ${rate} updates a second`);
  }
});

await check("a-stop-does-not-overshoot", "A visitor who stops is never drawn past the place, and is there within a second", () => {
  for (let extra = 0; extra < 400; extra += 40) {
    const { drawn } = watch(walkFrom(1000, 3000 + extra)), end = WALK * (2000 + extra) / 1000, farthest = Math.max(...drawn.map((d) => d.z));
    assert.ok(farthest <= end + 0.005, `drawn ${((farthest - end) * 100).toFixed(0)} cm past the stop`);
    const settled = drawn.find((d) => d.now >= 4000 + extra);
    assert.ok(Math.abs(settled.z - end) < 0.02 && !settled.moving, `a second after the stop the avatar is ${((end - settled.z) * 100).toFixed(0)} cm short, ${settled.moving ? "walking" : "still"}`);
  }
});

await check("a-jump-is-not-a-slide", "A visitor who jumps across the room through a portal is drawn at one end or the other, never between", () => {
  const { drawn } = watch((t) => ({ z: walkFrom(1000)(t).z + (t >= 3000 ? 8 : 0), speed: walkFrom(1000)(t).speed }));
  const between = drawn.filter((d) => d.z > 3.2 && d.z < 10.7);
  assert.equal(between.length, 0, `the avatar slid across the room for ${between.length} frames`);
  assert.ok(drawn.some((d) => d.now < 3500 && d.z >= 10.7), "the avatar was not drawn at the far end within half a second");
  assert.equal(steps(drawn).filter((s) => s.step > 1).length, 1, "the avatar jumped more than once");
});

/** Two seconds one way, a second's rest, two seconds back. */
const pacing = (t) => { const n = Math.floor(t / 3000), into = Math.min(t - n * 3000, 2000), speed = t - n * 3000 < 2000 ? (n % 2 ? -WALK : WALK) : 0; return { z: WALK * (n % 2 ? 2000 - into : into) / 1000, speed }; };
await check("two-clocks-never-agree", "The walk stays smooth and no later when the two machines' clocks run at different speeds, or when one of them is set anew", () => {
  // `settle`: after a clock is set, one jump is allowed, and two seconds to be right again.
  for (const [name, mine, until, settle] of [["2 % fast", (t) => t * 1.022, 60000], ["2 % slow", (t) => t * 0.978, 60000], ["0.005 % fast for two hours", (t) => t * 1.00005, 7200000], ["set back 2 s", (t) => t - (t > 20500 ? 2000 : 0), 40000, 20500], ["set forward 2 s", (t) => t + (t > 20500 ? 2000 : 0), 40000, 20500]]) for (const rate of [6, 15]) {
    const { drawn } = watch(pacing, { rate, until, mine }), all = steps(drawn).filter((s) => s.now > 5000 && !(settle && s.now >= settle && s.now < settle + 2500)), longest = all.reduce((most, s) => Math.max(most, Math.abs(s.step)), 0);
    assert.ok(longest < 0.045, `${name}, ${rate} updates a second: a drawn step of ${(longest * 1000).toFixed(0)} mm`);
    const late = drawn.filter((d) => d.now > until - 12000).reduce((worst, d) => { for (let behind = 0; behind <= 3000; behind += 20) if (Math.abs(pacing(Math.max(0, d.now - behind)).z - d.z) < 0.03) return Math.max(worst, behind); return 3000; }, 0);
    assert.ok(late <= 480, `${name}, ${rate} updates a second: the avatar is drawn ${late} ms late`);
  }
});

await check("placed-before-each-frame", "The page puts each visitor at the smoothed place, and leaves one with no live updates where they are", async () => {
  const put = new Map(), owner = createPeerAvatarPresentation({ isPlayer: true, getLocalAvatar: () => ({ position: [9, 0, 9], rotation_y: 0 }), variants: { chosen: {} }, logLine() {},
    livePlace: (id) => (id === "live" ? { position: [0, 0, 1.5], rotation_y: 0.5, locomotion: { moving: true } } : null),
    createLayer: () => { const layer = { ready: Promise.resolve(), status: { avatar_variant: "chosen" }, isSettled: () => true, setAvatar(pose) { this.id = pose.avatar_id; }, placeAvatar(place) { put.set(this.id, place); }, dispose() {} }; return layer; } });
  owner.sync({ peer_players: ["live", "tab"].map((id) => ({ client_id: id, avatar_id: id, co_present: true, position: [0, 0, 2], rotation_y: 0, avatar_variant: "chosen" })) });
  await new Promise((r) => setTimeout(r, 20));
  owner.place();
  assert.deepEqual([...put.keys()], ["live"], `placed: ${[...put.keys()].join(", ") || "nobody"}`);
  assert.deepEqual([put.get("live").position, put.get("live").locomotion.moving], [[0, 0, 1.5], true]);
  owner.dispose();
});

const BUFFER = "runtime/scene-core/public/net/interpolation-buffer.mjs", SMOOTH = "web/live-adapter-peer-smoothing.mjs", PEERS = "web/peer-avatar-presentation.mjs";
const fault = (statement, name, file, find, replace, expect) => ({ statement, name, expect, edits: [{ file, find, replace }] });
await finish({ checkFile: "src/peer-smoothing-check.mjs", faults: [
  fault("no-step-longer-than-the-walk", "the avatar is pulled toward the newest place at every update, as before", BUFFER, "drawn.map((v, axis) => v - now[axis])", "drawn.map((v, axis) => v - nextPos[axis])", /a drawn step of|going back/),
  fault("no-step-longer-than-the-walk", "the drawn clock does not wait for a slow visitor's next update", SMOOTH, "Math.max(...clock.waits) + PEER_SMOOTHING.margin_ms", "0", /a drawn step of|stood still/),
  fault("a-stop-does-not-overshoot", "the way ahead is guessed", SMOOTH, "maxExtrapolation_ms: 0", "maxExtrapolation_ms: 150", /cm past the stop/),
  fault("a-jump-is-not-a-slide", "a jump is drawn as a walk", BUFFER, "if (moved_m > cfg.snapThreshold_m +", "if (false && moved_m > cfg.snapThreshold_m +", /slid across the room/),
  fault("two-clocks-never-agree", "the clock difference can only fall, three milliseconds an update, as before", SMOOTH, "Math.max(clock.offset - reach, Math.min(clock.offset + reach, quickest))", "Math.max(clock.offset - 3, Math.min(clock.offset, quickest))", /a drawn step of|ms late/),
  fault("two-clocks-never-agree", "a clock that was set is followed a little at a time", SMOOTH, "Math.abs(quickest - clock.offset) > PEER_SMOOTHING.clock_set_ms", "false", /set (back|forward) 2 s.*(a drawn step of|ms late)/),
  fault("placed-before-each-frame", "the smoothed place is not used", PEERS, "if (live) layer.placeAvatar(", "if (false) layer.placeAvatar(", /placed: nobody/),
] });
