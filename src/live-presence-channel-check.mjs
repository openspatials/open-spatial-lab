// Two visitors of one world, each with the page's own peer reducer, joined by the world server's /presence stream
// (web/live-adapter-live-channel.mjs): each sees the other move and stop, a lost connection is joined again, and
// nothing is opened unless the page asks for it. Everything runs on 127.0.0.1.
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { nodeChecks } from "../tools/behavior/node-checks.mjs";
import { createLivePresenceChannel } from "../web/live-adapter-live-channel.mjs";
import { createPeerPresenceReducer } from "../web/live-adapter-peer-presence-reducer.mjs";
import { livePresenceAsked, presenceSessionModeForHost } from "../web/live-adapter-presence-transport.mjs";

const require = createRequire(import.meta.url), { createServer } = require("../runtime/world-server/src/server.js");
const { check, finish } = nodeChecks("live-presence-channel");
const WORLD = { location_id: "location-a", world_id: "world-a" };
const until = async (test, what, limit = 3000) => { for (const start = Date.now(); Date.now() - start < limit;) { const found = test(); if (found) return found; await new Promise((r) => setTimeout(r, 10)); } throw new Error(`timed out: ${what}`); };

function visitor(name, url, record = {}) {
  const sockets = [], avatar = { avatar_id: `private-${name}`, display_name: name, position: [0, 0, 0], rotation_y: 0, avatar_variant: "y-bot", equippedItems: [], ...record }, controls = { moving: false };
  let reducer;
  const channel = createLivePresenceChannel({ getEndpointKey: () => "a", urlFor: () => url, listedAs: `private-${name}`, onLeave: (playerId) => reducer.removeDepartedPlayer({ playerId }),
    createWebSocket: (address) => { const socket = new WebSocket(address); sockets.push(socket); return socket; } });
  reducer = createPeerPresenceReducer({ clientMode: "player", clientId: `private-${name}`, controlledIdentity: () => ({ player_id: `private-${name}` }), getContext: () => ({ world: WORLD, avatar, controls }), createBroadcastChannel: () => channel });
  reducer.channel();
  const go = (position, moving, speed = 1.4) => { avatar.position = position; Object.assign(controls, { moving, movement_mode: moving ? "walk" : "idle", speed_mps: moving ? speed : 0 }); reducer.broadcastPlayerPose(); };
  return { reducer, channel, sockets, go, avatar, peers: () => reducer.peerPlayersDebug() };
}
async function world(run) {
  const built = createServer("a", { bind_port: 0, http_port: 0 }), log = console.log;
  await new Promise((done) => built.server.listen(0, "127.0.0.1", done));
  const url = `ws://127.0.0.1:${built.server.address().port}/presence`, people = [];
  console.log = () => {};
  try { await run((name, record) => { const made = visitor(name, url, record); people.push(made); return made; }, built); }
  finally { console.log = log; for (const person of people) person.reducer.dispose(); await built.closeAll(); }
}

await check("each-sees-the-other-move", "Two visitors see each other's place, walk, stop and avatar, and neither gets the other's own id", () => world(async (join) => {
  const ann = join("ann", { avatar_variant: "x-bot" }), bob = join("bob");
  ann.go([1, 0, 1], false);
  await until(() => ann.channel.debug().connected, "ann joins");
  bob.go([2, 0, 2], false);
  await until(() => ann.peers().length === 1 && bob.peers().length === 1, "each sees one other");
  assert.equal(bob.peers()[0].avatar_variant, "x-bot", "bob does not see ann's own avatar");
  assert.equal(bob.peers()[0].co_present, true, "ann is not in bob's world");
  assert.ok(!JSON.stringify([ann.peers(), bob.peers()]).includes("private-"), "a visitor was given another's own id");
  ann.go([3, 0, 1], true);
  await until(() => bob.peers()[0].position[0] === 3 && bob.peers()[0].locomotion.moving, "bob sees ann walk");
  bob.go([5, 0, 2], true);
  await until(() => ann.peers()[0].position[0] === 5 && ann.peers()[0].locomotion.moving, "ann sees bob walk");
  // A stop straight after a step comes sooner than the send rate allows; it must still arrive.
  ann.go([3.2, 0, 1], true); ann.go([3.25, 0, 1], false);
  await until(() => bob.peers()[0].position[0] === 3.25 && !bob.peers()[0].locomotion.moving, "bob sees ann stop", 1000);
}));

await check("a-lost-connection-is-joined-again", "When a connection is lost, the other side sees the visitor go; the visitor joins again by itself and both see each other", () => world(async (join) => {
  const ann = join("ann"), bob = join("bob");
  ann.go([1, 0, 1], false); bob.go([2, 0, 2], false);
  await until(() => ann.peers().length === 1 && bob.peers().length === 1, "each sees one other");
  const before = ann.peers()[0].client_id;
  bob.sockets.at(-1).close();
  await until(() => ann.peers().length === 0, "ann sees bob go");
  await until(() => bob.channel.debug().joins === 2, "bob joins again");
  await until(() => ann.peers().length === 1 && bob.peers().length === 1, "each sees the other again");
  assert.notEqual(ann.peers()[0].client_id, before, "the second connection kept the first one's id");
}));

await check("only-when-asked", "Without ?presence=live a page on 127.0.0.1 stays a local preview", () => {
  assert.equal(presenceSessionModeForHost("127.0.0.1"), "local-preview");
  assert.equal(presenceSessionModeForHost("127.0.0.1", "?renderer=three"), "local-preview");
  assert.equal(presenceSessionModeForHost("127.0.0.1", "?presence=live"), "live-world");
  assert.deepEqual(["", "?presence=1", "?presence=live"].map(livePresenceAsked), [false, false, true]);
});

const CHANNEL = "web/live-adapter-live-channel.mjs", TRANSPORT = "web/live-adapter-presence-transport.mjs";
const fault = (statement, name, file, find, replace, expect) => ({ statement, name, expect, edits: [{ file, find, replace }] });
await finish({ checkFile: "src/live-presence-channel-check.mjs", faults: [
  fault("each-sees-the-other-move", "a pose held back by the send rate is dropped", CHANNEL, "if (!trailing) trailing = setTimeoutFn(", "if (false) trailing = setTimeoutFn(", /timed out: (bob|ann) sees/),
  fault("each-sees-the-other-move", "the avatar is left out of the join", TRANSPORT, "...(avatarRecord ? { avatarRecord } : {}),", "", /ann's own avatar/),
  fault("a-lost-connection-is-joined-again", "a lost connection stays lost", CHANNEL, "retry = setTimeoutFn(", "void (", /bob joins again/),
  fault("only-when-asked", "live presence is on for every page", TRANSPORT, '.get("presence") === "live"', '.get("presence") !== "off"', /AssertionError|Expected values|strictly/),
] });
