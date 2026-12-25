// Another visitor walking, as the main demo's own page draws them: between two updates the avatar is on its way, not
// standing at the last place it was sent. The timing rules (no long step, no overshoot,
// no slide through a portal) are proved in Node at 60 frames a second (src/peer-smoothing-check.mjs); this check proves that
// the page uses them. It counts places, not frames a second, so a slow machine does not change the answer.
// Run: node tools/behavior/peer-walking.check.mjs [--faults]
import { createLivePresenceChannel } from "../../web/live-adapter-live-channel.mjs";
import { expect, runBehavior, sleep, waitUntil } from "./kit.mjs";

const UPDATES = 6, WALK = 1.4, HALF = 2, LEG_S = (2 * HALF) / WALK, STOP_S = 1.5, LINE_Z = -1.6;
/** Back and forth on one line in front of the page's own avatar, with a stop at each end. */
function walkAt(seconds) {
  const leg = Math.floor(seconds / (LEG_S + STOP_S)), into = seconds - leg * (LEG_S + STOP_S), way = leg % 2 ? -1 : 1;
  return { x: way * (Math.min(into, LEG_S) * WALK - HALF), yaw: way * Math.PI / 2, moving: into < LEG_S };
}

/** A visitor without a browser, over the world server's own stream. Every place it sends is kept. */
function walkingVisitor(front) {
  const sent = [], start = performance.now();
  const channel = createLivePresenceChannel({ getEndpointKey: () => "lobby", urlFor: () => `${front.replace("http", "ws")}/api/lobby/presence` });
  const step = () => {
    const { x, yaw, moving } = walkAt((performance.now() - start) / 1000);
    sent.push(x);
    channel.postMessage({ type: "player-pose", location_id: "location-lobby", display_name: "Walker", avatar_variant: "collection-sophie", equippedItems: [], position: [x, 0, LINE_Z], rotation_y: yaw,
      locomotion: { moving, movement_mode: moving ? "walk" : "idle", speed_mps: moving ? WALK : 0, grounded: true } });
  };
  const timer = setInterval(step, 1000 / UPDATES);
  return { sent, stop() { clearInterval(timer); channel.close(); } };
}

async function walkStatement(ctx) {
  const page = await ctx.visit(`${ctx.lab.front}/index.html?role=player&intro=bypass&presence=live`), visitor = walkingVisitor(ctx.lab.front);
  try {
    await waitUntil(() => page.evaluate(() => window.__assembly.peerAvatars().some((peer) => peer.rendered && peer.settled !== false)), "the other visitor is not drawn", { limitMs: 90000 });
    await sleep(2000);
    // Read after the page's own frame, so that what is read is what was drawn.
    await page.evaluate(() => {
      const places = window.__peerPlaces = [];
      const look = () => { const [peer] = window.__assembly.peerAvatars(); if (peer?.position) places.push(peer.position[0]); requestAnimationFrame(look); };
      requestAnimationFrame(look);
    });
    // Two ends of the walk at least, and enough frames on the way: a page drawn in software makes two or three a second.
    const seen = () => page.evaluate((edge) => { let ends = 0, side = 0, way = 0; for (const x of window.__peerPlaces) { const at = x > edge ? 1 : x < -edge ? -1 : 0; if (at && at !== side) { side = at; ends += 1; } if (Math.abs(x) < edge - 0.1) way += 1; } return { ends, way }; }, HALF - 0.05);
    await waitUntil(async () => { const { ends, way } = await seen(); return ends >= 3 && way >= 40; }, async () => `the walk was not seen: ${JSON.stringify(await seen())}`, { limitMs: 120000 });
    const places = await page.evaluate(() => window.__peerPlaces);
    const onTheWay = places.filter((x) => Math.abs(x) < HALF - 0.15), stood = onTheWay.filter((x) => visitor.sent.some((s) => Math.abs(s - x) < 0.002));
    expect(stood.length / onTheWay.length < 0.25, `between updates the avatar stands still: ${stood.length} of ${onTheWay.length} frames show it exactly where an update put it`);
    return `${onTheWay.length} frames on the way, ${stood.length} of them at a place that was sent`;
  } finally { visitor.stop(); }
}

const statements = [
  { id: "walks-between-updates", says: "At six updates a second the page draws another visitor on the way between two places", run: walkStatement },
];
const STATE = "web/application-state.mjs", SCENE = "web/scene-runtime-controller.mjs";
const faults = [
  // The first form of this feature: every Node check passed, and the page never asked for the smoothed place.
  { statement: "walks-between-updates", name: "the page's runtime object has no livePeerPlace, and its absence is passed over", expect: /between updates the avatar stands still/,
    edits: [{ file: STATE, find: "      livePeerPlace: clientId => live.livePeerPlace(clientId),\n", replace: "" }, { file: SCENE, find: "runtime()?.livePeerPlace(clientId)", replace: "runtime()?.livePeerPlace?.(clientId)" }] },
  { statement: "walks-between-updates", name: "the frame loop does not place the visitors", expect: /between updates the avatar stands still/,
    edits: [{ file: "web/movement-camera-controller.mjs", find: "stepFrame(...frame); sceneRuntime.placePeers?.();", replace: "stepFrame(...frame);" }] },
];

await runBehavior({ title: "peer-walking", firstPort: 29730, statements, faults });
