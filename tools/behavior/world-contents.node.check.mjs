// The permission half of "a world that can say what is in it": a world with permissions on answers its list, and does an
// object's action, under one rule for a person and for an agent acting for that person. Also what the list says when a
// scene leaves something out. Run: node tools/behavior/world-contents.node.check.mjs [--checks-only]
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CODE } from "../arch-i4/main-demo/lab.mjs";
import { nodeChecks } from "./node-checks.mjs";
import { createWorldContentsClient } from "../../web/world-objects-controller.mjs";

const require = createRequire(join(CODE, "package.json"));
const PORT = Number(process.env.OSL_TEST_PORT_BASE) || 36790;
const BASE = `http://127.0.0.1:${PORT}/`;
const SERVER = "runtime/world-server/src/world-contents.js";
const POLICY = "runtime/world-server/src/world-auth-policy.js";
const { check, finish } = nodeChecks("world-contents-permissions");

const spatialDir = mkdtempSync(join(tmpdir(), "world-contents-"));
process.env.OSL_WOW_SPATIAL_DIR = spatialDir;
const { createServer } = require("./runtime/world-server/src/server.js");
const { objectProblems } = require("./runtime/world-server/src/world-contents.js");
const { objects } = require("./web/worlds/workshop.json");
const { auth, runtime, server, closeAll } = createServer("b", {
  http_port: PORT, location_id: "location-workshop", world_id: "world-workshop", title: "Workshop", portals: [], scene_objects: objects,
  auth: "required", auth_server: { resource: BASE, grants: [{ subject: "person", scope: "read", resource: "world" }, { subject: "agent", scope: "read", resource: "world" }] },
});
await new Promise((ready) => server.listen(PORT, "127.0.0.1", ready));

const clientFor = (token) => createWorldContentsClient({ fetch, token });
const nobody = clientFor(null);
const personToken = await auth.issueToken("person");
const LAMP = 0;
const KETTLE = 5;
const readAs = async (token) => (await clientFor(token).read(BASE)).body.objects;
const nodeOf = async (index) => (await readAs(personToken))[index].node;

/** The agent's token for acting for the person: exchanged at the world, from the two parties' own tokens. */
async function delegated() {
  const { token, error, description } = await auth.exchangeToken(await auth.issueToken("person"), await auth.issueToken("agent"));
  assert.ok(token, `the world gave the agent no token to act for the person: ${error} ${description}`);
  return token;
}

await check("no-token", "Without a token the world gives neither its list nor an action", async () => {
  assert.equal((await nobody.read(BASE)).status, 401, "the list was given without a token");
  const [lamp] = await readAs(personToken);
  assert.equal((await nobody.act(BASE, lamp.action)).status, 401, "an action was done without a token");
});

await check("read-is-not-write", "A person and an agent who may only read get the same list, and neither may act", async () => {
  const person = await readAs(personToken);
  const agentToken = await auth.issueToken("agent");
  assert.equal(person.length, 10);
  assert.deepEqual(await readAs(agentToken), person);
  for (const [who, token] of [["person", personToken], ["agent", agentToken]]) {
    const { status, body } = await clientFor(token).act(BASE, person[LAMP].action);
    assert.equal(status, 403, `${who} with a read grant only was answered ${status}`);
    assert.equal(body.error, "insufficient_scope");
  }
  assert.equal((await readAs(personToken))[LAMP].state, "Off", "a refused action changed the lamp");
});

await check("one-rule", "A grant on one object lets the person act on that object and no other, and the same grant lets the agent act for the person", async () => {
  auth.grants.add({ subject: "person", scope: "write", resource: await nodeOf(LAMP) });
  const writer = clientFor(await auth.issueToken("person"));
  const list = await readAs(personToken);
  const done = await writer.act(BASE, list[LAMP].action);
  assert.deepEqual([done.status, done.body.object?.state], [200, "On"], `the person's action was answered ${done.status}`);
  assert.equal((await writer.act(BASE, list[KETTLE].action)).status, 403, "a grant on the lamp worked on the kettle");

  auth.grants.add({ subject: "agent", scope: "write", resource: await nodeOf(LAMP), acting_for: "person" });
  const token = await delegated();
  const forPerson = clientFor(token);
  const [lamp] = await readAs(personToken);
  const byAgent = await forPerson.act(BASE, lamp.action);
  assert.deepEqual([byAgent.status, byAgent.body.object?.state], [200, "Off"], `the agent's action was answered ${byAgent.status}`);
  assert.equal((await forPerson.act(BASE, list[KETTLE].action)).status, 403, "the agent's grant on the lamp worked on the kettle");
  const logged = auth.decisions().filter((entry) => entry.path === `/${lamp.action.href}` && entry.decision === "allowed").at(-1);
  assert.deepEqual([logged.subject, logged.actors], ["person", ["agent"]]);
});

await check("withdrawal", "When the person takes the agent's grant back, its next action is refused", async () => {
  const token = await delegated();
  const [lamp] = await readAs(personToken);
  const record = auth.grants.records().find((entry) => entry.acting_for === "person" && !entry.withdrawn_at);
  auth.grants.withdraw(record.id);
  assert.equal((await clientFor(token).act(BASE, lamp.action)).status, 403, "the agent acted after its grant was withdrawn");
});

await check("only-offered-actions", "An action the object does not offer now is refused, with the object as it is", async () => {
  const writer = clientFor(await auth.issueToken("person"));
  const [lamp] = await readAs(personToken);
  assert.equal((await writer.act(BASE, lamp.action)).status, 200);
  const late = await writer.act(BASE, lamp.action);
  assert.deepEqual([late.status, late.body.object?.state], [409, "On"], `a stale action was answered ${late.status}`);
});

await check("never-guessed", "What a scene does not say is null in the list, and a node that declares no states is not in it", async () => {
  const root = runtime.getSpatialDescriptor("1").rootNodeID;
  const made = runtime.createSpatialNodes("1", root, [
    { label: "Red box", spatialAssetURI: "osl-primitive:box?size_m=1", appearanceURI: "osl-color:ff0000" },
    { label: "Clock", properties: { state: "unheard-of" }, webofworlds_extension: { role: "object", states: { ticking: { name: "Ticking", color: "#ffffff" } } } },
    { label: "Statue", properties: { state: "still" }, webofworlds_extension: { role: "object", states: { still: { name: "Still", color: "#ffffff" } } } },
  ], { form: "flat" });
  assert.ok(made.ok, made.error);
  const added = (await readAs(personToken)).slice(10).map(({ name, state, action }) => ({ name, state, action }));
  assert.deepEqual(added, [{ name: "Clock", state: null, action: null }, { name: "Statue", state: "Still", action: null }], `the list says ${JSON.stringify(added)}`);
});

await check("authored-file", "A world file whose object has no name, or an action that leads nowhere, is refused", () => {
  assert.deepEqual(objectProblems(objects), []);
  const [lamp] = structuredClone(objects);
  lamp.label = "";
  lamp.states.off.action.to = "nowhere";
  assert.equal(objectProblems([lamp]).length, 2);
});

await closeAll();
rmSync(spatialDir, { recursive: true, force: true });

await finish({
  checkFile: "tools/behavior/world-contents.node.check.mjs",
  faults: [
    { statement: "one-rule", name: "an action asks for a write on the whole world", expect: /person's action was answered 403/, edits: [{ file: POLICY, find: "resource : 'wow/spatial/1/node/' + acted }", replace: "resource : 'world' }" }] },
    { statement: "read-is-not-write", name: "an action asks only for read", expect: /with a read grant only was answered 200/, edits: [{ file: POLICY, find: "acted !== null) return { scope : 'write', resource : 'wow/spatial/1/node/' + acted }", replace: "acted !== null) return { scope : 'read', resource : 'world' }" }] },
    { statement: "only-offered-actions", name: "any action name is taken", expect: /a stale action was answered 200/, edits: [{ file: SERVER, find: "if (!object.action || object.action.name !== name)", replace: "if (!object.action)" }] },
    { statement: "never-guessed", name: "a missing state is filled in", expect: /the list says .*Ticking/, edits: [{ file: SERVER, find: "? states[key] : null;", replace: "? states[key] : Object.values(states)[0];" }] },
  ],
});
