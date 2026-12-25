// What a page does when a stranger stands beside its player: a stranger's record may hold an empty item, or an item with an
// address the stranger chose. The page draws them, loads nothing from there, and goes on drawing whoever comes next.
// The same rules without a browser: src/hostile-content-check.mjs.
// Run: node tools/behavior/stranger.check.mjs [--faults]
import { createServer } from "node:http";
import { pose } from "../../src/hostile-visitor-kit.mjs";
import { expect, runBehavior, sleep, waitUntil } from "./kit.mjs";

/** A visitor without a browser, over the world server's own stream, wearing what it says it wears. */
async function stranger(front, name, at, equippedItems) {
  const line = new WebSocket(`${front.replace("http", "ws")}/api/lobby/presence`);
  await new Promise((done, fail) => { line.onopen = done; line.onerror = () => fail(new Error(`${name} cannot open a line`)); });
  line.send(JSON.stringify({ kind: "join", payload: { bodyKind: "glb-body", displayName: name, position_m: at, avatarRecord: { avatar_variant: "collection-sophie", equippedItems } } }));
  let seq = 0;
  const timer = setInterval(() => line.send(JSON.stringify({ kind: "pose", seq: ++seq, payload: { poseSnapshot: pose([at[0], 0, at[2] + (seq % 2) / 20]) } })), 300);
  return { stop() { clearInterval(timer); line.close(); } };
}
const open = (ctx) => ctx.visit(`${ctx.lab.front}/index.html?role=player&intro=bypass&presence=live`);
const facts = (page) => page.evaluate(() => { const peers = window.__assembly.peerAvatars(); return { known: peers.length, drawn: peers.filter((peer) => peer.rendered && peer.settled !== false).length }; });
const LONG = { limitMs: 120000 };

/** Somebody else's machine: it notes what is asked of it. */
async function elsewhere() {
  const asked = [], server = createServer((request, response) => { asked.push(request.url); response.writeHead(404, { "Access-Control-Allow-Origin": "*" }); response.end(); });
  await new Promise((done) => server.listen(0, "127.0.0.1", done));
  return { asked, base: `http://127.0.0.1:${server.address().port}`, close: () => server.close() };
}

const statements = [
  { id: "nothing-from-a-stranger", says: "The page draws a stranger and loads nothing from an address the stranger chose", run: async (ctx) => {
    const page = await open(ctx), place = await elsewhere();
    const item = (itemId) => ({ itemId, mode: "worn", attachmentPoint: "head", assetUri: `${place.base}/${itemId}.glb`, localTransform: { position: [0, 0, 0], quaternion: [0, 0, 0, 1], scale: [1, 1, 1] } });
    const eve = await stranger(ctx.lab.front, "Eve", [1, 0, -1.6], [item("my-own-thing"), item("equip-crown")]);
    try {
      await waitUntil(async () => place.asked.length || (await facts(page)).drawn >= 1, "the stranger is not drawn", LONG);
      await sleep(6000);
      expect(!place.asked.length, `the page asked the stranger's own machine for ${place.asked[0]}`);
      return "the stranger is drawn; nothing was asked of their machine";
    } finally { eve.stop(); place.close(); }
  } },
  { id: "empty-item", says: "A stranger who wears an empty item does not keep the page from drawing the next visitor", run: async (ctx) => {
    const page = await open(ctx), eve = await stranger(ctx.lab.front, "Eve", [1, 0, -1.6], [null]);
    let bob = null;
    try {
      await waitUntil(async () => (await facts(page)).known >= 1, "the page never heard of the stranger", LONG);
      bob = await stranger(ctx.lab.front, "Bob", [-1, 0, -1.6], []);
      await waitUntil(async () => (await facts(page)).drawn >= 2, async () => { const { known, drawn } = await facts(page); return `the page knows ${known} visitors and draws ${drawn} of 2`; }, LONG);
      return "both visitors are drawn";
    } finally { eve.stop(); bob?.stop(); }
  } },
];
const CHANNEL = "web/live-adapter-live-channel.mjs";
const asSent = [{ file: CHANNEL, find: "const record = ownRecord(peer.avatarRecord);", replace: "const record = peer.avatarRecord;" }, { file: CHANNEL, find: "record: ownRecord(message.payload?.avatarRecord),", replace: "record: message.payload?.avatarRecord," }];
const faults = [
  { statement: "nothing-from-a-stranger", name: "a stranger's items are worn as they were sent", expect: /asked the stranger's own machine/, edits: asSent },
  { statement: "empty-item", name: "an empty item is passed on to the avatars", expect: /draws [01] of 2/, edits: asSent },
];

await runBehavior({ title: "stranger", firstPort: 29790, statements, faults });
