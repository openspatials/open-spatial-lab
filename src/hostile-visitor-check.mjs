// What one hostile visitor can do to a world server and to the people in it: every check sends what a page never sends, over
// real sockets, to a server in a process of its own (hostile-visitor-kit.mjs), and each has a planted fault that takes the
// guard away again. hostile-flood-check.mjs sends random messages to every address for minutes.
import assert from "node:assert/strict";
import { readdirSync, statSync } from "node:fs";
import { connect } from "node:net";
import { nodeChecks } from "../tools/behavior/node-checks.mjs";
import * as handshake from "../web/wow-handshake.mjs";
import * as signing from "../web/signing/index.mjs";
import { frame, pose, rawLine, sleep, startLab, until, visitor } from "./hostile-visitor-kit.mjs";

const { check, finish } = nodeChecks("hostile-visitor", { alone: true });
async function inLab(spec, run) { const lab = await startLab(spec); try { await run(lab); } finally { await lab.end(); } }
const inWorld = (run) => inLab({ world: "a" }, run);
const deep = (levels) => "[".repeat(levels) + "]".repeat(levels);
const people = async (lab) => (await lab.get("/fabric/presence")).occupancy.avatars;

await check("far-place", "A place farther away than any world is refused, and the server goes on", () => inWorld(async (lab) => {
  const ann = await visitor(lab, "ann");
  ann.go([1e18, 0, 1e18]);
  ann.raw({ kind: "interest-update", payload: { position_m: [1e300, 0, 1e300] } });
  await sleep(400);
  await lab.answers("a visitor stood at 1e18 m");
  assert.ok(ann.of("error").some((f) => f.error === "non-finite-pose-quaternion"), "the place was taken");
}));

await check("deep-arrival", "An arrival that carries a very deep value, or anything but its place, is not kept and shown to everybody", () => inWorld(async (lab) => {
  const at = { position: [1, 0, 2], rotation_y: 1, orientation: [0, 0, 0, 1], scale: [1, 1, 1] };
  await lab.post("/portal/arrival", `{"avatar_context":{"transform":${deep(50000)}}}`);
  await sleep(500);
  await lab.answers("an arrival with a deep value");
  await lab.post("/portal/arrival", { target: { arrival_position: [1e300, 0, 0] }, avatar_context: { transform: { ...at, note: "x".repeat(200000) } } });
  const state = JSON.stringify(await lab.get("/debug/state"));
  assert.ok(state.length < 60000, `everybody is sent ${state.length} characters of state after one arrival`);
  assert.deepEqual(JSON.parse(state).avatar.handoff_context.previous_transform, at, "the place it came from is not shown");
  assert.ok(Math.abs(JSON.parse(state).avatar.transform.position[0]) <= 1e7, "the arrival stands beyond every world");
}));

await check("deep-record", "A visitor whose avatar record is very deep does not keep the next one from getting in", () => inWorld(async (lab) => {
  const eve = await visitor(lab, "eve", { joins: false });
  eve.raw(`{"kind":"join","payload":{"displayName":"eve","avatarRecord":{"equippedItems":${deep(8000)}}}}`);
  await sleep(300);
  await visitor(lab, "ann");
  await lab.answers("a deep avatar record");
}));

await check("own-id", "An id that is in use stays with its owner, on the line and on the world's list", () => inWorld(async (lab) => {
  const ann = await visitor(lab, "ann"), zed = await visitor(lab, "zed", { at: [1, 0, 1] }), consent = { visitorIdPolicy: { mode: "consented-persistent", permanentCorrelationConsent: { granted: true } } };
  await lab.post("/fabric/presence/register", { player_id: "page-bob", display_name: "bob", position: [0, 0, 0], requested_ttl_ms: 60000 });
  const eves = [await visitor(lab, "eve", { id: ann.id, join: { preservePairwiseId: true } }), await visitor(lab, "eve", { id: ann.id, join: consent }), await visitor(lab, "eve", { id: "page-bob", join: consent })];
  assert.ok(eves.every((eve) => eve.id && eve.id !== ann.id && eve.id !== "page-bob"), "a newcomer got the id of somebody else");
  ann.go([1, 0, 0]);
  await until(() => zed.of("pose", ann).length, "ann is not seen any more");
  for (const eve of eves) eve.ws.close();
  await sleep(300);
  assert.ok(!zed.of("leave", ann).length, "ann was reported gone when the newcomer left");
  assert.equal((await people(lab)).find((p) => p.player_id === "page-bob")?.display_name, "bob", "bob's entry was changed or taken off");
}));

await check("own-entry", "Only the page that registered can renew, change or end its entry on the world's list, in every world of the Lab", () => inLab({ front: true }, async (lab) => {
  const mine = await lab.post("/api/lobby/fabric/presence/register", { player_id: "page-ann", display_name: "ann", position: [0, 0, 0], requested_ttl_ms: 60000 }), secret = mine.body.presence_secret;
  assert.ok(secret, "the registration gave no secret");
  const list = async (world) => (await lab.get(`/api/${world}/fabric/presence`)).occupancy.avatars, seen = (await list("lobby"))[0], user = (await lab.get("/api/lobby/wow/world")).webofworlds_extension.users.find((u) => u.player_id === "page-ann");
  for (const place of ["/fabric/presence", "/wow/world", "/debug/state", `/wow/user/${user.id}`]) assert.ok(!JSON.stringify(await lab.get(`/api/lobby${place}`)).includes(secret), `the secret is shown at ${place}`);
  const eve = { player_id: seen.player_id, display_name: "eve", position: [50, 0, 50] };
  const refused = [
    ["depart", await lab.post("/api/lobby/fabric/presence/depart", eve)], ["heartbeat", await lab.post("/api/lobby/fabric/presence/heartbeat", { ...eve, presence_secret: "x".repeat(40) })],
    ["register", await lab.post("/api/lobby/fabric/presence/register", eve)], ["crossing", await lab.post("/api/lobby/portal/exit-intent", eve)], ["registration in another world", await lab.post("/api/a/fabric/presence/register", eve)],
    ["depart under a longer name", await lab.post("/api/lobby/fabric/presence/depart", { player_id: [seen.player_id] })],
    ["DELETE", { status: (await fetch(`${lab.base}/api/lobby/wow/user/${user.id}`, { method: "DELETE" })).status }],
  ].filter(([, answer]) => answer.status !== 403);
  assert.deepEqual(refused.map(([name, answer]) => `${name} ${answer.status}`), [], "a stranger changed ann's entry");
  const [entry] = await list("lobby");
  assert.deepEqual([entry.display_name, entry.position], ["ann", [0, 0, 0]], "a stranger changed ann's entry");
  const stranger = await visitor(lab, "eve", { path: "/api/lobby/presence", at: [50, 0, 50], join: { listedAs: "page-ann", listedSecret: "x".repeat(40) } });
  await sleep(200);
  assert.deepEqual((await list("lobby")).find((p) => p.player_id === "page-ann").position, [0, 0, 0], "a stranger moved ann's entry over its line");
  const listed = (await list("lobby")).find((p) => p.player_id === stranger.id);
  assert.ok(listed, "a stranger was taken for ann over its line");
  assert.equal((await lab.post("/api/lobby/fabric/presence/depart", { player_id: listed.player_id })).status, 403, "a connected visitor was taken off the list");
  assert.equal((await lab.post("/api/lobby/fabric/presence/heartbeat", { player_id: "page-ann", presence_secret: secret, position: [1, 0, 0] })).status, 200, "ann cannot renew her own entry");
  assert.equal((await lab.post("/api/a/fabric/presence/register", { player_id: "page-ann", presence_secret: secret })).status, 201, "ann cannot go to the next world");
  assert.equal((await lab.post("/api/lobby/fabric/presence/depart", { player_id: "page-ann", presence_secret: secret })).body.departed, true, "ann cannot leave");
}));

await check("no-silence", "A movement that lies about its size, and a flood of expressions, leave the other visitors' movements their room", () => inWorld(async (lab) => {
  const ann = await visitor(lab, "ann"), bob = await visitor(lab, "bob", { at: [2, 0, 0] }), eve = await visitor(lab, "eve", { at: [1, 0, 1] }), eves = [eve, await visitor(lab, "eve", { at: [1, 0, 1] }), await visitor(lab, "eve", { at: [1, 0, 1] })];
  const walk = async (steps, also = () => {}) => { const from = ann.frames.length; for (let i = 0; i < steps; i += 1) { also(i); bob.go([2, 0, i / 100]); await sleep(70); } await sleep(150); return ann.of("pose", bob, from).length; };
  const before = await walk(10);
  assert.ok(before >= 4, `too slow to judge: ann got ${before} of 10 steps`);
  eve.go([1, 0, 1.1], {}, -1e12);
  await walk(22); // a size below zero does its harm when its second is over
  const after = await walk(10), flooded = await walk(30, () => { for (const one of eves) for (let i = 0; i < 12; i += 1) one.raw({ kind: "expression-delta", payload: { expressionDelta: { schemaRef: "avatar-expression/1", capturedAt_ms: 1, expressionWeightBits: 8, presetWeights: { happy: 1 }, encodedBytes: 512 } } }); });
  assert.ok(after >= before / 2, `ann got ${before} of bob's 10 steps before one movement of size minus 1e12, and ${after} after it`);
  assert.ok(flooded / 30 >= before / 20, `ann got ${flooded} of bob's 30 steps while three visitors sent 1080 expressions, and ${before} of 10 before`);
}));

await check("only-the-movement", "Of a movement, only what the contract names goes on: no other members, and not more joints than a body can have", () => inWorld(async (lab) => {
  const ann = await visitor(lab, "ann"), eve = await visitor(lab, "eve", { at: [1, 0, 1] }), from = ann.bytes;
  for (let i = 0; i < 12; i += 1) { eve.go([1, 0, 1 + i / 100], { note: "x".repeat(8000), root: { ...pose([1, 0, 1 + i / 100]).root, note: "x".repeat(8000) } }, 1); await sleep(50); }
  for (let i = 0; i < 12; i += 1) { eve.go([1, 0, 1 + i / 100], { frameKind: "delta", jointLocalRotations: Object.fromEntries(Array.from({ length: 60 }, (_, k) => [`j${i}_${k}`, [0, 0, 0, 1]])) }); if (i % 4 === 3) await sleep(80); } // in bunches: whoever misses one gets the whole body
  await sleep(300);
  const seen = ann.of("pose", eve);
  assert.ok(seen.length, "nothing of eve is seen");
  assert.ok(!JSON.stringify(seen).includes("xxxx"), `ann was sent ${ann.bytes - from} characters of eve's movements and notes`);
  const most = Math.max(...seen.map((f) => Object.keys(f.payload.poseSnapshot.jointLocalRotations || {}).length));
  assert.ok(most <= 64, `ann was sent a body of ${most} joints`);
}));

await check("joins-counted", "Joining again and again tells the others a few times at most, and leaves nothing behind", () => inWorld(async (lab) => {
  const ann = await visitor(lab, "ann"), eve = await visitor(lab, "eve"), from = ann.frames.length;
  for (let i = 0; i < 400; i += 1) { eve.join({ preservePairwiseId: true }, `pw-made-up-${i}`); if (i % 50 === 0) await sleep(20); }
  await sleep(500);
  const told = ann.of("join", null, from).length;
  assert.ok(told <= 12, `ann was told ${told} times that somebody joined`);
  eve.ws.close(); ann.ws.close();
  await until(async () => (await lab.ask("sessions")) === 0, async () => "sessions are kept after everybody left", 6000).catch(() => {});
  assert.equal(await lab.ask("sessions"), 0, "sessions are kept after everybody left");
}));

await check("leave-and-come-back", "A visitor who leaves and joins again on one line is seen where they stand now", () => inWorld(async (lab) => {
  const ann = await visitor(lab, "ann"), bob = await visitor(lab, "bob", { at: [2, 0, 0] });
  for (let i = 0; i < 4; i += 1) { bob.go([2, 0, i]); await sleep(60); }
  bob.raw({ kind: "leave", payload: { reason: "x".repeat(20000) } });
  await until(() => ann.of("leave", bob).length, "ann is not told that bob left");
  assert.ok(ann.of("leave", bob)[0].payload.reason.length <= 40, "ann is sent bob's long reason");
  bob.join();
  await sleep(200);
  const from = ann.frames.length;
  bob.raw({ kind: "pose", seq: 1, payload: { poseSnapshot: pose([7, 0, 7]) } });
  await until(() => ann.of("pose", null, from).some((f) => f.payload.poseSnapshot.root.position_m[0] === 7), "bob is not seen where he stands after coming back", 4000);
}));

await check("slow-reader", "A visitor who does not read is let go before what waits for them fills the memory, and of the world's whole state only the newest one waits", async () => {
  /** Three readers of `path` who do not read, while things happen in the world, for as long as `goesOn` says. The most that waits for one of them. */
  const notRead = async (path, goesOn) => { let most = 0; await inWorld(async (lab) => {
    const slow = [];
    for (let i = 0; i < 3; i += 1) { const line = await rawLine(lab.port, path); line.pause(); slow.push(line); }
    await lab.post("/portal/arrival", { avatar_context: { display_name: "x" } });
    for (let round = 0, now = 0; most <= 9e6 && goesOn(round, now, most); round += 1) { await Promise.all(Array.from({ length: 50 }, () => lab.post("/movement", { forward: 0.1 }))); now = await lab.ask("waiting"); most = Math.max(most, now); }
    for (const line of slow) line.destroy();
  }); assert.ok(most <= 9e6, `the server holds ${(most / 1e6).toFixed(0)} MB for one reader of ${path} who does not read`); return most; };
  // Each step makes the server send its whole state to every reader of it.
  assert.ok(await notRead("/runtime-state", (round) => round < 60) > 0, "too little was sent to judge");
  // Events are all sent, so here a reader who takes none is let go, and what waited for them with them.
  let letGo = false;
  const most = await notRead("/events", (round, now, high) => { letGo = high > 1e6 && now < high / 2; return !letGo && round < 800; });
  assert.ok(letGo, `a reader of the events who does not read is not let go: ${(most / 1e6).toFixed(1)} MB wait`);
});

await check("signals-counted", "Call signals from one visitor are counted, so nobody is buried under them", () => inWorld(async (lab) => {
  const ann = await visitor(lab, "ann"), eve = await visitor(lab, "eve"), from = ann.bytes;
  for (let i = 0; i < 60; i += 1) eve.raw({ kind: "rtc-ice", toVisitorId: ann.id, payload: { candidate: "x".repeat(12000) } });
  eve.raw({ kind: "interest-update", payload: { position_m: [0, 0, 0] } });
  await until(() => eve.of("interest-update").length, "eve's messages are not read");
  await sleep(300);
  assert.ok(ann.of("rtc").length >= 1, "no signal arrives");
  assert.ok(ann.bytes - from <= 140000, `ann was sent ${ann.bytes - from} characters of signals in a moment`);
}));

await check("long-message", "A line that sends a message longer than any page sends is closed", () => inWorld(async (lab) => {
  const line = await rawLine(lab.port), joined = visitor(lab, "ann");
  let got = Buffer.alloc(0);
  line.on("data", (chunk) => { got = Buffer.concat([got, chunk]); });
  await sleep(100);
  line.write(frame("x".repeat(200000)));
  await until(() => line.destroyed || got.includes(Buffer.from([0x03, 0xf1])), "a message of 200,000 characters was read", 4000);
  await joined;
}));

await check("many-slashes", "An address of thousands of slashes costs the server no more than any other", () => inWorld(async (lab) => {
  const path = `/x${"/".repeat(14000)}a`, count = 4;
  await lab.post(path, "{}");
  const before = await lab.ask("cpu");
  for (let i = 0; i < count; i += 1) await lab.post(path, "{}");
  const each = ((await lab.ask("cpu")) - before) / count;
  assert.ok(each < 25, `one such request takes ${each.toFixed(0)} ms of processor time`);
}));

await check("sensible-numbers", "Pushes and places of any size leave the world with numbers it can show", () => inWorld(async (lab) => {
  for (let i = 0; i < 4; i += 1) await lab.post("/movement", { forward: 1e308, strafe: -1e308, turn: 1e308 });
  await lab.post("/fabric/presence/register", { player_id: "far", position: [1e300, 0, 1e300], rotation_y: 1e300 });
  const { avatar } = await lab.get("/debug/state");
  assert.ok(avatar.transform.position.every((v) => Number.isFinite(v) && Math.abs(v) <= 1e7) && Number.isFinite(avatar.transform.rotation_y), `the world's avatar stands at ${JSON.stringify(avatar.transform.position)}`);
  const [far] = await people(lab);
  assert.ok(far.position === null && far.rotation_y === null, `a visitor is listed at ${JSON.stringify(far.position)}`);
}));

const GRANTS = (subject, ...scopes) => scopes.map((scope) => (scope === "people" ? { subject, scope: "read", resource: "users" } : { subject, scope, resource: "world" }));
const withPasses = (run) => inLab({ world: "a", options: { auth: "required", auth_server: { resource: "http://127.0.0.1:9/", clients: [{ client_id: "watch", client_secret: "s" }], grants: [...GRANTS("watch", "observe"), ...GRANTS("seer", "observe", "people"), ...GRANTS("guest", "observe", "enter"), ...GRANTS("friend", "observe", "enter", "people"), ...GRANTS("other", "observe", "enter", "people")] } } }, async (lab) => {
  const come = async (name, at) => visitor(lab, name, { at, token: await lab.ask("token", name) });
  await run(lab, come);
});

await check("pass-to-join", "In a world with permissions, an observe pass does not let its holder join, and a withdrawn enter grant ends the visit", () => withPasses(async (lab, come) => {
  const friend = await come("friend"), watch = await come("watch", [1, 0, 0]), seer = await come("seer", [1, 0, 0]);
  assert.equal(watch.id, null, "a holder of the observe grant alone joined");
  assert.equal(seer.id, null, "a holder of the observe and presence grants joined");
  watch.go([5, 0, 0]); watch.raw({ kind: "rtc-offer", toVisitorId: friend.id, payload: {} }); watch.raw({ kind: "interest-update", payload: { position_m: [0, 0, 0] } });
  await sleep(400);
  assert.ok(!friend.frames.some((f) => /^(pose|rtc|leave|reap)/.test(f.kind) || (f.kind === "join" && f.sessionVisitorId !== friend.id)), "the holder of an observe pass was heard by a visitor");
  const other = await come("other", [1, 0, 0]);
  await until(() => friend.of("join", other).length, "friend is not told of other");
  await lab.ask("withdraw", { subject: "other", scope: "enter" });
  await until(() => friend.of("leave", other).length, "a visitor stays although the enter grant was withdrawn", 6000);
}));

await check("pass-to-see-people", "In a world with permissions, only the presence grant shows its holder other people on the line", () => withPasses(async (lab, come) => {
  const friend = await come("friend"), guest = await come("guest", [1, 0, 0]), watch = await come("watch", [1, 0, 0]), other = await come("other", [2, 0, 0]);
  assert.ok(guest.id, `a holder of the enter grant cannot join: ${JSON.stringify(guest.of("error")[0] ?? guest.closed)}`);
  for (let i = 0; i < 5; i += 1) { friend.go([0, 0, i / 10]); other.go([2, 0, i / 10]); friend.raw({ kind: "rtc-offer", toVisitorId: guest.id, payload: {} }); await sleep(80); }
  guest.raw({ kind: "interest-update", payload: { position_m: [1, 0, 0] } });
  await until(() => friend.of("pose", other).length, "a holder of the presence grant does not see people");
  assert.ok(guest.of("interest-update").length || await until(() => guest.of("interest-update").length, "guest has no answer"));
  for (const blind of [guest, watch]) for (const person of [friend, other]) assert.ok(!JSON.stringify(blind.frames).includes(person.id), `${blind.name} was told of ${person.name} without the presence grant`);
}));

await check("sign-in-name", "A sign-in whose name cannot be read is refused, and the server goes on", () => withPasses(async (lab) => {
  const answer = await fetch(`${lab.base}/oauth/token`, { method: "POST", headers: { Authorization: `Basic ${Buffer.from("a%ZZ:b").toString("base64")}`, "Content-Type": "application/x-www-form-urlencoded" }, body: "grant_type=client_credentials" }).then((r) => r.status, () => null);
  if (lab.ended || answer === null) await lab.answers("one sign-in");
  assert.equal(answer, 401, `the sign-in answered ${answer}`);
}));

await check("joins-kept", "The records of refused joins do not pile up for ever", () => inLab({ world: "a", options: { handshake: { base: "http://127.0.0.1:9/", claims: [{ name: "display_name", required: true }] } } }, async (lab) => {
  const kept = await lab.ask("records", 6000);
  assert.ok(kept <= 5000, `${kept} records are kept after 6000 refused joins`);
  const said = await lab.post("/wow/user", { manifest: { manifestVersion: "x".repeat(300000), subject: "did:key:none", claims: {} }, proof: {} });
  assert.ok(said.body.record, `no record of a refused join: ${said.status}`);
  const record = await lab.get(`/${said.body.record}`);
  assert.ok(JSON.stringify(record).length < 20000, `one refused join leaves a record of ${JSON.stringify(record).length} characters`);
}));

const HERE = "http://127.0.0.1:9/";
await check("long-name", "A join with a name longer than any real one is refused at once, with the reason, and the next visitor is served meanwhile", () => inLab({ world: "a", options: { handshake: { base: HERE, claims: [{ name: "display_name", required: true }] } } }, async (lab) => {
  const come = async (key, credentials) => lab.post("/wow/user", await handshake.presentation({ values: { display_name: "Ada" }, key, credentials, audience: HERE, pilot: "human" }));
  const key = await handshake.visitKey(), long = `did:key:z${"z".repeat(100000)}`, signature = { algorithm: "Ed25519", canonicalization: "JCS-RFC8785", value: "AA" };
  assert.equal((await come(key)).status, 201, "a visitor with a did:key does not get in");
  // The long name as the visitor's own, and as the one who signed a claim of a visitor whose own name is good.
  const signed = await handshake.presentation({ values: {}, key, audience: HERE, pilot: "human" });
  const manifest = await signing.attachSignatureProfileA({ type: signed.manifest.type, subject: key.did, claims: { display_name: { value: "Ada", credential: { type: handshake.CREDENTIAL_TYPE, issuer: long, signature } } } }, key.privateKey, { created: null });
  const { signature: _, ...open } = signed.proof;
  const proof = await signing.attachSignatureProfileA({ ...open, manifest_digest: await handshake.manifestDigest(manifest) }, key.privateKey, { created: null });
  for (const [what, body] of [["name", { manifest: { subject: long, claims: {}, signature }, proof: {} }], ["issuer", { manifest, proof, pilot: "human" }]]) {
    const before = await lab.ask("cpu"), from = performance.now();
    const [refused, waited] = await Promise.all([lab.post("/wow/user", body), sleep(50).then(() => lab.get("/wow/world")).then(() => performance.now() - from)]);
    const cost = (await lab.ask("cpu")) - before;
    assert.ok(cost < 1000 && waited < 5000, `a long ${what} costs the world ${cost.toFixed(0)} ms of processor time, and the next visitor waited ${waited.toFixed(0)} ms`);
    assert.equal(refused.status, 403, `a long ${what} is answered ${refused.status}`);
    assert.match(JSON.stringify(refused.body.not_satisfied), /too long/, `the answer to a long ${what} does not say why`);
    assert.ok(JSON.stringify(refused.body).length < 20000, `the answer to a long ${what} has ${JSON.stringify(refused.body).length} characters`);
  }
  // A good name with a long text after it: the answer does not send it back.
  const ending = await lab.post("/wow/user", { ...signed, manifest: { ...signed.manifest, subject: `${key.did}#${"z".repeat(100000)}` } });
  assert.equal(ending.status, 403, `a name with a long ending is answered ${ending.status}`);
  assert.ok(JSON.stringify(ending.body).length < 20000, `the answer to a long ending has ${JSON.stringify(ending.body).length} characters`);
  // A short name that no key can be read from is refused in the same way, and a good visitor still gets in.
  const unread = await lab.post("/wow/user", { manifest: { subject: "did:key:zzz", claims: {}, signature }, proof: {} });
  assert.equal(unread.status, 403, `a name that is not a key is answered ${unread.status}`);
  assert.equal((await come(await handshake.visitKey(), { display_name: await handshake.visitKey() })).status, 201, "a visitor with a did:key and a signed claim does not get in any more");
  // The other kinds of name: the signature of each is still read, and a long key in a did:web document is not.
  const pair = await signing.generateKeyPair(), pkh = signing.publicKeyToDidPkhSolana(pair.rawPublicKey, "5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp"), web = "did:web:demo.example";
  const by = (member) => ({ didOrKey: web, documentLoader: async () => ({ id: web, verificationMethod: [{ id: `${web}#key-1`, ...member }] }) });
  const letter = await signing.attachSignatureProfileA({ hello: "world" }, pair.privateKey, { created: null, keyRef: pkh });
  const multibase = signing.publicKeyToDidKey(pair.rawPublicKey).slice("did:key:".length), base58 = pkh.split(":").at(-1);
  for (const [what, options] of [["did:pkh", { didOrKey: pkh }], ["did:web, publicKeyMultibase", by({ publicKeyMultibase: multibase })], ["did:web, publicKeyBase58", by({ publicKeyBase58: base58 })]])
    assert.ok((await signing.verifyManifestProfileA(letter, options)).ok, `a good signature by ${what} is refused`);
  for (const member of [{ publicKeyMultibase: long.slice("did:key:".length) }, { publicKeyBase58: "z".repeat(100000) }])
    await assert.rejects(signing.verifyManifestProfileA(letter, { ...by(member), didOrKey: `${web}#key-1` }), /too long/, `a long ${Object.keys(member)[0]} is read`);
  // The limit stays near the longest real value, 70 characters.
  assert.throws(() => signing.base58btcDecode("z".repeat(81)), /too long/, "a text of 81 characters is read");
}));

await check("gone-line", "Lines whose machine goes away without a goodbye are let go, and the visitor on one leaves the world", () => inLab({ front: true }, async (lab) => {
  const ann = await visitor(lab, "ann", { path: "/api/a/presence" }), open = [];
  const bob = await rawLine(lab.port, "/api/a/presence");
  bob.resume(); bob.write(frame(JSON.stringify({ kind: "join", payload: { bodyKind: "glb-body", displayName: "bob", position_m: [1, 0, 0], requestedTtl_ms: 60000 } })));
  await until(() => ann.of("join").some((f) => f.sessionVisitorId !== ann.id), "ann is not told of bob");
  await sleep(500);
  const before = await lab.ask("lines");
  for (let i = 0; i < 60; i += 1) { const line = await rawLine(lab.port, `/api/a/${["events", "presence", "runtime-state"][i % 3]}`); line.resume(); open.push(line); }
  // One socket at least for each line the page server took, and it passes each one on to the world.
  let opened = 0;
  await until(async () => { opened = (await lab.ask("lines")) - before; return opened >= 60; }, () => `the lines did not open: ${opened} more sockets than before`);
  for (const line of [bob, ...open]) line.end();
  let kept = 0;
  await until(async () => { kept = (await lab.ask("lines")) - before; return kept <= 10; }, () => `${kept} ends of 60 lines are kept after everybody went away`, 8000);
  await until(() => ann.of("leave").length || ann.of("reap").length, "bob is still in the world after going away", 4000);
}));

await check("front-goes-on", "The page's server goes on when a visitor breaks off a stream, a large request or a download", () => inLab({ front: true }, async (lab) => {
  const cut = (text, wait = 0) => new Promise((done) => { const s = connect(lab.port, "127.0.0.1", async () => { s.write(text); await sleep(wait); s.resetAndDestroy(); done(); }); s.on("error", done); });
  for (let i = 0; i < 60; i += 1) await cut(`GET ${i % 2 ? "/presence" : "/no-such-stream"} HTTP/1.1\r\nHost: x\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: abc\r\nSec-WebSocket-Version: 13\r\n\r\n`, i % 4);
  await lab.answers("streams that were broken off at once");
  await Promise.all(Array.from({ length: 6 }, () => fetch(`${lab.base}/api/a/movement`, { method: "POST", body: "x".repeat(8e6) }).catch(() => null)));
  for (let i = 0; i < 20; i += 1) await cut(`POST /api/a/movement HTTP/1.1\r\nHost: x\r\nContent-Length: 9000000\r\n\r\n${"x".repeat(1200000)}`, i);
  await lab.answers("large requests that were broken off");
  const open = await lab.ask("files");
  for (let i = 0; i < 25; i += 1) await cut(`GET /${i % 2 ? "api/a/" : ""}assets/equip-crown.glb HTTP/1.1\r\nHost: x\r\n\r\n`);
  const assets = new URL("../web/assets/", import.meta.url), size = (name) => statSync(new URL(name, assets)).size, [large] = readdirSync(assets).filter((name) => name.endsWith(".glb")).sort((a, b) => size(b) - size(a));
  for (let i = 0; i < 25; i += 1) await cut(`GET /${i % 2 ? "api/a/" : ""}assets/${large} HTTP/1.1\r\nHost: x\r\n\r\n`, 30);
  await sleep(1500);
  const left = (await lab.ask("files")) - open;
  assert.ok(open === null || left <= 8, `${left} files or connections stay open after 50 downloads that were broken off`);
  await lab.answers("downloads that were broken off");
}));

const S = "runtime/world-server/src/", WS = `${S}runtime-presence-ws.js`, SERVER = `${S}server.js`, FRONT = "src/serve.js";
const edit = (file, find, replace) => ({ file, find, replace });
const fault = (statement, name, expect, ...edits) => ({ statement, name, expect, edits });
// The variable only names a worker: these checks take free ports by themselves.
await finish({ checkFile: "src/hostile-visitor-check.mjs", parallelPortEnv: "OSL_HOSTILE_WORKER", faults: [
  fault("far-place", "any finite place is taken, and the cells in reach are compared instead of counted", /answers nothing after/,
    edit(`${S}runtime-presence-policy.js`, "const FARTHEST_M = 1e7;", "const FARTHEST_M = Number.MAX_VALUE;"),
    edit(`${S}runtime-presence-interest.js`, "for (let i = 0; i <= x1 - x0; i += 1) for (let j = 0; j <= z1 - z0; j += 1)", "for (let x = x0, i = 0, j = 0; x <= x1; x += 1) for (let z = z0; z <= z1; z += 1)")),
  fault("deep-arrival", "an arrival's transform is kept as it was sent, at any depth", /the server stopped after an arrival/,
    edit(`${S}runtime-handoff.js`, "previous_transform : plainTransform(context.transform),", "previous_transform : context.transform || null,"),
    edit(SERVER, "const MAX_BODY_DEPTH = 200;", "const MAX_BODY_DEPTH = 1e9;")),
  fault("deep-record", "a message may be nested to any depth, and the record is kept as it was sent", /hears nothing after joining/,
    edit(WS, "const MAX_DEPTH = 16;", "const MAX_DEPTH = 1e9;"), edit(WS, "session.avatarRecord = plainRecord(payload.avatarRecord);", "session.avatarRecord = payload.avatarRecord || null;")),
  fault("own-id", "a newcomer may take an id that is in use", /got the id of somebody else/, edit(WS, "if (!session.joined && mayChoose && isFree)", "if (mayChoose && requestedId)")),
  fault("own-entry", "whoever knows an id may change its entry", /a stranger changed ann's entry/, edit(SERVER, "const mayChange = (id, secret) => (", "const mayChange = (id, secret) => true || (")),
  fault("own-entry", "each world of the Lab has a table of its own", /registration in another world 201/, edit(SERVER, "const presenceOwners = cfg.presence_owners || createPresenceOwners();", "const presenceOwners = createPresenceOwners();")),
  fault("own-entry", "a page is taken at its word for the id it says it is listed as", /over its line/, edit(WS, "&& owners.claim(id, secret) === secret;", "&& true;")),
  fault("no-silence", "a movement of any size is taken at its word", /minus 1e12, and [0-4] after it/, edit(WS, "if (claimed !== undefined && !(Number.isInteger(claimed) && claimed >= 1 && claimed <= 4096)) return 'invalid-encoded-bytes';", ""),
    edit(WS, "    return Math.ceil(Math.max((pose.quantizationApplied && pose.quantizationApplied.encodedBytes) || 180, 24 + count, chars / JSON_PER_BYTE));", "    return pose.quantizationApplied.encodedBytes;"),
    edit(WS, "const bytes = Math.max(cost, (poseSnapshot.quantizationApplied", "const bytes = ((poseSnapshot.quantizationApplied")),
  fault("no-silence", "expressions are not counted by themselves", /sent 1080 expressions/, edit(WS, "if (!expressions.allow(nowMs, 0, MAX_EXPRESSIONS_PER_SECOND, 1)) return;", ""), edit(WS, "if (!sub.expressionWindow.allow(", "if (false && !sub.expressionWindow.allow(")),
  fault("only-the-movement", "a movement goes on as it was sent", /characters of eve's movements and notes/, edit(WS, "const snap = plainPose(sent),", "const snap = sent,")),
  fault("only-the-movement", "joints with new names pile up", /a body of \d+ joints/, edit(WS, "return Object.keys(all).length <= MAX_BODY_PARTS ? all", "return true ? all")),
  fault("joins-counted", "every join is told to everybody", /told \d+ times that somebody joined/, edit(WS, "if (joins.length >= MAX_JOINS_PER_10_S)", "if (false)")),
  fault("joins-counted", "a second join takes a new id and leaves the old session", /sessions are kept/, edit(WS, "if (!session.joined && mayChoose && isFree)", "if (mayChoose && isFree)")),
  fault("leave-and-come-back", "the count of movements is kept after a leave", /not seen where he stands/, edit(WS, "listedAt_ms : 0, latest : null, whole : null, lastSeq : -1,", "listedAt_ms : 0,")),
  fault("leave-and-come-back", "a reason goes on at any length", /bob's long reason/, edit(WS, "(msg.payload && word(msg.payload.reason))", "(msg.payload && msg.payload.reason)")),
  fault("slow-reader", "nobody looks at what waits for a reader", /for one reader of .events who does not read/, edit(SERVER, "if (socket.writableLength > waitingLimit()) { socket.destroy(); return; }", "")),
  fault("slow-reader", "every state waits for a reader, not the newest", /for one reader of .runtime-state who does not read/, edit(SERVER, "if (taking) { newest = snapshot; return; }", "")),
  fault("signals-counted", "call signals are not counted", /characters of signals/, edit(WS, "if (!target.signalWindow.allow(nowMs, text.length, 2 * MAX_SIGNALS_PER_SECOND, MAX_SIGNAL_CHARS_PER_SECOND)) return;", "")),
  fault("long-message", "a line takes in a message of any length", /200,000 characters was read/, edit(SERVER, "MAX_INBOUND_BYTES = 131072;", "MAX_INBOUND_BYTES = 1e9;")),
  fault("many-slashes", "the slashes at the end are cut by a pattern", /ms of processor time/, edit(`${S}local-only.js`, "  let end = text.length;", "  if (text) return text.replace(/\\/+$/, '');\n  let end = text.length;")),
  fault("sensible-numbers", "a push of any size is taken", /avatar stands at/, edit(`${S}runtime-handoff.js`, "const within = (value, fallback, most) => Math.max(-most, Math.min(most, readNumber(value, fallback)));", "const within = (value, fallback, most) => readNumber(value, fallback);")),
  fault("sensible-numbers", "a visitor may be listed at any place", /a visitor is listed at/, edit(`${S}runtime-presence-projection.js`, "Number.isFinite(entry) && Math.abs(entry) <= FARTHEST_M)", "Number.isFinite(entry))")),
  fault("pass-to-join", "the observe grant is enough to join", /observe grant alone joined/, edit(`${S}world-auth.js`, "mayEnter : () => covers(verified, policy.ENTER_NEED)", "mayEnter : () => true")),
  fault("pass-to-join", "a visit goes on after the grant is withdrawn", /stays although the enter grant/, edit(WS, "if (session.joined && !session.rights.mayEnter())", "if (false)")),
  fault("pass-to-see-people", "whoever joins sees everybody", /without the presence grant/, edit(`${S}world-auth.js`, "maySeePeople : () => presenceOf(verified) };", "maySeePeople : () => true };")),
  fault("sign-in-name", "a name that cannot be read is not caught", /the server stopped after one sign-in/, edit(`${S}world-auth.js`, "catch (e) { return null; }\n        }\n        else if", "catch (e) { throw e; }\n        }\n        else if")),
  fault("joins-kept", "every record is kept", /6000 records are kept/, edit(`${S}runtime-handshake.js`, "if (records.length > RECORDS_KEPT) recordsById.delete(records.shift().id);", "")),
  fault("joins-kept", "a record keeps whatever was sent", /a record of \d+ characters/, edit(`${S}runtime-handshake.js`, "member.slice(0, 2 * REASON_CHARS)", "member"), edit(`${S}runtime-handshake.js`, "manifest.manifestVersion.slice(0, 20)", "manifest.manifestVersion")),
  fault("long-name", "a name of any length is read", /a long name costs the world \d+ ms/, edit("web/signing/codecs.mjs", "if (s.length > BASE58BTC_MAX_CHARS)", "if (false)")),
  fault("long-name", "the limit is far above any real name", /a text of 81 characters is read/, edit("web/signing/codecs.mjs", "BASE58BTC_MAX_CHARS = 80;", "BASE58BTC_MAX_CHARS = 50000;")),
  fault("long-name", "a reason goes out at any length", /the answer to a long ending has \d+ characters/, edit("web/signing/methods.mjs", "String(error.message).slice(0, 300)", "error.message")),
  fault("long-name", "a name that cannot be read is not caught", /a long (name|issuer) is answered 500/, edit("web/signing/methods.mjs", "catch (error) { return { ok: false, reason: `unreadable signature: ${String(error.message).slice(0, 300)}` }; }", "catch (error) { throw error; }")),
  fault("gone-line", "nobody hears that the other half of a line has ended", /ends of 60 lines are kept/, edit(`${S}server.js`, "        socket.on('end', () => socket.destroy());\n", "")),
  fault("front-goes-on", "nobody hears the errors of a stream's socket", /the server stopped after streams/, edit(FRONT, "  clientSocket.on('error', () => clientSocket.destroy());\n", "")),
] });
