'use strict';

/*
 * The crossing demo, checked from the first step to the last.
 *
 *   node tools/crossing-demo/check.js [--port 17940] [--only C | T | B | C7,C8] [--browser [folder for pictures]]
 *
 * Each walk starts the real demo (start.js: five processes) and takes the same steps as the page, through the same
 * code (visitor.mjs). C1 to C6 judge what the worlds themselves answered and recorded:
 *
 *   C1  two worlds: separate processes, origins, authorization servers and signing keys
 *   C2  the person enters A, crosses by A's portal, and B gets only what was allowed
 *   C3  the agent crosses, names the person it acts for, does the allowed action and is refused the other
 *   C4  a note opens nothing by itself, and a forged note or one for another visitor gets no token
 *   C5  the person withdraws: the agent's next action is refused and its stream closes within 5 seconds
 *   C6  one visitor cannot read or end another visitor's agent
 *   C7  nothing that worlds A and B receive or keep joins one visitor's two visits, except the name the visitor gave both
 *   C8  a stranger cannot fill the demo: requests, passes, streams and orders are capped, and what has ended is let go
 *   C9  another person can start world B on its own, with one secret shared with the agent
 *   C10 to C17  a visitor who comes back, bans, and a cleared key (check-returning.js)
 *   T1 to T8  what a visitor refuses and what a world answers (check-terms.js)
 *   B1  (--browser) a newcomer walks the page by its buttons, on a wide and a narrow screen
 *   B2  (--browser) the page says who runs each world
 *
 * Each check also walks demos with a planted fault. The fault must fail that check, for the reason named with it.
 */

const fs = require('fs');
const path = require('path');
const { pathToFileURL } = require('url');
const { ROOT, run: runCheck, finish, line, editedSource, webModule, staleEdit } = require('../arch-i1/lib');
const { start } = require('./start');
const { spawn } = require('child_process');

const args = process.argv.slice(2);
const option = (name) => (args.includes(name) ? args[args.indexOf(name) + 1] || '' : null);
const PORT = Number(option('--port') || 17940);
const ONLY = option('--only') && option('--only').split(',');
/** Run one check, unless --only names others: by a letter (C, T, B) or by name. */
const run = (id, ...rest) => (!ONLY || ONLY.includes(id) || ONLY.includes(id[0]) ? runCheck(id, ...rest) : null);
const MAY = ['read', 'observe', 'enter', 'order'];
const SRC = 'runtime/world-server/src/';
const FILES = { auth: SRC + 'world-auth.js', policy: SRC + 'world-auth-policy.js', server: SRC + 'server.js', handshake: SRC + 'runtime-handshake.js', agreements: SRC + 'runtime-agreements.js', door: 'tools/crossing-demo/world.js', limits: 'tools/crossing-demo/limits.js', book: SRC + 'known-visitors.js' };
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);

/** Start the demo, real or with faults, or with changed settings. A demo that does not start is a harness error. */
async function open(faults, change) {
  const inWorld = Object.entries(faults).filter(([name]) => FILES[name]);
  for (const [name, edits] of inWorld) editedSource(FILES[name], edits);
  if (!inWorld.length && !change) return start(PORT);
  process.env.CROSSING_FAULTS = JSON.stringify(Object.fromEntries(inWorld));
  try { return await start(PORT, { worldScript: path.join(__dirname, 'check-world.js'), change }); } catch (error) { throw staleEdit('the demo with a planted fault did not start', error.message, 0); } finally { delete process.env.CROSSING_FAULTS; }
}

const json = async (url, token, init = {}) => {
  const r = await fetch(url, { ...init, headers: { ...(token ? { Authorization: 'Bearer ' + token } : {}), ...(init.headers || {}) } });
  return { status: r.status, json: await r.json().catch(() => null) };
};

/** Every step of the path, and what the worlds answered at each. A step that throws is kept as an error. */
async function walk(faults) {
  const { ADA, Visit, Agent } = await import('./visitor.mjs');
  const signing = await import(pathToFileURL(path.join(ROOT, 'web', 'signing', 'index.mjs')).href);
  const enter = faults.agent && { enterWith: (await webModule('wow-handshake.mjs', faults.agent)).enterWorld };
  const demo = await open(faults);
  const agentId = demo.agentIds[demo.b];
  const e = { errors: [], wallet: ADA.claims, agentId };
  const step = async (name, fn) => { try { await fn(); } catch (error) { e.errors.push(name + ': ' + error.message); } };
  let a, b, agent, note;
  const refusedErrand = (n) => new Agent(demo.agent).send(n, 'nobody').then(() => 'accepted', (error) => error.message);
  try {
    await step('two worlds', async () => {
      a = await Visit.begin(demo.a, demo.page);
      e.pids = demo.processes.map((p) => p.pid);
      e.issuers = [];
      for (const base of [demo.a, demo.b]) e.issuers.push((await json(base + '.well-known/oauth-authorization-server')).json);
      e.passOfAAtB = await json(demo.b + 'wow/world', a.token);
      e.noPass = await json(demo.b + 'wow/world');
    });
    await step('the person enters A', async () => {
      e.enterA = await a.enter(ADA, [], enter);
      e.receivedA = await a.received();
      e.portal = (await a.portals())[0];
    });
    await step('the person crosses to B', async () => {
      b = await Visit.begin(e.portal.destination, demo.page);
      e.subject = b.subject;
      e.enterB = await b.enter(ADA, [], enter);
      e.receivedB = await b.received();
      const file = await fetch(e.receivedB.received.find((c) => c.name === 'avatar').value.uri);
      e.avatarFile = { status: file.status, type: file.headers.get('content-type'), bytes: (await file.arrayBuffer()).byteLength };
      e.leftA = await a.leave();
    });
    await step('others keep things back', async () => {
      const shy = await Visit.begin(demo.b, demo.page);
      await shy.enter({ ...ADA, refuses: [] }, ['display_name'], enter);
      e.shy = await shy.received();
      const closed = await Visit.begin(demo.b, demo.page);
      e.closed = (await closed.enter(ADA, ['avatar'], enter)).answer;
      e.openAsk = await Visit.begin(demo.b, demo.page);
      e.fine = (await e.openAsk.enter({ ...ADA, refuses: [] }, [], enter)).answer;
    });
    await step('the agent crosses', async () => {
      note = await b.allowAgent(agentId, MAY);
      e.noteAsPass = await json(demo.b + 'wow/world', note);
      agent = new Agent(demo.agent);
      e.usersBefore = (await b.world()).users.active_user_count;
      e.run = await agent.send(note, 'user 1');
      e.usersWith = (await b.world()).users.active_user_count;
      e.order = await agent.try('order');
      e.price = await agent.try('price');
      e.things = await b.things();
      e.log = (await b.log()).entries;
    });
    await step('bad notes', async () => {
      const [head, body] = note.split('.');
      const thief = await signing.makeKey(e.enterB.method);
      e.forged = await refusedErrand(`${head}.${body}.${signing.bytesToBase64Url(await signing.signWith(thief, new TextEncoder().encode(`${head}.${body}`)))}`);
      const other = await Visit.begin(demo.b, demo.page);
      await other.enter(ADA);
      await other.allowAgent(agentId, MAY);
      const { jti: ticket } = JSON.parse(Buffer.from(body, 'base64url').toString('utf8'));
      e.borrowed = await refusedErrand(await other.note(agentId, ticket));
      e.otherLog = (await other.log()).entries;
      e.otherWithdrew = await other.withdrawAgent();
      e.orderAfterOther = await agent.try('order');
      const theirs = await json(demo.b + 'door/agent', agent.run && note, { method: 'DELETE' });
      e.noteAtDoor = theirs.status;
      e.greedy = await json(demo.b + 'door/agent', other.token, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ agent: agentId, may: ['write'] }) });
      await other.leave();
    });
    await step('the person withdraws', async () => {
      e.streamBefore = (await agent.state()).stream;
      e.withdrawn = await b.withdrawAgent();
      e.orderAfter = await agent.try('order');
      while (Date.now() - e.withdrawn.at < 5500 && (await agent.state()).stream.open) await sleep(50);
      e.streamAfter = (await agent.state()).stream;
      await b.allowAgent(agentId, MAY);
      e.noteAfter = await refusedErrand(note);
      await b.withdrawAgent();
      e.usersAfter = (await b.world()).users.active_user_count;
      e.logAfter = (await b.log()).entries;
      e.ordersAfter = (await b.things()).find((n) => n.label === 'Order board').children.length;
    });
  } finally { await demo.close(); }
  return e;
}

/**
 * How every public key starts when it is written as SPKI in base64: the same 12 bytes for each Ed25519 key (RFC 8410), the
 * same 24 for each P-384 key (RFC 5480). When the key's own part starts with "/" or "+", 1 time in 32, this start would
 * count as a word of its own.
 */
const KEY_START = /MCowBQYDK2VwAyEA|MHYwEAYHKoZIzj0CAQYFK4EEACIDYgAE/g;

/** Every word and number in a value, with what is inside tokens and JSON text, and without times. */
function wordsIn(value, out = new Set()) {
  if (value && typeof value === 'object') { for (const [k, v] of Object.entries(value)) if (k !== 'content-length') wordsIn(v, out); return out; }
  const text = String(value).replace(/\d{4}-\d\d-\d\dT[\d:.]+Z/g, ' ').replace(KEY_START, ' ');
  let inner = null;
  try { inner = JSON.parse(text); } catch (e) { inner = null; }
  if (inner && typeof inner === 'object') return wordsIn(inner, out);
  for (const word of text.split(/[^A-Za-z0-9_-]+/)) {
    if (word.length < 3 || /^1[789]\d{8}(\d{3})?$/.test(word)) continue;
    out.add(word);
    if (/^eyJ/.test(word)) wordsIn(Buffer.from(word, 'base64url').toString('utf8'), out);
  }
  return out;
}

/**
 * What worlds A and B both saw, when `atA` visits A and `atB` visits B. World A asks for the avatar too, here only, so
 * that both worlds receive one. Each visitor also sends the agent, which passes through A. The worlds let nothing go before
 * they are asked: a clean-up between two runs would leave a word in one that is missing in the other.
 */
async function bothSaw(faults, atA, atB, visit = 'one-time') {
  const { Visit, Agent, ownAddress } = await import('./visitor.mjs');
  const { memoryKeys } = await import(pathToFileURL(path.join(ROOT, 'web', 'visit-keys.mjs')).href);
  const demo = await open(faults, (config) => { config.a.asks.push({ name: 'avatar', required: false }); for (const world of [config.a, config.b]) world.limits = { ...world.limits, sweep_s: 3600 }; return (faults.settings || ((same) => same))(config); });
  try {
    const codes = new Map();
    /** The code a visitor runs: their own copy, so a fault that keeps something keeps it per visitor. */
    const code = async (visitor) => {
      if (!codes.has(visitor)) {
        let kept = null;
        const altered = faults.agent && await webModule('wow-handshake.mjs', faults.agent);
        codes.set(visitor, {
          begin: { visit, keys: memoryKeys(), ...(altered ? { keyWith: altered.keyForVisit } : {}) },
          enter: { ...(altered ? { enterWith: altered.enterWorld } : {}), ...(faults.oneAddress ? { address: async (home, name) => (kept = kept || await ownAddress(home, name)) } : {}) },
        });
      }
      return codes.get(visitor);
    };
    const [codeA, codeB] = [await code(atA), await code(atB)];
    const a = await Visit.begin(demo.a, demo.page, codeA.begin);
    await a.enter(atA, [], codeA.enter);
    const [portal] = await a.portals();
    const b = await Visit.begin(portal.destination, demo.page, codeB.begin);
    await b.enter(atB, [], codeB.enter);
    await a.leave();
    const agent = new Agent(demo.agent);
    await agent.send(await b.allowAgent(await agent.idAt(demo.b), MAY), 'user 1');
    await agent.try('order');
    await b.withdrawAgent();
    const [inA, inB] = await Promise.all(demo.processes.slice(0, 2).map(report));
    const [wordsA, wordsB] = [wordsIn(inA), wordsIn(inB)];
    return { shared: [...wordsA].filter((w) => wordsB.has(w)), agents: [demo.a, demo.b].map((world) => demo.agentIds[world]), seen: [wordsA, wordsB], requests: [inA.received.length, inB.received.length] };
  } finally { await demo.close(); }
}

/** What a world writes by its own clock: two worlds that ran long enough share it, whoever was there. */
const OWN_CLOCK = /^(demo-republish-ambient-drift|republish_ambient_drift|tick_\d+)$/;

/** One visitor in both worlds, against two visitors in one world each: what only the first case shares can join visits. */
async function joinable({ visit, ...faults }) {
  const { ADA } = await import('./visitor.mjs');
  const bob = { ...ADA, claims: { ...ADA.claims, display_name: 'Bob', avatar: 'bob' } };
  const both = await bothSaw(faults, ADA, ADA, visit);
  const apart = new Set((await bothSaw(faults, ADA, bob, visit)).shared);
  const links = both.shared.filter((w) => !apart.has(w) && !OWN_CLOCK.test(w));
  return { ok: same(links, ['Ada']), detail: links.length === 0 ? 'the test does not even see the name given to both' : `worlds A and B received ${both.requests.join(' and ')} requests; only in common because it is one visitor: ${links.join(', ')}` };
}

/** Ask a demo world, through the process channel, for all it received and kept (check-world.js). */
const report = ({ child }) => new Promise((resolve) => { child.once('message', resolve); child.send('report'); });

/** The demo with small limits, used by strangers at two addresses behind a proxy, until it refuses and then lets go. */
async function crowd(faults) {
  const { ADA, Visit, Agent } = await import('./visitor.mjs');
  const small = { requests: { per_s: 20, burst: 60 }, everyone: { per_s: 200, burst: 600 }, streams: { each: 2, all: 9 }, passes: { each: 4, all: 9 }, errands: { each: 9, all: 9 }, orders: 2, order_s: 2, pass_s: 6, sweep_s: 0.2 };
  const demo = await open(faults, (config) => { for (const part of Object.values(config)) Object.assign(part, { proxied: true, limits: small }); return config; });
  const wrong = [];
  const expect = (ok, text) => { if (!ok) wrong.push(text); };
  const from = (address, url, init = {}) => json(url, init.token, { ...init, headers: { 'X-Forwarded-For': address, ...(init.headers || {}) } });
  const atB = `http://127.0.0.1:${PORT + 2}/`; // past any proxy, which would write the address itself
  const { presentation, visitKey } = await webModule('wow-handshake.mjs');
  const passFrom = async (address) => from(address, atB + 'door/pass', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ visit: 'one-time', ...await presentation({ values: {}, key: await visitKey(), audience: demo.b, pilot: 'human' }) }) });
  const world = demo.processes[1];
  try {
    const empty = (await report(world)).kept;
    const started = Date.now();
    const ada = await Visit.begin(demo.b, demo.page);
    await ada.enter(ADA);
    const agent = new Agent(demo.agent);
    await agent.send(await ada.allowAgent(demo.agentIds[demo.b], MAY), 'user 1');
    const orders = [];
    for (let i = 0; i < 3; i++) orders.push(await agent.try('order'));
    const onBoard = async () => (await ada.things()).find((n) => n.label === 'Order board').children.length;
    const full = await onBoard();
    expect(same(orders.map((o) => o.status), [200, 200, 200]) && full === 2, 'orders beyond the cap: ' + JSON.stringify(orders) + ', on the board ' + full);
    await sleep(2600);
    const old = await onBoard();
    expect(old === 0, 'an old order was not let go: ' + old + ' on the board');
    const later = await agent.try('order');
    expect(later.status === 200, 'no new order after the old ones ended: ' + JSON.stringify(later));

    const elsewhere = await from('192.0.2.7', atB + 'fabric/presence/register', { token: ada.token, method: 'POST', body: '{}' });
    expect(elsewhere.status === 404, 'the world offers a route the demo does not use: ' + elsewhere.status);

    const passes = (await Promise.all([1, 2, 3, 4, 5].map(() => passFrom('192.0.2.1')))).map((r) => r.status).sort();
    expect(same(passes, [201, 201, 201, 201, 503]), 'passes for one address: ' + passes);
    expect((await passFrom('192.0.2.2')).status === 201, 'one address used up the passes of another');

    const streams = await Promise.all([1, 2, 3].map(() => new Promise((resolve) => { const s = new WebSocket(atB.replace('http', 'ws') + 'events'); s.onopen = () => resolve('open'); s.onerror = () => resolve('refused'); })));
    expect(streams.filter((s) => s === 'refused').length >= 1, 'streams for one address: ' + streams);

    const flood = await Promise.all(Array.from({ length: 120 }, (_, i) => from(`203.0.113.${i}, 192.0.2.3`, atB + 'healthz')));
    const refused = flood.filter((r) => r.status === 429).length;
    expect(refused >= 30, 'a flood from one address that names others: ' + refused + ' of 120 refused');
    expect((await from('192.0.2.4', atB + 'healthz')).status === 200, 'the flood shut out another address');

    await sleep(Math.max(0, started + 13500 - Date.now()));
    expect((await passFrom('192.0.2.1')).status === 201, 'an ended pass still counts');
    const { kept } = await report(world);
    const left = { permissions: kept.grants.length - empty.grants.length, visitors: kept.door.visitors.length, joins: kept.joins.length, agreements: kept.agreements };
    expect(same(left, { permissions: 3, visitors: 1, joins: 0, agreements: 0 }), 'still kept after everything ended (one visitor and 3 permissions belong to the newest pass): ' + JSON.stringify(left));
    const seen = await json(demo.b + 'wow/world', (await passFrom('192.0.2.8')).json.token);
    expect(seen.json.users.active_user_count === empty.present, 'people who left are still counted: ' + seen.json.users.active_user_count);
    return { ok: !wrong.length, detail: wrong.join('; ') || `orders ${orders.map((o) => o.status).join(' ')}, then ${later.status} once old ones ended; passes ${passes.join(' ')}; streams ${streams.join(' ')}; flood: ${refused} of 120 refused, another address served; after the passes ended: ${JSON.stringify(left)}` };
  } finally { await demo.close(); }
}

/**
 * The demo with world B started on its own by start-world.js, as another person would. `secret` is what that person was
 * given; `change` is for start(). Returns the demo; its close() stops both.
 */
async function openApart({ secret = 'agreed-between-two-people-0123456789', given = secret, change } = {}) {
  const [page, , world] = (process.env.CROSSING_PUBLIC || [0, 1, 2].map((n) => `http://127.0.0.1:${PORT + n}/`).join(' ')).split(' ');
  const child = spawn(process.execPath, [path.join(__dirname, 'start-world.js'), String(PORT + 2)], { env: { ...process.env, CROSSING_WORLD: world, CROSSING_PAGE: page, CROSSING_SECRET: given }, stdio: ['ignore', 'pipe', 'inherit'] });
  const ended = new Promise((resolve) => { child.once('exit', resolve); });
  const stop = async () => { child.kill('SIGTERM'); await ended; };
  await Promise.race([new Promise((resolve) => { child.stdout.once('data', resolve); }), ended.then((code) => { throw new Error('world B stopped before it was ready (' + code + ')'); })]);
  Object.assign(process.env, { CROSSING_B_RUN_BY: 'Bea', CROSSING_B_SECRET: secret });
  try {
    const demo = await start(PORT, { change });
    return { ...demo, close: async () => { await demo.close(); await stop(); } };
  } catch (error) { await stop(); throw error; } finally { delete process.env.CROSSING_B_RUN_BY; delete process.env.CROSSING_B_SECRET; }
}

async function apart({ given }) {
  const { ADA, Visit, Agent } = await import('./visitor.mjs');
  const demo = await openApart({ given });
  try {
    const a = await Visit.begin(demo.a, demo.page);
    await a.enter(ADA);
    const b = await Visit.begin((await a.portals())[0].destination, demo.page);
    const { answer } = await b.enter(ADA);
    const agent = new Agent(demo.agent);
    const sent = await b.allowAgent(demo.agentIds[demo.b], MAY).then((note) => agent.send(note, 'user 1')).then(() => null, (error) => error.message);
    if (sent) return { ok: false, detail: 'the agent did not get in: ' + sent };
    const [order, price] = [await agent.try('order'), await agent.try('price')];
    await b.withdrawAgent();
    const after = await agent.try('order');
    const says = (await json(demo.page + 'config.json')).json.b_run_by;
    const statuses = [order.status, price.status, after.status];
    return { ok: demo.processes.length === 4 && answer.outcome === 'proceed-in-part' && same(statuses, [200, 403, 403]) && says === 'Bea', detail: `world B started on its own, the other ${demo.processes.length} parts apart from it; Ada: ${answer.outcome}; the agent: order ${order.status}, price ${price.status}, after she withdrew ${after.status}; the page names ${says}` };
  } finally { await demo.close(); }
}

/** Judge one walk: `claims` lists [holds, what is wrong otherwise]. */
const verdict = (e, claims, detail) => {
  const wrong = claims.filter(([ok]) => !ok).map(([, text]) => text);
  return { ok: !wrong.length, detail: wrong.length ? [...wrong, ...e.errors].join('; ') : detail };
};

const names = (r) => (r ? r.received.map((c) => c.name).sort() : []);
const allowedFor = (r) => r && r.asked.map((c) => c.name).sort();
const actsOf = (log, method) => (log || []).filter((d) => d.method === method && d.path.includes('/node/') && d.actors.length);

const judges = {
  C1: (e) => verdict(e, [
    [e.errors.length === 0, 'a step failed'],
    [new Set(e.pids).size === 5, 'the five parts do not run in five processes'],
    [e.issuers && e.issuers[0].issuer !== e.issuers[1].issuer && e.issuers[0].token_endpoint !== e.issuers[1].token_endpoint, 'the worlds share an authorization server'],
    [e.noPass.status === 401, 'B answers without a pass'],
    [e.passOfAAtB.status === 401 && /signature does not verify/.test(e.passOfAAtB.json.error_description), 'A\'s pass at B was not refused for its signature: ' + JSON.stringify(e.passOfAAtB)],
  ], `5 processes, issuers ${e.issuers && e.issuers.map((i) => i.issuer).join(' and ')}; A's pass at B: 401, the signature does not verify`),
  C2: (e) => verdict(e, [
    [e.errors.length === 0, 'a step failed'],
    [e.avatarFile && e.avatarFile.status === 200 && e.avatarFile.type === 'model/gltf-binary', 'the address B got does not lead to the avatar: ' + JSON.stringify(e.avatarFile)],
    [e.enterA && e.enterA.answer.outcome === 'proceed' && same(names(e.receivedA), ['display_name']), 'A received more than the name: ' + names(e.receivedA)],
    [e.leftA && e.leftA.deleted === true, 'the person did not leave A'],
    [same(names(e.receivedB), allowedFor(e.receivedB)) && e.receivedB.received.every((c) => c.name === 'avatar' || same(c.value, e.wallet[c.name])), 'B received ' + names(e.receivedB) + ', not what it asked for and was allowed'],
    [e.enterA && e.enterB && e.enterA.pointer !== e.enterB.pointer, 'A and B received the same pointer'],
    [e.receivedB && e.receivedB.outcome === 'proceed-in-part' && !e.receivedB.not_satisfied.length, 'B did not answer a refusal as entry in part: ' + (e.receivedB && e.receivedB.outcome)],
    [e.fine && e.fine.outcome === 'proceed', 'a visitor who refuses nothing was not let in fully'],
    [same(names(e.shy), ['avatar', 'preferences']) && e.shy.not_satisfied[0].reason === 'not sent', 'a name kept back reached B: ' + names(e.shy)],
    [e.closed && e.closed.outcome === 'deny' && !e.closed.user, 'B let in a visitor who kept back a needed claim'],
  ], `A received ${names(e.receivedA)}; B received ${names(e.receivedB)} and answered ${e.receivedB && e.receivedB.outcome}; age and home_address never left; name kept back: ${e.shy && e.shy.outcome}; avatar kept back: ${e.closed && e.closed.outcome}`),
  C3: (e) => {
    const [ordered] = actsOf(e.log, 'POST').filter((d) => d.decision === 'allowed');
    const [priced] = actsOf(e.log, 'PUT');
    const board = (e.things || []).find((n) => n.label === 'Order board');
    const sign = (e.things || []).find((n) => n.label === 'Price sign');
    return verdict(e, [
      [e.errors.length === 0, 'a step failed'],
      [e.run && e.run.acts_for === e.subject && e.run.agent === e.agentId, 'the agent\'s token does not name both: ' + JSON.stringify(e.run)],
      [e.run && e.run.came_from !== e.run.world && e.run.outcome === 'proceed-in-part', 'the agent did not cross'],
      [e.run && !e.run.sees.includes('Advert board') && e.run.sees.includes('Story stage'), 'the agent does not see what its visitor agreed to: ' + (e.run && e.run.sees)],
      [e.order && e.order.status === 200 && board.children.length === 1, 'the allowed order was not placed'],
      [e.price && e.price.status === 403 && sign.properties.price === 12, 'the price change was not refused: ' + JSON.stringify(e.price)],
      [ordered && same([ordered.subject, ordered.actors], [e.subject, [e.agentId]]), 'B did not log the order with both names'],
      [priced && priced.decision === 'refused' && same(priced.actors, [e.agentId]), 'B did not log the refusal'],
    ], `${e.agentId} acts for ${e.subject}; order ${e.order && e.order.status}, price ${e.price && e.price.status} (still ${sign && sign.properties.price}); B logged both with both names`);
  },
  C4: (e) => verdict(e, [
    [e.errors.length === 0, 'a step failed'],
    [e.noteAsPass && e.noteAsPass.status === 401 && e.noteAtDoor === 401, 'the note works as a pass'],
    [/signature does not verify/.test(e.forged), 'a forged note: ' + e.forged],
    [/not one this world trusts/.test(e.borrowed), 'a note signed by another visitor in this one\'s name: ' + e.borrowed],
    [e.greedy && e.greedy.status === 400, 'the door gave an agent more than it offers: ' + JSON.stringify(e.greedy)],
  ], `note as a pass ${e.noteAsPass && e.noteAsPass.status}; forged: ${e.forged}; in another's name: ${e.borrowed}`),
  C5: (e) => {
    const took = e.streamAfter && e.streamAfter.closed && e.streamAfter.closed.at - e.withdrawn.at;
    const last = actsOf(e.logAfter, 'POST').pop();
    return verdict(e, [
      [e.errors.length === 0, 'a step failed'],
      [e.streamBefore && e.streamBefore.open, 'the stream was not open before'],
      [e.orderAfter && e.orderAfter.status === 403 && e.ordersAfter === 2, 'the next action was not refused: ' + JSON.stringify(e.orderAfter)],
      [last && last.decision === 'refused', 'B did not log the refusal'],
      [e.streamAfter && !e.streamAfter.open && e.streamAfter.closed.code === 1008 && took <= 5000, 'the stream did not close in 5 s'],
      [/subject token/.test(e.noteAfter), 'the old note still gets a token: ' + e.noteAfter],
      [e.usersWith === e.usersBefore + 1 && e.usersAfter === e.usersBefore, `the agent is still in B (${e.usersBefore}, ${e.usersWith}, ${e.usersAfter})`],
    ], `next order ${e.orderAfter && e.orderAfter.status}; stream closed ${e.streamAfter && e.streamAfter.closed && e.streamAfter.closed.code} after ${took} ms; the old note: ${e.noteAfter}`);
  },
  C6: (e) => verdict(e, [
    [e.errors.length === 0, 'a step failed'],
    [e.otherLog && e.otherLog.every((d) => d.subject !== e.subject), 'another visitor reads this one\'s log'],
    [e.orderAfterOther && e.orderAfterOther.status === 200, 'another visitor ended this one\'s agent'],
  ], `another visitor sees ${e.otherLog && e.otherLog.length} of this one's entries, and its withdrawal leaves this agent working (${e.orderAfterOther && e.orderAfterOther.status})`),
};

const FAULTS = {
  C1: [
    { name: 'B does not check a pass\'s signature', faults: { auth: [["        if (!signed) return { ok : false, reason : 'the token\\'s signature does not verify' };\n", '']] }, because: /not refused for its signature/ },
  ],
  C2: [
    { name: 'the visitor\'s code sends everything it holds', faults: { agent: [['  for (const name of plan.send) values[name] = wallet.claims[name];\n  const credentials', '  Object.assign(values, wallet.claims);\n  const credentials']] }, because: /A received more than the name/ },
    { name: 'the visitor\'s code ignores what was kept back', faults: { agent: [['    if (withhold.includes(claim.name)) withheld.push(claim.name);\n    else if', '    if']] }, because: /a name kept back reached B/ },
  ],
  C3: [
    { name: 'a permission for one thing opens the whole world', faults: { policy: [["    return granted === 'world' && isNode(needed);", "    return (granted === 'world' || isNode(granted)) && isNode(needed);"]] }, because: /price change was not refused/ },
    { name: 'B logs the person but not the agent', faults: { auth: [['actors : verified.actors.map((a) => a.sub),', 'actors : [],']] }, because: /did not log the order with both names/ },
  ],
  C4: [
    { name: 'B does not check who signed a note', faults: { auth: [["        if (!signed) return { ok : false, reason : 'the subject token\\'s signature does not verify with its issuer\\'s key' };\n", '']] }, because: /a forged note: accepted/ },
    { name: 'B does not check whose ticket a note carries', faults: { door: [['visitor && visitor.mark === book.markOf(claims.sub) ?', 'visitor ?']] }, because: /in this one's name: accepted/ },
  ],
  C5: [
    { name: 'B trusts the token and does not look at its own records', faults: { auth: [['        return verified.scopes.includes(need.scope) && grants.holdsFor(actor.sub, principal, need.scope, need.resource);', '        return verified.scopes.includes(need.scope);']] }, because: /next action was not refused/ },
    { name: 'B leaves the stream open', faults: { server: [['stopWatch = auth.watchStream(granted.verified, (why) => { unsubscribe(); closeStream(1008, why); });', 'stopWatch = () => {};']] }, because: /stream did not close/ },
    { name: 'B keeps accepting the old note', faults: { door: [["me.ticket = crypto.randomBytes(18).toString('base64url');", 'me.ticket = me.subject;']] }, because: /old note still gets a token: accepted/ },
  ],
  C6: [
    { name: 'the door shows every visitor the whole log', faults: { door: [['(d) => d.subject === me.subject', '() => true']] }, because: /reads this one's log/ },
    { name: 'a withdrawal ends every visitor\'s agents', faults: { door: [['send(res, 200, { withdrawn: withdraw(me), at: Date.now() })', 'send(res, 200, { withdrawn: [...visitors.values()].map(withdraw).length, at: Date.now() })']] }, because: /ended this one's agent/ },
  ],
};

const TITLES = {
  C1: 'two worlds, each with its own process, origin, authorization server and signing key',
  C2: 'a person crosses from A to B; each world gets only what it asked for and was allowed',
  C3: 'an agent crosses and names the person it acts for; the allowed action works, the other is refused, and B logs both',
  C4: 'a note opens nothing by itself; a forged or borrowed note gets no token',
  C5: 'the person withdraws; the agent\'s next action is refused, its stream closes within 5 s, and it leaves',
  C6: 'one visitor can neither read nor end another visitor\'s agent',
  C7: 'nothing worlds A and B receive, keep or print joins one visitor\'s two visits, except the name the visitor gave both',
  C8: 'a stranger cannot fill the demo: requests, passes, streams and orders are capped, and what has ended is let go',
  C9: 'another person can start world B on its own, with one secret shared with the agent',
};

const CROWDS = [
  { name: 'B takes any number of orders', impl: { door: [['+ size > limits.orders) for', '+ size > Infinity) for']] }, because: /orders beyond the cap/ },
  { name: 'B never lets go', impl: { door: [['setInterval(sweep, limits.sweep_s * 1000)', 'setInterval(() => {}, limits.sweep_s * 1000)']] }, because: /an old order was not let go.*still kept after everything ended/ },
  { name: 'B keeps ended permission records', impl: { auth: [['        grants.forget(before);\n', '']] }, because: /still kept after everything ended[^;]*"permissions":(?!3,)/ },
  { name: 'B offers the Lab\'s other routes', impl: { door: [['if (OFFERED.test(route) || SIGN_IN.test(req.url))', 'if (true)']] }, because: /offers a route the demo does not use/ },
  { name: 'B gives one address any number of passes', impl: { limits: [['held.filter((one) => one.caller === caller).length < each', 'true']] }, because: /passes for one address/ },
  { name: 'B counts the passes before it waits for the proof', impl: { door: [['    const proved = await handshake.verify(body);\n', '    const early = gate.room([...visitors.values()], limits.passes, caller);\n    await new Promise((resolve) => setTimeout(resolve, 300));\n    const proved = await handshake.verify(body);\n'], ['if (!gate.room([...visitors.values()], limits.passes, caller))', 'if (!early)']] }, because: /passes for one address/ },
  { name: 'B believes the address a caller claims', impl: { limits: [[".split(',').pop()", ".split(',').shift()"]] }, because: /a flood from one address/ },
  { name: 'B opens any number of streams', impl: { limits: [['held >= settings.streams.each', 'false']] }, because: /streams for one address/ },
];

const JOINS = [
  { name: 'the visitor\'s side gives both worlds one avatar address', impl: { oneAddress: true }, because: /one visitor: .*[A-Za-z0-9_-]{50}/ },
  { name: 'the visitor\'s code uses one key in every world', impl: { agent: [['  return makeKey(method, { lasting });', '  return (visitKey.key = visitKey.key || makeKey(method, { lasting }));']] }, because: /one visitor: .*z82/ },
];

async function main() {
  line('The crossing demo: a person, then an agent, between two worlds');
  await everyC();
  await require('./check-terms').termsChecks({ open, run, json, report, sleep });
  if (args.includes('--browser')) await require('./check-browser').browserCheck({ open, openApart, run, folder: option('--browser') || null });
  finish('crossing-demo.json', 'the crossing demo');
  process.exit(process.exitCode || 0);
}

async function everyC() {
  let real = null;
  for (const [id, judge] of Object.entries(judges)) {
    await run(id, TITLES[id], async (impl) => judge(await (impl.faults ? walk(impl.faults) : (real = real || walk({})))), {}, FAULTS[id].map(({ name, faults, because }) => ({ name, because, impl: { faults } })));
  }
  await run('C7', TITLES.C7, joinable, {}, JOINS);
  await run('C8', TITLES.C8, crowd, {}, CROWDS);
  await run('C9', TITLES.C9, apart, {}, [{ name: 'the two people hold different secrets', impl: { given: 'another-secret-than-agreed-0123456789' }, because: /the agent did not get in: this world does not know that agent/ }]);
  await require('./check-returning').returningChecks({ open, run, json, report, joinable, bothSaw, MAY });
}

main().catch((error) => { console.error(error); process.exit(1); });
