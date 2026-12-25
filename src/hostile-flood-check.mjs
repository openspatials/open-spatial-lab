// Random and extreme messages to every address of the Lab for minutes: the page's server with two worlds behind it, and a
// world that asks for passes and proofs. The servers must still answer all the way, and their memory must stay level.
//   OSL_FLOOD_S=180   how long (seconds)      OSL_FLOOD_SEED=1   which messages: the same seed sends the same ones
import assert from "node:assert/strict";
import { nodeChecks } from "../tools/behavior/node-checks.mjs";
import { frame, pose, rawLine, sleep, startLab } from "./hostile-visitor-kit.mjs";

const planted = Boolean(process.env.OSL_PLANTED);
const SECONDS = Number(process.env.OSL_FLOOD_S) || (planted ? 40 : 180), SEED = Number(process.env.OSL_FLOOD_SEED) || 1;
const { check, finish } = nodeChecks("hostile-flood", { alone: true });

/** The lines this check has open: each one keeps the server's side of it open too. */
const ownLines = new Set();
const openLine = async (port, path) => { const socket = await rawLine(port, path); ownLines.add(socket); socket.once("close", () => ownLines.delete(socket)); return socket; };

let state = SEED >>> 0;
const random = () => { state = (state + 0x6d2b79f5) >>> 0; let t = state; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
const whole = (n) => Math.floor(random() * n), one = (list) => list[whole(list.length)];

const NUMBERS = [0, -0, 1, -1, 0.5, 1e-300, 1e7, 1e18, -1e18, 1e300, -1e308, 2 ** 53, 2 ** 53 + 2, -1e12, 4294967296, 65536];
const WORDS = ["", " ", "__proto__", "constructor", "toString", "a", "page-1", "pw-made-up", "1", "-1", "NaN", "\u0000", "\ud800", "%", "%ZZ", "../../../etc/passwd", "<img src=x onerror=alert(1)>", "hw-1", "acct-1", "did:key:z6Mk", "http://127.0.0.1:9/x.glb", "x".repeat(300), "y".repeat(30000), "/".repeat(9000), "[".repeat(5000)];
let room = 0; // how many more values the one being made may hold
function wild(depth = 0) {
  if (depth === 0) room = 300;
  room -= 1;
  const kind = whole(depth > 3 || room < 0 ? 4 : 9);
  if (kind === 0) return one(NUMBERS);
  if (kind === 1) return one(WORDS);
  if (kind === 2) return one([null, true, false]);
  if (kind === 3) return whole(100000) / 1000 - 50;
  if (kind < 6) return Array.from({ length: Math.min(Math.max(0, room), one([0, 1, 3, 4, 16, 200])) }, () => wild(depth + 1));
  if (kind === 6) { let deep = 1; for (let i = one([10, 100, 1000]); i > 0; i -= 1) deep = i % 2 ? [deep] : { children: [deep] }; return deep; }
  return Object.fromEntries(Array.from({ length: Math.min(Math.max(0, room), one([0, 1, 5, 100])) }, (_, i) => [i % 3 ? `k${i}` : one(WORDS), wild(depth + 1)]));
}
/** A good value with some of its parts exchanged for wild ones. */
function bend(value, chance = 0.12) {
  if (random() < chance / 2) return wild();
  if (Array.isArray(value)) return value.map((v) => bend(v, chance));
  if (value && typeof value === "object") return Object.fromEntries(Object.entries(value).filter(() => random() > chance / 4).map(([k, v]) => [k, bend(v, chance)]).concat(random() < chance ? [[one(WORDS), wild()]] : []));
  return random() < chance ? wild() : value;
}
const textOf = (value) => { const text = JSON.stringify(value) ?? ""; const cut = random(); return cut < 0.02 ? text.slice(0, whole(text.length)) : cut < 0.03 ? `${"[".repeat(60000)}${"]".repeat(60000)}` : cut < 0.035 ? "x".repeat(1200000) : text; };

const PERSON = () => ({ player_id: `page-${whole(400)}`, display_name: "Eve", avatar_id: "a", position: [1, 0, 1], rotation_y: 1, requested_ttl_ms: 5000, presence_secret: "s".repeat(40), reason: "x" });
const NODE = () => ({ label: "x", names: ["x"], localTransform: [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1], children: [], properties: { a: 1 } });
const MANIFEST = () => ({ manifest: { "@type": ["um:Manifest"], manifestVersion: one(["0.4", "0.6", "0.7"]), subject: "did:key:z6MkhaXgBZDvotDkL5257faiztiGiC2QtKLGpbnnEGta2doK", claims: { display_name: { value: "Eve" }, avatar: { value: { uri: "http://x/a.glb" } } }, facets: [{ "@id": "1", "@type": "um:AvatarFacet", entity: { model: { files: [{ uri: "x" }] } } }] }, proof: { type: "x", nonce: "n".repeat(30), created: "2026-01-01T00:00:00Z", audience: "x" }, pilot: "human" });
const POSTS = {
  "/fabric/presence/register": PERSON, "/fabric/presence/heartbeat": PERSON, "/fabric/presence/depart": PERSON,
  "/portal/exit-intent": () => ({ portal_id: "portal-a-to-b", ...PERSON() }), "/wow/portal/exit": () => ({ portal_id: "1", ...PERSON() }),
  "/portal/arrival": () => ({ handoff_id: "h", target: { arrival_position: [0, 0, 1], arrival_rotation_y: 1 }, source: { location_id: "x" }, avatar_context: { avatar_id: "a", display_name: "Eve", continuity_id: "c", transform: { position: [0, 0, 0], rotation_y: 0, orientation: [0, 0, 0, 1], scale: [1, 1, 1] } } }),
  "/wow/portal/arrival": () => ({ target: {}, avatar_context: { avatar_id: "b" } }),
  "/movement": () => ({ forward: 1, strafe: 0, turn: 0.1, source: "key" }), "/demo/scene-objects/move": () => ({ object_id: "a-crate", position: [1, 0, 1] }), "/demo/portal/move": () => ({ position: [1, 0, 1] }), "/demo/republish-rate": () => ({ republish_rate_ms: 100 }),
  "/reset": () => ({}), "/wow/user": MANIFEST, "/wow/portal": () => ({ node: "wow/spatial/1/node/1", destination: "http://x/", label: "x", active_radius_m: 1 }), "/wow/spatial/1/node/0": () => [NODE()], "/wow/contents/1/act": () => ({ action: "x" }), "/wow/contents/9/act": () => ({ action: "x" }),
  "/oauth/token": () => ({ grant_type: "client_credentials" }), "/healthz": wild, "/no/such/address": wild,
};
const READS = ["/healthz", "/wow/world", "/wow/preview", "/wow/context.jsonld", "/wow/contents", "/wow/location", "/wow/graph", "/wow/portal/1", "/wow/user/1", "/wow/user/me", "/wow/user/1001", "/wow/view/1", "/wow/asset/equip-crown/", "/wow/asset/equip-crown/status", "/wow/spatial/1", "/wow/spatial/1/node/0", "/debug/state", "/fabric.json", "/fabric/region", "/fabric/region/tileset-hypothesis", "/fabric/presence", "/.well-known/spatial-fabric", "/.well-known/oauth-protected-resource", "/.well-known/oauth-authorization-server", "/demo/scene-objects", "/demo/um/attach-point", "/demo/portal-view", "/demo/republish-rate", "/placement", "/osl/handshake/record/x", "/assets/equip-crown.glb", "/events", "/presence", "/runtime-state"];
const PAGES = ["/", "/index.html", "/worlds.json", "/healthz", "/favicon.ico", "/w/lobby", "/w/lobby/", "/w/a/wow/world", "/vendor/scene-core/scene-description.mjs", "/vendor/../../package.json", "/assets/equip-crown.glb", "/fixtures/extension-host/x"];
const STREAMS = ["/presence", "/events", "/runtime-state", "/wow/events", "/wow/presence", `/events?since=0`, "/events?since=1e300", "/events?since=x", "/nothing"];

function address(path) {
  const r = random();
  if (r < 0.75) return path;
  if (r < 0.85) return `${path}?${one(["anchor_portal_id", "radius_m", "chunked", "cursor", "max_entities", "max_bytes", "scope", "resolution", "form", "nodeForm", "access_token"])}=${encodeURIComponent(String(one([...NUMBERS, ...WORDS.slice(0, 12), "1", "full", "roi", "99999:99999"])).toWellFormed())}&chunked=1`;
  if (r < 0.9) return `${path}${"/".repeat(one([1, 100, 9000]))}x`;
  if (r < 0.95) return `${path}/%ZZ`;
  return `${path}/${encodeURIComponent(one(WORDS.slice(0, 14)).toWellFormed())}`;
}
const HEADERS = () => Object.fromEntries([["If-None-Match", one(["*", '"x"', ",".repeat(3000)])], ["If-Match", one(["*", '"x"'])], ["Accept", one(["*/*", "application/json;q=2,,;;=", "a/b,".repeat(1500), "model/obj"])], ["X-OSL-WoW-Node-Form", one(["flat", "x"])], ["X-OSL-Presence-Secret", "s".repeat(40)], ["X-Forwarded-Host", one(["evil.example", "[::1", "a b"])], ["Authorization", one(["Basic YSVaWjpi", "Basic ====", "Bearer x.y.z", "Bearer eyJhbGciOiJFZERTQSIsInR5cCI6ImF0K2p3dCJ9.bnVsbA.AAAA", "Bearer"])]].filter(() => random() < 0.12));

/** Sent once before the random ones: what stopped a server before its guards were there. */
async function knownToStop(lab, prefixes) {
  for (const prefix of new Set(prefixes)) {
    const send = (path, body, headers = {}) => fetch(`${lab.base}${prefix}${path}`, { method: "POST", headers, body, signal: AbortSignal.timeout(20000) }).then((r) => r.arrayBuffer(), () => null);
    await send("/portal/arrival", `{"avatar_context":{"transform":${"[".repeat(50000)}${"]".repeat(50000)}}}`);
    await send("/oauth/token", "grant_type=client_credentials", { Authorization: "Basic YSVaWjpi" });
    await send(`/x${"/".repeat(14000)}a`, "{}");
    const line = await openLine(lab.port, `${prefix}/presence`);
    line.write(frame(JSON.stringify(MESSAGES[0]()))); line.write(frame(JSON.stringify({ kind: "pose", payload: { poseSnapshot: pose([1e18, 0, 1e18]) } })));
    await sleep(200); line.resetAndDestroy();
  }
}

const sent = { requests: 0, messages: 0, streams: 0 }, silent = [];
async function request(lab, prefixes) {
  const prefix = one(prefixes), page = prefix === "" && lab.worlds.lobby && random() < 0.5, post = !page && random() < 0.6, path = page ? one(PAGES) : post ? one(Object.keys(POSTS)) : one(READS);
  const method = post ? one(["POST", "POST", "POST", "POST", "PUT", "DELETE", "PATCH"]) : one(["GET", "GET", "GET", "HEAD", "OPTIONS", "DELETE"]), stop = new AbortController(), cut = random() < 0.05;
  const timer = setTimeout(() => { if (!cut) silent.push(`${method} ${prefix}${path}`); stop.abort(); }, cut ? whole(30) : 20000);
  sent.requests += 1;
  try {
    const answer = await fetch(`${lab.base}${prefix}${address(path)}`, { method, signal: stop.signal, redirect: "manual", headers: HEADERS(), ...(post ? { body: textOf(bend(POSTS[path]())) } : {}) });
    if (random() < 0.9) await answer.arrayBuffer(); else await answer.body?.cancel();
  } catch { /* refused, cut or broken off: the check asks the server itself whether it goes on */ } finally { clearTimeout(timer); }
}

const MESSAGES = [
  () => ({ kind: "join", payload: { bodyKind: "glb-body", displayName: "Eve", position_m: [1, 0, 1], avatarRecord: { avatar_variant: "x", equippedItems: [{ itemId: "x" }] }, requestedTtl_ms: 5000, visitorIdPolicy: { mode: "x", permanentCorrelationConsent: { granted: true } }, interestManagement: { mode: "radius-rings", interestRadius_m: 45, lodTiers: [{ tier: "high", minDistance_m: 0, maxDistance_m: 12, maxPacketsPerSecond: 20 }] } }, sessionVisitorId: `pw-${whole(50)}` }),
  () => ({ kind: "pose", seq: whole(1e6), payload: { poseSnapshot: { ...pose([1, 0, 1]), jointLocalRotations: { head: [0, 0, 0, 1] }, proxyTransforms: { a: { role: "head", position_m: [0, 0, 0], rotation: [0, 0, 0, 1], scale: [1, 1, 1] } } } } }),
  () => ({ kind: "expression-delta", payload: { expressionDelta: { schemaRef: "avatar-expression/1", presetWeights: { happy: 1 }, visemeWeights: { aa: 1 }, lookAt: { yaw_deg: 1, pitch_deg: 1 }, encodedBytes: 20 } } }),
  () => ({ kind: "interest-update", payload: { position_m: [1, 0, 1], interestManagement: { interestRadius_m: 2000, maxVisibleVisitors: 256, cellSize_m: 1e-9 } } }),
  () => ({ kind: "heartbeat" }), () => ({ kind: "leave", payload: { reason: "x" } }), () => ({ kind: "visibility-ttl-change", payload: { visibilityState: "hidden", requestedTtl_ms: 1e9 } }),
  () => ({ kind: one(["rtc-offer", "rtc-ice"]), toVisitorId: `pw-${whole(50)}`, payload: { sdp: "x" } }), () => ({ type: "auth", token: "x.y.z" }), wild,
];
async function stream(lab, prefixes, tokenOf) {
  sent.streams += 1;
  const line = await Promise.race([openLine(lab.port, one(prefixes) + one(STREAMS)), sleep(5000)]);
  if (!line) return;
  if (random() < 0.8) line.resume(); // some never read
  await sleep(20);
  if (tokenOf && random() < 0.8) line.write(frame(JSON.stringify({ type: "auth", token: await tokenOf() })));
  if (random() < 0.7) line.write(frame(JSON.stringify(MESSAGES[0]())));
  for (let i = one([1, 10, 100, 300]); i > 0 && !line.destroyed; i -= 1) {
    sent.messages += 1;
    const r = random();
    line.write(r < 0.96 ? frame(textOf(bend(one(MESSAGES)()))) : r < 0.98 ? Buffer.from(Array.from({ length: whole(200) }, () => whole(256))) : frame(JSON.stringify(MESSAGES[1]())).subarray(0, whole(60)));
    if (i % 5 === 0) await sleep(whole(40));
  }
  if (random() < 0.5) line.resetAndDestroy(); else line.destroy();
}

async function flood(spec, prefixes, subject = null) {
  const lab = await startLab(spec);
  try {
    const end = performance.now() + SECONDS * 1000, over = () => performance.now() > end || lab.ended, tokenOf = subject ? () => lab.ask("token", subject) : null, memory = [];
    await knownToStop(lab, prefixes);
    const workers = [...Array.from({ length: 12 }, () => async () => { while (!over()) await request(lab, prefixes); }), ...Array.from({ length: 12 }, () => async () => { while (!over()) await stream(lab, prefixes, tokenOf).catch(() => {}); })].map((run) => run());
    while (!over()) {
      await sleep(Math.min(5000, SECONDS * 100));
      await lab.answers("the flood so far", 30000);
      const now = await lab.ask("memory");
      if (now) memory.push(Math.round((now.heapUsed + now.external) / 1e6));
    }
    await Promise.all(workers);
    await lab.answers("the flood", 30000);
    await sleep(planted ? 1000 : 6000); // what was sent to the lines that are gone is let go
    const left = await lab.ask("memory"), lines = await lab.ask("lines"), third = Math.max(1, Math.floor(memory.length / 3)), most = (list) => Math.max(...list), middle = most(memory.slice(third, 2 * third)), last = most(memory.slice(2 * third));
    // Who holds the lines that are left, and in what state: the page's side, the page server's side to a world, or the world's.
    const detail = await lab.ask("lineDetail");
    const shape = detail ? Object.entries(detail.reduce((all, one) => { const key = `${one.where} (${one.state})`; all[key] = (all[key] || 0) + 1; return all; }, {})).sort((x, y) => y[1] - x[1]).slice(0, 8).map(([key, count]) => `${count}x ${key}`).join("; ") : "no detail";
    const told = `${memory.join(" ")} MB during the flood, ${Math.round((left.heapUsed + left.external) / 1e6)} MB and ${lines} open lines after it, ${ownLines.size} sockets open here; ${shape}`;
    assert.ok(memory.length >= 4, `too few looks at the memory: ${told}`);
    assert.ok(last <= middle * 1.35 + 60, `the memory grows all the time: ${told}`);
    assert.ok((left.heapUsed + left.external) / 1e6 <= 200, `too much is kept after the flood: ${told}`);
    assert.ok(lines <= 100, `lines are kept after everybody went away: ${told}`);
    console.log(`      ${told}; ${sent.requests} requests, ${sent.messages} messages on ${sent.streams} lines${silent.length ? `; without an answer in 20 s: ${[...new Set(silent)].slice(0, 12).join(", ")}` : ""}`);
  } finally { await lab.end(); }
}

await check("lab-goes-on", `The page's server and two worlds answer through ${SECONDS} s of random messages to every address, and their memory stays level`, () => flood({ front: true }, ["", "/api/lobby", "/api/a", "/api/lobby"]));
await check("pass-world-goes-on", `A world that asks for passes and proofs does the same`, () => flood({ world: "a", options: { auth: "required", handshake: { base: "http://127.0.0.1:9/", claims: [{ name: "display_name", required: false }] }, auth_server: { resource: "http://127.0.0.1:9/", clients: [{ client_id: "eve", client_secret: "s" }], grants: [["read", "world"], ["read", "users"], ["observe", "world"], ["enter", "world"]].map(([scope, resource]) => ({ subject: "eve", scope, resource })) } } }, [""], "eve"));

const S = "runtime/world-server/src/";
const fault = (statement, name, expect, ...edits) => ({ statement, name, expect, edits: edits.map(([file, find, replace]) => ({ file, find, replace })) });
await finish({ checkFile: "src/hostile-flood-check.mjs", faults: [
  fault("lab-goes-on", "a deep value may be kept from an arrival", /the server stopped after/, [`${S}runtime-handoff.js`, "previous_transform : plainTransform(context.transform),", "previous_transform : context.transform || null,"], [`${S}server.js`, "const MAX_BODY_DEPTH = 200;", "const MAX_BODY_DEPTH = 1e9;"]),
  fault("lab-goes-on", "every message on a line is kept", /the memory grows all the time|too much is kept|the server stopped after/, [`${S}server.js`, "        function take(text)\n        {\n", "        function take(text)\n        {\n            (globalThis.everything ??= []).push(text, Buffer.alloc(200000));\n"]),
  fault("pass-world-goes-on", "a sign-in name that cannot be read is not caught", /the server stopped after/, [`${S}world-auth.js`, "catch (e) { return null; }\n        }\n        else if", "catch (e) { throw e; }\n        }\n        else if"]),
] });
