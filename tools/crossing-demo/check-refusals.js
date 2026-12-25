'use strict';

/*
 * The two ways a visitor can be left at the door without knowing why, checked over real HTTP.
 *
 *   node tools/crossing-demo/check-refusals.js [--port 27500] [--only R1,R2]
 *
 *   R1  a Universal Manifest 0.7 visitor (enterWorldUmV07) joins a Lab world that has the demo's size limit; the demo worlds
 *       take no such join, because it carries neither the ID of the pass nor an agreement, and they say so
 *   R2  every way a world refuses a join reaches the visitor as a plain reason
 *   R3  the errand agent says why a world did not let it in
 *   R4  the portal walk tells a world that said no from a world that is not there
 *   R5  the panel of the `?wow=` page shows why the visitor was not let in
 *
 * Each part takes ports of its own, so the parts can run side by side. Each planted fault must fail its part, for the
 * reason named with it.
 */

const fs = require('fs');
const path = require('path');
const { pathToFileURL } = require('url');
const { ROOT, run, finish, line, webModule, editedSource, makeTempDir, staleEdit } = require('../arch-i1/lib');
const { start, run: startPart } = require('./start');
const { createServer } = require('../../runtime/world-server/src/server');

const args = process.argv.slice(2);
const option = (name) => (args.includes(name) ? args[args.indexOf(name) + 1] || '' : null);
const PORT = Number(option('--port') || 27500);
const ONLY = option('--only') && option('--only').split(',');
const HANDSHAKE = 'runtime/world-server/src/runtime-handshake.js';
const web = (name) => import(pathToFileURL(path.join(ROOT, 'web', name)).href);
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const isJoin = (url, init) => String(url).endsWith('wow/user') && init && init.method === 'POST';
/** A failure to read an answer that is not there, instead of a reason. */
const BROKEN = /undefined|null|\[object|Cannot read|is not a function|Unexpected token/;

async function open(port, { change, server } = {}) {
  if (!server) return start(port, { change });
  editedSource(HANDSHAKE, server);
  process.env.CROSSING_FAULTS = JSON.stringify({ handshake: server });
  try { return await start(port, { change, worldScript: path.join(__dirname, 'check-world.js') }); } catch (error) { throw staleEdit('the demo with a planted fault did not start', error.message, 0); } finally { delete process.env.CROSSING_FAULTS; }
}
const told = (wrong, detail) => ({ ok: !wrong.length, detail: wrong.join('; ') || detail });

async function r1({ client }) {
  const { ADA, Visit } = await import('./visitor.mjs');
  const { enterWorldUmV07 } = await webModule('wow-handshake.mjs', client);
  const wrong = [];
  const wallet = { ...ADA, claims: { ...ADA.claims, avatar: { uri: 'https://ada.example/ada.glb', label: 'Ada' } } };
  const world = await plainWorld(PORT, { max_body_bytes: 16384, handshake: { base: `http://127.0.0.1:${PORT}/`, issues: [], claims: [{ name: 'avatar', required: true }, { name: 'preferences', required: true }, { name: 'display_name', required: false }] } });
  try {
    const entry = await enterWorldUmV07(world.base, { wallet });
    const answer = entry.answer || {};
    if (entry.status !== 201 || answer.outcome !== 'proceed') wrong.push(`the world answered ${entry.status}: ${entry.refused || answer.reason || JSON.stringify(answer)}`);
    else {
      const record = await (await fetch(new URL(answer.record, world.base))).json();
      if (record.outcome !== 'proceed' || record.pilot !== 'human' || record.um_version !== '0.7') wrong.push('the record reads ' + JSON.stringify(record));
    }
    // A proof made with another key, or for another world, still opens nothing.
    for (const [what, spoil] of [['a changed proof', (p) => { p.proofValue = 'A'.repeat(86); }], ['a proof for another world', (p) => { p.audience = 'https://elsewhere.example'; }]]) {
      const change = (url, init) => { if (!isJoin(url, init)) return fetch(url, init); const body = JSON.parse(init.body); for (const p of [body.proof, body.manifest.presentationProof]) if (p) spoil(p); return fetch(url, { ...init, body: JSON.stringify(body) }); };
      const bad = await enterWorldUmV07(world.base, { wallet, fetch: change });
      if (bad.status !== 403 && !wrong.length) wrong.push(`${what} was answered ${bad.status}`);
    }
  } finally { await world.close(); }
  const demo = await open(PORT + 1);
  try {
    for (const [base, words] of [[demo.a, /^this pass was given for another ID$/], [demo.b, /^this world has terms, and this form of join carries no agreement to them$/]]) {
      const { token } = await Visit.begin(base, demo.page);
      const { status, answer } = await enterWorldUmV07(base, { wallet, token });
      if (!wrong.length && (status !== 403 || !words.test(answer.reason))) wrong.push(`${base} answered ${status}: ${JSON.stringify(answer && answer.reason)}`);
    }
    return told(wrong, 'a Lab world answers 201 proceed; a changed proof and one for another world: 403; world A and world B say why they take no such join');
  } finally { await demo.close(); }
}

/** Each way to be refused without an outcome: what to do to the join, the status, and words of the world's reason. */
const TURNED_AWAY = [
  ['no pass', ({ init }) => ({ ...init, headers: { ...init.headers, Authorization: '' } }), 401, /unauthorized/],
  ['not a pass', ({ init }) => ({ ...init, headers: { ...init.headers, Authorization: 'Basic x' } }), 401, /carries no bearer token/],
  ['a pass that was changed', ({ init }) => ({ ...init, headers: { ...init.headers, Authorization: init.headers.Authorization.slice(0, -8) + 'AAAAAAAA' } }), 401, /signature does not verify/],
  ['a pass that opens less', ({ init, reader }) => ({ ...init, headers: { ...init.headers, Authorization: 'Bearer ' + reader } }), 403, /no grant of this world covers enter/],
  ['a body that is not JSON', ({ init }) => ({ ...init, body: '{' }), 400, /bad json/],
  ['a body that is not a join', ({ init }) => ({ ...init, body: '{}' }), 400, /invalid join: .*manifest/],
  ['a body that is too large', ({ init }) => ({ ...init, body: JSON.stringify({ x: 'x'.repeat(1100000) }) }), 413, /payload too large/],
  ['a proxy\'s own page', () => new Response('<html>502</html>', { status: 502 }), 502, /gave no reason/],
];

/** Each way a world answers deny to a join it could read: the change to what is sent, and words of its reason. */
const DENIED = [
  ['no claims', ({ body }) => { delete body.manifest.claims; }, /no manifest with a subject and claims/],
  ['another kind of subject', ({ body }) => { body.manifest.subject = 'did:web:ada.example'; }, /not a did:key/],
  ['a claim changed after signing', ({ body }) => { body.manifest.claims.age = { value: 99 }; }, /integrity check failed/],
  ['another kind of proof', ({ body }) => { body.proof = {}; }, /holder proof missing/],
  ['another visitor\'s proof', ({ body, other }) => { body.proof = other.proof; }, /not signed by the manifest subject/],
  ['a proof made with another method', async (c) => { c.body.proof = (await c.make({}, { key: await c.newKey('Ed25519') })).proof; }, /not signed by the manifest subject/],
  ['a subject that is no key', ({ body }) => { body.manifest.subject = 'did:key:zNotAKey'; }, /integrity check failed/],
  ['a proof for another manifest', async (c) => { const key = await c.key(); c.body = { ...await c.make({}, { key }), manifest: (await c.make({ display_name: 'Eve' }, { key })).manifest }; }, /made for another manifest/],
  ['a proof for another world', async (c) => { c.body = await c.make({}, { audience: 'https://elsewhere.example/' }); }, /not this world/],
  ['a clock that is an hour slow', async (c) => { c.body = await c.make({}, { created: new Date(Date.now() - 3600000).toISOString() }); }, /not fresh; is the clock of this device right/],
  ['a join sent twice', async (c) => { await c.send(c.body); }, /already used/],
  ['a pilot of no known kind', ({ body }) => { body.pilot = 'robot'; }, /pilot statement malformed/],
  ['a needed claim left out', async (c) => { c.body = await c.make({}); }, /required claim not satisfied: avatar, preferences/],
];

async function r2({ client, server }) {
  const { ADA, Visit } = await import('./visitor.mjs');
  const hs = await webModule('wow-handshake.mjs', client);
  let secret;
  const demo = await open(PORT + 10, { server, change: (config) => { secret = config.b.agents[0]; return config; } });
  const short = await open(PORT + 50, { change: (config) => { config.b.limits = { ...config.b.limits, pass_s: 25 }; config.a.limits = { ...config.a.limits, requests: { per_s: 0.001, burst: 4 } }; return config; } });
  const wrong = [];
  /** Enter through the demo's own visitor, with the join changed on its way. */
  const enter = async (visit, onJoin) => {
    const enterWith = (base, options) => hs.enterWorld(base, { ...options, fetch: async (url, init) => { if (!isJoin(url, init)) return fetch(url, init); const out = await onJoin(init); return out instanceof Response ? out : fetch(url, out); } });
    try { return { entry: await visit.enter(ADA, [], { enterWith }) }; } catch (error) { return { said: error.message }; }
  };
  /** Wait until a visitor's pass is over, by the time written in it. */
  const ended = ({ token }) => sleep(JSON.parse(Buffer.from(token.split('.')[1], 'base64url')).exp * 1000 - Date.now() + 200);
  const expect = (what, said, status, words) => { if (!said || BROKEN.test(said) || !words.test(said) || !said.includes(`(${status})`)) wrong.push(`${what}: the visitor hears ${JSON.stringify(said)}`); };
  try {
    const r = await fetch(demo.b + 'oauth/token', { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded', Authorization: 'Basic ' + Buffer.from(`${secret.id}:${secret.secret}`).toString('base64') }, body: 'grant_type=client_credentials' });
    const reader = (await r.json()).access_token;
    for (const [what, change, status, words] of TURNED_AWAY) expect(what, (await enter(await Visit.begin(demo.b, demo.page), (init) => change({ init, reader }))).said, status, words);

    // A real pass that runs out: between the read and the join, and before the read.
    const late = await Visit.begin(short.b, short.page);
    expect('a pass that ran out before the join', (await enter(late, async (init) => { await ended(late); return init; })).said, 401, /the join: the token has expired/);
    expect('a pass that ran out before the visitor came', (await enter(late, (init) => init)).said, 401, /to describe itself: the token has expired/);
    const hurried = await Visit.begin(short.a, short.page); // the door, the pass, the read and the join are the four it takes
    await enter(hurried, (init) => init);
    expect('too many requests', (await enter(hurried, (init) => init)).said, 429, /too many requests/);

    for (const [what, change, words] of DENIED) {
      const visit = await Visit.begin(demo.b, demo.page);
      const { entry, said } = await enter(visit, async (init) => {
        const make = async (values, more = {}) => hs.presentation({ values, key: visit.key, audience: demo.b, pilot: 'human', ...more });
        const c = { body: JSON.parse(init.body), other: await make({}, { key: await hs.visitKey(visit.key.method) }), make, key: () => visit.key, newKey: hs.visitKey, send: (body) => fetch(demo.b + 'wow/user', { ...init, body: JSON.stringify(body) }) };
        await change(c);
        return { ...init, body: JSON.stringify(c.body) };
      });
      const { outcome, reason } = (entry && entry.answer) || {};
      if (outcome !== 'deny' || !words.test(reason) || BROKEN.test(reason)) wrong.push(`${what}: ${said || outcome}, ${JSON.stringify(reason)}`);
    }
    return told(wrong, `${TURNED_AWAY.length + 3} refusals without an outcome and ${DENIED.length} denials, each with the world's reason`);
  } finally { await Promise.all([demo.close(), short.close()]); }
}

/** The agent's program with a planted fault, in a folder that holds what it needs. */
function agentCopy(edits) {
  const dir = path.join(makeTempDir('agent'), 'tools', 'crossing-demo');
  fs.mkdirSync(dir, { recursive: true });
  fs.symlinkSync(path.join(ROOT, 'web'), path.join(dir, '..', '..', 'web'), 'dir');
  for (const file of ['common.js', 'limits.js', 'visitor.mjs']) fs.symlinkSync(path.join(__dirname, file), path.join(dir, file));
  fs.copyFileSync(path.join(__dirname, 'agent.js'), path.join(dir, 'agent.js')); // not a link: a link would lead back to the real steps
  fs.writeFileSync(path.join(dir, 'agent-steps.js'), editedSource('tools/crossing-demo/agent-steps.js', edits));
  return path.join(dir, 'agent.js');
}

async function r3({ agent }) {
  const { ADA, Visit, Agent } = await import('./visitor.mjs');
  let settings;
  const demo = await open(PORT + 20, { change: (config) => { config.a.agents[0].scopes = ['read']; settings = config.agent; return config; } });
  const copy = agent && await startPart(agentCopy(agent), { ...settings, port: PORT + 25 });
  try {
    const visit = await Visit.begin(demo.b, demo.page);
    await visit.enter(ADA);
    const note = await visit.allowAgent(demo.agentIds[demo.b], ['read', 'observe', 'enter', 'order']);
    const said = await new Agent(copy ? `http://127.0.0.1:${PORT + 25}/` : demo.agent).send(note, 'Ada').then(() => 'accepted', (error) => error.message);
    return told(/^world A did not let the agent in: the world refused the join: no grant of this world covers enter \(403\)$/.test(said) ? [] : [`the agent says ${JSON.stringify(said)}`], `the agent says ${JSON.stringify(said)}`);
  } finally { if (copy) copy.child.kill(); await demo.close(); }
}

/** A plain Lab world with no portal, so it refuses every exit. */
async function plainWorld(port, more = {}) {
  const saved = process.env.OSL_WOW_SPATIAL_DIR;
  process.env.OSL_WOW_SPATIAL_DIR = makeTempDir('refusals');
  try {
    const built = createServer('b', { http_port: port, portals: [], ...more });
    await new Promise((resolve, reject) => { built.server.once('error', reject); built.server.listen(port, '127.0.0.1', resolve); });
    return { base: `http://127.0.0.1:${port}/`, close: () => built.closeAll() };
  } finally { if (saved === undefined) delete process.env.OSL_WOW_SPATIAL_DIR; else process.env.OSL_WOW_SPATIAL_DIR = saved; }
}

async function r4({ portal, sentence }) {
  const { crossPortal } = await webModule('wow-portal.mjs', portal);
  const { refusalSentence } = await webModule('main-demo-portals.mjs', sentence);
  const { createLiveAdapterTransport } = await web('live-adapter-transport.mjs');
  const demo = await open(PORT + 30);
  const plain = await plainWorld(PORT + 35);
  const wrong = [];
  const heard = [];
  try {
    for (const [destination, words] of [
      [demo.a, /^World A did not let you in \(HTTP 401, unauthorized\)\. You are still here\.$/],
      [`http://127.0.0.1:${PORT + 39}/`, /^Destination offline: World A did not answer \(no connection\)\. You are still here\.$/],
    ]) {
      const { crossed, reason } = await crossPortal({ destination }, { navigate: () => wrong.push('the visitor left for ' + destination) });
      const says = refusalSentence({ kind: 'offline', reason: String(reason) }, 'World A');
      if (crossed || !words.test(says)) wrong.push(`the walk to ${destination} says ${JSON.stringify(says)}`);
      heard.push(says);
    }
    // The world the visitor is in refuses the exit: its own words travel with the error.
    const refusal = await createLiveAdapterTransport().postJson(plain.base + 'portal/exit-intent', { portal_id: 'x' }).then(() => null, (error) => error);
    if (!refusal || !/no portal configured/.test((refusal.body || {}).message)) wrong.push('the exit was answered ' + (refusal && refusal.message));
    else {
      const says = refusalSentence({ kind: 'offline', reason: `the crossing failed (exit refused): ${refusal.body.message}` }, 'World A');
      if (!/^This world did not let you leave \(no portal configured on [^)]+\)\. You are still here\.$/.test(says)) wrong.push('a refused exit says ' + JSON.stringify(says));
      heard.push(says);
    }
    return told(wrong, heard.join(' | '));
  } finally { await Promise.all([demo.close(), plain.close()]); }
}

async function r5({ panel }) {
  const { presentHandshake } = await webModule('wow-handshake-mount.mjs', panel);
  const demo = await open(PORT + 40);
  const { Visit } = await import('./visitor.mjs');
  try {
    const { token } = await Visit.begin(demo.b, demo.page);
    // The page's own requests, with a pass that is good for the read and not for the join.
    const asPage = (url, init = {}) => fetch(url, { ...init, headers: { ...init.headers, Authorization: 'Bearer ' + (isJoin(url, init) ? token.slice(0, -8) + 'AAAAAAAA' : token) } });
    const el = { style: {}, setAttribute() {}, remove() {}, innerHTML: '' };
    const document = { getElementById: () => null, createElement: () => el, body: { appendChild() {}, setAttribute() {} } };
    const logged = [];
    await presentHandshake({ hostUrl: demo.b, pageUrl: demo.page, fetch: asPage, document, window: {}, logLine: (text) => logged.push(text) });
    const shown = el.innerHTML.replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ');
    const words = /the world refused the join: the token(&#39;|')s signature does not verify \(401\)/;
    const wrong = [];
    if (!words.test(shown) || /nothing\. the world/.test(shown)) wrong.push('the panel says ' + JSON.stringify(shown));
    if (!/^wow handshake: not let in \(the world refused the join/.test(logged[0])) wrong.push('the log says ' + JSON.stringify(logged));
    return told(wrong, shown.trim());
  } finally { await demo.close(); }
}

const UNANSWERED = ['const unanswered = (status, answer) => (answer && answer.outcome ? null : refusalText("the join", status, answer));', 'const unanswered = () => null;'];
const PARTS = [
  ['R1', 'a Universal Manifest 0.7 visitor joins a Lab world over HTTP; the demo worlds take no such join and say why', r1, [
    { name: 'the join leaves out its proof, as before', impl: { client: [['    proof: built.manifest.presentationProof, // a join carries the holder proof beside the manifest (UserJoin)\n', '']] }, because: /answered 400: .*required property 'proof'/ },
    { name: 'the join carries the visitor\'s own evaluation, as before', impl: { client: [['body: JSON.stringify(sentOf(body)),', 'body: JSON.stringify(body),']] }, because: /answered 413: / },
  ]],
  ['R2', 'every way a world refuses a join reaches the visitor as a plain reason', r2, [
    { name: 'a refusal without an outcome is taken for an answer, as before', impl: { client: [UNANSWERED] }, because: /a pass that ran out before the join: the visitor hears "Cannot read properties of undefined/ },
    { name: 'the read gives only its status, as before', impl: { client: [['throw new Error(refusalText("to describe itself", r.status, await r.json().catch(() => null)));', 'throw new Error(`the World resource answered ${r.status}`);']] }, because: /before the visitor came: the visitor hears "the World resource answered 401"/ },
    { name: 'a world gives no reason for a used proof', impl: { server: [["reason : 'holder proof failed: its nonce was already used (a replay)'", 'reason : undefined']] }, because: /a join sent twice: deny, undefined/ },
  ]],
  ['R3', 'the errand agent says why a world did not let it in', r3, [
    { name: 'the agent reads a reason that is not there, as before', impl: { agent: [["if (entry.refused || !entry.answer.user) throw new Error(called + ' did not let the agent in: ' + (entry.refused || entry.answer.reason));", "if (!entry.answer.user) throw new Error(called + ' did not let the agent in: ' + entry.answer.reason);"]] }, because: /did not let the agent in: undefined/ },
  ]],
  ['R4', 'the portal walk tells a world that said no from a world that is not there', r4, [
    { name: 'every failure is called offline, as before', impl: { portal: [['if (error.status >= 400 && error.status < 500) return', 'if (false) return']] }, because: /says "Destination offline: World A did not answer \(HTTP 401\)/ },
    { name: 'a refused exit is blamed on the destination, as before', impl: { sentence: [['  if (exit) return', '  if (false) return']] }, because: /a refused exit says "Destination offline: World A did not answer/ },
  ]],
  ['R5', 'the panel of the ?wow= page shows why the visitor was not let in', r5, [
    { name: 'the panel says nothing was sent, though the join was', impl: { panel: [['result.status == null ? row("Sent"', 'true ? row("Sent"']] }, because: /the panel says .*nothing\. the world refused/ },
  ]],
];

async function main() {
  line('Refused at the door: every reason reaches the visitor');
  for (const [id, title, check, faults] of PARTS) if (!ONLY || ONLY.includes(id)) await run(id, title, check, {}, faults);
  finish(`crossing-demo-refusals${ONLY ? '-' + ONLY.join('-') : ''}.json`, 'the refusals of the crossing demo');
  process.exit(process.exitCode || 0);
}

main().catch((error) => { console.error(error); process.exit(1); });
