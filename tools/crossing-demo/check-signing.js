'use strict';

/*
 * The crossing when a signature method has to go.
 *
 *   node tools/crossing-demo/check-signing.js [--port 17940] [--browser [folder for pictures]]
 *
 *   S1  the new method (ES384) agrees with the W3C's published example and with node:crypto; a swapped key is refused
 *   S2  the rule for choosing a method, and a world whose list is wrong does not start
 *   S3  world B accepts only the new method: a visitor who has it does everything, and so does the agent
 *   S4  world B accepts both: a new visitor uses the new one, and an old program and an old key still get in
 *   S5  world B accepts only the new method: an old key is turned away on every path, with a plain reason
 *   S6  the downgrade trick: nobody between visitor and world, and no forged note, can bring back the old method
 *   S7  (--browser) the page shows it: a new visitor and an old key, at a world that takes both and at one that does not
 *
 * S3 to S7 start the real demo (start.js: five processes). Each check also runs with planted faults.
 */

const nodeCrypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { pathToFileURL } = require('url');
const { ROOT, run, finish, line, editedSource, webModule, staleEdit } = require('../arch-i1/lib');
const { start } = require('./start');
const { signingMethods } = require('../../runtime/world-server/src/signing-methods');

const args = process.argv.slice(2);
const PORT = Number(args.includes('--port') ? args[args.indexOf('--port') + 1] : 17940);
const SRC = 'runtime/world-server/src/';
const FILES = { auth: SRC + 'world-auth.js', handshake: SRC + 'runtime-handshake.js', door: 'tools/crossing-demo/world.js' };
const SIGNING = path.join(ROOT, 'web', 'signing');
const MAY = ['read', 'observe', 'enter', 'order'];
const NEW = ['ES384'];
const OLD = ['Ed25519'];
const BOTH = ['ES384', 'Ed25519'];
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const signingLib = () => import(pathToFileURL(path.join(SIGNING, 'index.mjs')).href);

/** web/signing/methods.mjs, or a copy with a planted fault. */
async function methodsWith(edits) {
  if (!edits) return import(pathToFileURL(path.join(SIGNING, 'methods.mjs')).href);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'crossing-methods-'));
  const file = path.join(dir, 'methods.mjs');
  fs.writeFileSync(file, editedSource('web/signing/methods.mjs', edits).replaceAll('from "./', `from "${pathToFileURL(SIGNING).href}/`));
  try { return await import(pathToFileURL(file).href); } finally { fs.rmSync(dir, { recursive: true, force: true }); }
}

/** From the W3C Recommendation "Data Integrity ECDSA Cryptosuites v1.0", appendix A.3 (P-384). */
const W3C = {
  did: 'did:key:z82LkuBieyGShVBhvtE2zoiD6Kma4tJGFtkAhxR5pfkp5QPw4LutoYWhvQCnGjdVn14kujQ',
  secret: 'z2fanyY7zgwNpZGxX5fXXibvScNaUWNprHU9dKx7qpVj7mws9J8LLt4mDB5TyH2GLHWkUc',
  message: 'e32805a26492eac777aa7a138f6d8da3c74e0c7be7b296dcaccf97420c3b92eaad7be6449ca565e165031567f5c7cbc18bf6e01df72c5b62f91b685231915ac4b8c58ea95f002c6b8f6bfafa1b251df476b56b8e01518e317dab099d3ecbff96',
  signature: '177ac088806c2506d49f0bfec16056a6a80ace62cd029888ad561aba22a59d192d77d9b1fc28df80dea5ee6c8bceb16f1b8bff6bd6ff2d8f8778bdde48bafa7b6cc1f914c0168b5c04499882f632deea9cb7d977e888bb0e1ee9fb20ff03b025',
};

async function cryptography({ edits }) {
  const m = await methodsWith(edits);
  const lib = await signingLib();
  const wrong = [];
  const expect = (ok, text) => { if (!ok) wrong.push(text); };
  const ecdh = nodeCrypto.createECDH('secp384r1');
  ecdh.setPrivateKey(Buffer.from(lib.base58btcDecode(W3C.secret.slice(1)).slice(2)));
  const published = new Uint8Array(ecdh.getPublicKey());
  const [message, signature] = [W3C.message, W3C.signature].map((hex) => lib.hexToBytes(hex));
  expect(await m.didOf('ES384', published) === W3C.did, 'the W3C example\'s did:key is not what we make of its key');
  expect(await m.verifyWith('ES384', published, message, signature), 'the W3C example\'s signature does not verify');
  const bent = signature.slice();
  bent[7] ^= 1;
  expect(!await m.verifyWith('ES384', published, message, bent), 'a changed signature verifies');
  const offCurve = published.slice();
  offCurve[60] ^= 1;
  expect(await m.didOf('ES384', offCurve).then(() => false, () => true), 'a point off the curve is taken as a key');

  const form = { type: 'osl-example', subject: 'a', n: 1 };
  const [ada, eve] = [await m.makeKey('ES384'), await m.makeKey('ES384')];
  const signed = await m.signForm(form, ada);
  const canon = Buffer.from(lib.canonicalizeToString(form));
  const spki = nodeCrypto.createPublicKey({ key: Buffer.from(signed.signature.publicKeySpkiB64, 'base64'), format: 'der', type: 'spki' });
  expect(nodeCrypto.verify('sha384', canon, { key: spki, dsaEncoding: 'ieee-p1363' }, Buffer.from(signed.signature.value, 'base64url')), 'node:crypto does not accept our ES384 signature');
  expect((await m.verifyForm(signed, ada.did, NEW)).ok, 'our own form does not verify');
  expect(!(await m.verifyForm({ ...signed, n: 2 }, ada.did, NEW)).ok, 'a changed form verifies');
  expect(!(await m.verifyForm(await m.signForm(form, eve), ada.did, NEW)).ok, 'a form signed with another key passes as Ada\'s');
  const relabelled = { ...signed, signature: { ...signed.signature, algorithm: 'Ed25519' } };
  expect(!(await m.verifyForm(relabelled, ada.did, BOTH).catch(() => ({ ok: false }))).ok, 'an ES384 form labelled Ed25519 verifies');
  expect(!(await m.verifyForm(signed, ada.did, OLD)).ok, 'a method outside the list verifies');
  const mixed = await m.signForm(form, await m.makeKey('Ed25519'));
  const sam = await m.makeKey('Ed25519');
  expect((await m.verifyForm(await m.signForm(form, sam), sam.did, BOTH)).ok, 'an Ed25519 form does not verify');
  expect(!(await m.verifyForm(await m.signForm(form, sam), `${sam.did}#${sam.did.slice(8)}`, BOTH)).ok, 'one key has two names');
  for (const did of [ada.did, 'did:key:zNotAKey', 'did:key:']) expect(await m.verifyForm(mixed, did, BOTH).then(({ ok }) => !ok, () => false), `an Ed25519 form in the name of ${did.slice(0, 16)} is a fault, not a refusal`);
  const old = await m.makeKey('Ed25519', { seed: new Uint8Array(32).fill(7) });
  expect(same(await m.signForm(form, old), await lib.attachSignatureProfileA(form, old.privateKey, { created: null })), 'an Ed25519 form is not the same bytes as before');
  return { ok: !wrong.length, detail: wrong.join('; ') || 'W3C P-384 example: did:key and signature agree; node:crypto accepts ours; swapped key, changed text, wrong label and off-curve point refused; Ed25519 forms unchanged to the byte' };
}

async function rule({ edits }) {
  const m = await methodsWith(edits);
  const wrong = [];
  const expect = (ok, text) => { if (!ok) wrong.push(text); };
  expect(m.chooseMethod(BOTH, BOTH) === 'ES384' && m.chooseMethod(BOTH, OLD) === 'Ed25519' && m.chooseMethod(NEW, OLD) === null, 'the wrong method is chosen');
  const table = [
    ['ES384 to both', BOTH, 'ES384', BOTH, false], ['an old key to both', BOTH, 'Ed25519', OLD, false],
    ['an old program to both', BOTH, 'Ed25519', undefined, false], ['an old key to new only', NEW, 'Ed25519', undefined, true],
    ['the weaker of two', BOTH, 'Ed25519', BOTH, true], ['the world\'s order, not the visitor\'s', BOTH, 'Ed25519', ['Ed25519', 'ES384'], true],
    ['a list that is no list', BOTH, 'Ed25519', null, true], ['a list with nothing in common', BOTH, 'Ed25519', ['none'], true], ['an unknown name', BOTH, 'none', undefined, true],
  ];
  for (const [name, own, used, given, refused] of table) expect(Boolean(m.refuseMethod(own, used, given)) === refused, `${name}: ${refused ? 'not refused' : 'refused'}`);
  expect(same(Object.keys(m.METHODS), signingMethods({ signing_methods: BOTH }).list) && same(signingMethods({}), { list: OLD, stated: false }), 'the world and the visitor do not know the same methods');
  for (const bad of [[], ['ES256'], ['none'], ['ES384', 'ES384'], 'ES384', null]) expect((() => { try { signingMethods({ signing_methods: bad }); return false; } catch (e) { return true; } })(), 'a world starts with the list ' + JSON.stringify(bad));
  return { ok: !wrong.length, detail: wrong.join('; ') || `${table.length} cases of the rule, and 6 wrong settings that stop a world` };
}

/** The demo with world B's list set (and world A's, with `both`), and planted faults in the worlds. */
async function open(list, faults = {}, both = false) {
  const inWorld = Object.fromEntries(Object.entries(faults).filter(([name]) => FILES[name]));
  for (const [name, edits] of Object.entries(inWorld)) editedSource(FILES[name], edits);
  process.env.CROSSING_FAULTS = JSON.stringify(inWorld);
  try { return await start(PORT, { worldScript: path.join(__dirname, 'check-world.js'), change: (config) => { config.b.signing_methods = list; if (both) config.a.signing_methods = list; return config; } }); } catch (error) { throw staleEdit('the demo did not start', error.message, 0); } finally { delete process.env.CROSSING_FAULTS; }
}

const headerOf = (token) => JSON.parse(Buffer.from(token.split('.')[0], 'base64url').toString('utf8')).alg;
const post = async (url, token, body) => { const r = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: 'Bearer ' + token } : {}) }, body: JSON.stringify(body) }); return { status: r.status, json: await r.json().catch(() => null) }; };

/** The claims every visitor here brings; the avatar's address is not fetched by a world. */
const CLAIMS = { display_name: 'Ada', avatar: { uri: 'https://avatars.example/ada.glb' }, preferences: { captions: true } };

/** A visitor's program that knows nothing of the lists: it signs with Ed25519 and sends no list. Its answers at the door, at the join and for an agent. */
async function oldProgram(demo) {
  const { ADA, Visit } = await import('./visitor.mjs');
  const hs = await import('../../web/wow-handshake.mjs');
  const terms = await import('../../web/wow-terms.mjs');
  const key = await hs.visitKey();
  const signed = (values) => hs.presentation({ values, key, audience: demo.b, pilot: 'human' });
  const pass = await post(demo.b + 'door/pass', null, { visit: 'one-time', ...await signed({}) });
  if (pass.status !== 201) return { pass };
  const record = await terms.draft(await Visit.terms(demo.b), ADA, { visitor: key.did });
  const join = await post(demo.b + 'wow/user', pass.json.token, { ...await signed(CLAIMS), agreement: { record, visitor_signature: await terms.signRecord(record, key) } });
  const permission = await post(demo.b + 'door/agent', pass.json.token, { agent: demo.agentIds[demo.b], may: MAY });
  return { pass, join, permission };
}

/** The whole path in world B with these methods: enter, send the agent, order, overstep, withdraw. */
async function wholeWalk(demo, methods) {
  const { ADA, Visit, Agent } = await import('./visitor.mjs');
  const a = await Visit.begin(demo.a, demo.page, { methods });
  await a.enter(ADA);
  const b = await Visit.begin((await a.portals())[0].destination, demo.page, { methods });
  const entry = await b.enter(ADA);
  const agent = new Agent(demo.agent);
  const note = await b.allowAgent(demo.agentIds[demo.b], MAY);
  await agent.send(note, 'user 1');
  const [order, price] = [await agent.try('order'), await agent.try('price')];
  await b.withdrawAgent();
  const after = await agent.try('order');
  return { method: entry.method, outcome: entry.answer.outcome, pass: headerOf(b.token), note: headerOf(note), agent: [order.status, price.status, after.status], b, noteText: note };
}
const WHOLE = { outcome: 'proceed-in-part', agent: [200, 403, 403] };
const wholePath = (p, method, jwt) => p.method === method && p.note === jwt && p.outcome === WHOLE.outcome && same(p.agent, WHOLE.agent);
const told = (p) => `join ${p.method}, note ${p.note}, ${p.outcome}, agent ${p.agent.join(' ')}`;

async function newOnly({ faults }) {
  const demo = await open(NEW, faults);
  try {
    const p = await wholeWalk(demo, BOTH);
    const wrong = [];
    if (!wholePath(p, 'ES384', 'ES384')) wrong.push('a new visitor did not get through: ' + told(p));
    if (p.pass !== 'ES384') wrong.push('B signs its own passes with ' + p.pass);
    return { ok: !wrong.length, detail: wrong.join('; ') || `B's passes ${p.pass}; ${told(p)}` };
  } finally { await demo.close(); }
}

async function both({ faults }) {
  const demo = await open(BOTH, faults);
  try {
    const [fresh, old] = [await wholeWalk(demo, BOTH), await wholeWalk(demo, OLD)];
    const program = await oldProgram(demo);
    const wrong = [];
    if (!wholePath(fresh, 'ES384', 'ES384')) wrong.push('a new visitor: ' + told(fresh));
    if (!wholePath(old, 'Ed25519', 'EdDSA')) wrong.push('an old key: ' + told(old));
    if (program.pass.status !== 201 || program.join.status !== 201 || program.permission.status !== 201) wrong.push(`an old program: pass ${program.pass.status}, join ${program.join && program.join.status}, permission ${program.permission && program.permission.status}`);
    return { ok: !wrong.length, detail: wrong.join('; ') || `new visitor: ${told(fresh)}. Old key: ${told(old)}. Old program: pass, join and permission 201` };
  } finally { await demo.close(); }
}

const TURNED = /this world accepts ES384 signatures, not Ed25519/;

async function oldKey({ faults }) {
  const { ADA, Visit } = await import('./visitor.mjs');
  const hs = await import('../../web/wow-handshake.mjs');
  const { memoryKeys } = await import('../../web/visit-keys.mjs');
  const demo = await open(NEW, faults, true);
  try {
    const wrong = [];
    const said = await Visit.begin(demo.b, demo.page, { methods: OLD }).then((visit) => visit.enter(ADA)).then(() => 'let in', (error) => error.message);
    if (!/the world accepts ES384 signatures, and this visitor signs with Ed25519/.test(said)) wrong.push('a new program with an old key: ' + said);
    const keys = memoryKeys();
    const before = await hs.visitKey('Ed25519', { lasting: true });
    await keys.keep(demo.b, before);
    const lasting = await Visit.begin(demo.b, demo.page, { visit: 'lasting', keys }).then((visit) => visit.key, (error) => ({ method: error.message }));
    if (lasting.method !== 'ES384' || lasting.did === before.did || (await keys.get(demo.b, 'ES384')).did !== lasting.did) wrong.push(`a lasting key from before: ${lasting.method}, not a new key with the new method`);
    const { pass } = await oldProgram(demo);
    if (pass.status !== 403 || !TURNED.test(pass.json.error)) wrong.push(`an old program got a pass: ${pass.status} ${pass.json && pass.json.error}`);
    // With the pass of a new visitor, so that only the signature can stop these two.
    const visit = await Visit.begin(demo.a, demo.page);
    const join = await post(visit.at('wow/user'), visit.token, await hs.presentation({ values: { display_name: 'Ada' }, key: await hs.visitKey(), audience: visit.base, pilot: 'human' }));
    if (join.status !== 403 || !TURNED.test(join.json.reason)) wrong.push(`an old key joined: ${join.status} ${join.json && join.json.reason}`);
    const { manifest, proof } = await hs.presentationUmV07({ values: CLAIMS, audience: visit.base, pilot: 'human' });
    const um = await post(visit.at('wow/user'), visit.token, { manifest, proof });
    if (um.status !== 403 || !TURNED.test(um.json.reason)) wrong.push(`a Universal Manifest signed with ${manifest.signature.algorithm}: ${um.status} ${um.json.reason || um.json.outcome || um.json.detail}`);
    return { ok: !wrong.length, detail: wrong.join('; ') || `told before anything is sent: "${said}"; a lasting key from before gives way to a new one; old program: no pass; old key with a good pass: 403; Universal Manifest with Ed25519: 403` };
  } finally { await demo.close(); }
}

/** Somebody between visitor and world rewrites the World resource as the visitor reads it. */
const between = (change) => async (url, init) => {
  const r = await fetch(url, init);
  if (!String(url).endsWith('wow/world')) return r;
  return new Response(JSON.stringify(change(await r.json())), { status: r.status, headers: { 'Content-Type': 'application/json' } });
};

async function downgrade({ faults = {} }) {
  const { ADA, Visit, Agent, askAtDoor } = await import('./visitor.mjs');
  const { memoryKeys } = await webModule('visit-keys.mjs', faults.keys);
  const hs = await import('../../web/wow-handshake.mjs');
  const { enterWorld, keyForVisit } = await webModule('wow-handshake.mjs', faults.visitor);
  const lib = await signingLib();
  const demo = await open(BOTH, faults);
  try {
    const wrong = [];
    const done = [];
    const refused = (what, said, pattern) => (pattern.test(said) ? done.push(what) : wrong.push(`${what}: ${said}`));
    const wallet = { pilot: 'human', claims: CLAIMS };
    const tricks = { 'the list shortened on the way': (w) => ({ ...w, osl_signing_methods: OLD }), 'the list taken out on the way': ({ osl_signing_methods: gone, ...w }) => w };
    for (const [name, change] of Object.entries(tricks)) {
      const visit = await Visit.begin(demo.b, demo.page);
      const entry = await enterWorld(demo.b, { wallet, token: visit.token, fetch: between(change) });
      if (entry.method !== 'Ed25519') wrong.push(`${name}: the trick did not work on the visitor, so this proves nothing`);
      refused(`${name}, at the join`, `${entry.status} ${entry.answer && entry.answer.reason}`, /^403 .*both sides have ES384/);
      refused(`${name}, at the door`, await Visit.begin(demo.b, demo.page, { ask: async (url) => change(await askAtDoor(url)) }).then(() => 'let in', (error) => error.message), /both sides have ES384/);
      const careful = await enterWorld(demo.b, { wallet, token: visit.token, fetch: between(change), methods: NEW });
      refused(`${name}, to a visitor who only uses ES384`, careful.refused ? 'sent nothing: ' + careful.refused : `sent a join signed with ${careful.method}`, /^sent nothing/);
    }
    // A first lasting visit whose answer was changed: the weaker key must not be kept, and one kept from before must not be used.
    const keys = memoryKeys();
    const first = await enterWorld(demo.b, { wallet, token: (await Visit.begin(demo.b, demo.page)).token, fetch: between(tricks['the list shortened on the way']), visit: 'lasting', keys });
    if (first.method !== 'Ed25519' || first.status !== 403) wrong.push('the first lasting visit was not tricked, so this proves nothing');
    refused('the weaker key after a first visit that was changed', (await keys.all(demo.b)).length ? 'the visitor keeps the weaker key' : 'not kept', /^not kept$/);
    await keys.keep(demo.b, await hs.visitKey('Ed25519', { lasting: true }));
    const later = await Visit.begin(demo.b, demo.page, { visit: 'lasting', keys, keyWith: keyForVisit });
    refused('a weaker key kept from before', later.key.method === 'Ed25519' ? 'the visitor still uses it' : 'a new key', /^a new key$/);
    // Somebody on the way changes the list and answers in the world's place: the visitor's ID must still be there next time.
    const change = between(tricks['the list shortened on the way']);
    const forger = async (url, init) => (init && init.method === 'POST' ? new Response(JSON.stringify({ user: '/wow/user/1' }), { status: 201 }) : change(url, init));
    const forged = await enterWorld(demo.b, { wallet, token: later.token, fetch: forger, visit: 'lasting', keys });
    if (forged.method !== 'Ed25519' || forged.status !== 201) wrong.push('the forged answer did not reach the visitor, so this proves nothing');
    const next = await Visit.begin(demo.b, demo.page, { visit: 'lasting', keys, keyWith: keyForVisit });
    refused('a forged answer to a lasting visit', next.key.did === later.key.did && next.knownSince ? 'the same ID' : 'the ID is lost', /^the same ID$/);
    // Two tabs make a first lasting visit at once: the first key stays.
    const tabs = memoryKeys();
    const both = await Promise.all([1, 2].map(() => hs.visitKey('ES384', { lasting: true })));
    for (const key of both) await tabs.keep(demo.b, key);
    refused('two first visits at once', (await tabs.get(demo.b, 'ES384')).did === both[0].did ? 'the first ID stays' : 'the second took its place', /^the first ID stays$/);
    const lazy = await Visit.begin(demo.b, demo.page);
    const weaker = await post(lazy.at('wow/user'), lazy.token, await hs.presentation({ values: CLAIMS, key: await hs.visitKey('Ed25519'), audience: lazy.base, pilot: 'human', methods: BOTH }));
    refused('the weaker method though both have the better', `${weaker.status} ${weaker.json.reason}`, /^403 .*both sides have ES384/);

    const ada = await Visit.begin(demo.b, demo.page);
    await ada.enter(ADA);
    const [, body] = (await ada.allowAgent(demo.agentIds[demo.b], MAY)).split('.');
    const eve = await lib.makeKey('Ed25519');
    const agent = new Agent(demo.agent);
    for (const alg of ['EdDSA', 'none']) {
      const head = lib.bytesToBase64Url(new TextEncoder().encode(JSON.stringify({ alg, typ: 'JWT' })));
      const note = `${head}.${body}.${alg === 'none' ? '' : lib.bytesToBase64Url(await lib.signWith(eve, new TextEncoder().encode(`${head}.${body}`)))}`;
      refused(`a note for her ES384 key that says "${alg}"`, await agent.send(note, 'nobody').then(() => 'accepted', (error) => error.message), /not signed with ES384, the method of its issuer's key/);
    }
    return { ok: !wrong.length, detail: wrong.join('; ') || `refused: ${done.join('; ')}` };
  } finally { await demo.close(); }
}

/** Steps 1 and 2 of the page, for each kind of visitor and each kind of world B. */
async function onPage(browser, version, folder, { search = '?key=old' }) {
  const cases = [
    ['new visitor, both', BOTH, '', /Signed with\s+ES384 \(World B accepts ES384, Ed25519\)/i],
    ['new visitor, only ES384', NEW, '', /Signed with\s+ES384 \(World B accepts ES384\)/i],
    ['old key, both', BOTH, search, /Signed with\s+Ed25519 \(World B accepts ES384, Ed25519\)/i],
    ['old key, only ES384', NEW, search, /^Ada cannot enter World B: the world accepts ES384 signatures, and this visitor signs with Ed25519\.$/],
  ];
  const wrong = [];
  for (const [name, list, query, words] of cases) {
    const demo = await open(list);
    const page = await browser.newPage();
    try {
      await page.setViewport({ width: 1280, height: 900 });
      await page.goto(demo.page + query, { waitUntil: 'networkidle0' });
      for (const step of [1, 2]) {
        await page.waitForSelector('.now .go:enabled');
        await page.click('.now .go');
        await page.waitForFunction((n) => document.querySelectorAll('#steps .past').length === n || !document.getElementById('problem').hidden, {}, step);
      }
      await page.$$eval('#steps [data-step="2"] details', (all) => all.forEach((d) => d.setAttribute('open', '')));
      const said = await page.evaluate(() => { const p = document.getElementById('problem'); return p.hidden ? document.querySelector('#steps [data-step="2"]').innerText : p.textContent; });
      if (!words.test(said)) wrong.push(`${name}: ${said.replace(/\s+/g, ' ')}`);
      if (folder && search) { fs.mkdirSync(folder, { recursive: true }); await page.screenshot({ path: path.join(folder, name.replace(/[^A-Za-z0-9]+/g, '-') + '.png'), fullPage: true }); }
    } finally { await page.close(); await demo.close(); }
  }
  return { ok: !wrong.length, detail: wrong.join('; ') || `${version}; ${cases.map(([name]) => name).join('; ')}: each as told` };
}

async function main() {
  line('The crossing when a signature method has to go');
  await run('S1', 'the new method agrees with the W3C\'s example and with node:crypto; a swapped key, text or label is refused', cryptography, {}, [
    { name: 'the key in the signature is not compared with the signer', impl: { edits: [['    if (ES384.did(publicKey) !== did) return { ok: false, reason: "the key in the signature is not the signer\'s" };\n', '']] }, because: /signed with another key passes as Ada's/ },
    { name: 'a name that cannot be read is a fault, as before', impl: { edits: [['return { ok: false, reason: `unreadable signature: ${String(error.message).slice(0, 300)}` };', 'throw error;']] }, because: /is a fault, not a refusal/ },
    { name: 'a key goes by two names, as before', impl: { edits: [['if (publicKeyToDidKey(resolveDidKey(did).rawPublicKey) !== did) return', 'if (false) return']] }, because: /one key has two names/ },
    { name: 'P-384 with the wrong hash', impl: { edits: [['hash: "SHA-384"', 'hash: "SHA-256"']] }, because: /W3C example's signature does not verify/ },
    { name: 'the did:key names another curve', impl: { edits: [['[0x81, 0x24]', '[0x80, 0x24]']] }, because: /did:key is not what we make/ },
    { name: 'a key is taken without asking the platform', impl: { edits: [['  await methodNamed(method).check(publicKey);\n', '']] }, because: /point off the curve/ },
  ]);
  await run('S2', 'the first method of the world\'s list that both have is the only one that passes; a wrong list stops the world', rule, {}, [
    { name: 'the choice is not repeated', impl: { edits: [['return best === used ? null : ', 'return best ? null : ']] }, because: /the weaker of two: not refused/ },
    { name: 'the visitor\'s order decides', impl: { edits: [['world.find((m) => visitor.includes(m)) || null', 'visitor.find((m) => world.includes(m)) || world.at(-1)']] }, because: /the wrong method is chosen/ },
  ]);
  await run('S3', 'world B accepts only ES384: a visitor who has it crosses, sends the agent and withdraws', newOnly, {}, [
    { name: 'B keeps signing its passes with the old method', impl: { faults: { auth: [['lib.makeKey(methods[0], ', "lib.makeKey('Ed25519', "]] } }, because: /B signs its own passes with EdDSA/ },
  ]);
  await run('S4', 'world B accepts both: a new visitor uses ES384; an old key and an old program still do everything', both, {}, [
    { name: 'B refuses whoever sends no list', impl: { faults: { handshake: [['methods.stated ? proof.signing_methods : undefined', 'proof.signing_methods || null']] } }, because: /an old program: pass 403/ },
  ]);
  await run('S5', 'world B accepts only ES384: an old key is turned away on every path, and told why', oldKey, {}, [
    { name: 'the join accepts what the list leaves out', impl: { faults: { handshake: [['    const methods = signingMethods(cfg);\n', "    const methods = { ...signingMethods(cfg), list : [ 'ES384', 'Ed25519' ] };\n"]] } }, because: /a new program with an old key: let in.*an old program got a pass: 201/ },
    { name: 'a Universal Manifest goes round the list', impl: { faults: { handshake: [['const refused = methods.stated ? ', 'const refused = false ? ']] } }, because: /a Universal Manifest signed with Ed25519: / },
  ]);
  await run('S6', 'the downgrade trick fails: a list changed on the way, the weaker of two methods, and a note that names another method', downgrade, {}, [
    { name: 'the join does not look at the visitor\'s list', impl: { faults: { handshake: [['methods.stated ? proof.signing_methods : undefined', 'undefined']] } }, because: /shortened on the way, at the door: let in/ },
    { name: 'the visitor\'s program falls back to the old method', impl: { faults: { visitor: [['chooseMethod(stated || UNSTATED_METHODS, methods);', 'chooseMethod(stated || UNSTATED_METHODS, methods) || "Ed25519";']] } }, because: /only uses ES384: sent a join signed with Ed25519/ },
    { name: 'a key is kept before the world took it, as before', impl: { faults: { visitor: [['if (r.status === 201 && !begun) await keepKey', 'if (!begun) await keepKey']] } }, because: /keeps the weaker key/ },
    { name: 'a new key takes the place of the kept one, as before', impl: { faults: { keys: [['kept.set(world, { [key.method]: key, ...kept.get(world) });', 'kept.set(world, { [key.method]: key });']] } }, because: /the ID is lost/ },
    { name: 'the second of two first visits takes the place of the first', impl: { faults: { keys: [['{ [key.method]: key, ...kept.get(world) }', '{ ...kept.get(world), [key.method]: key }']] } }, because: /the second took its place/ },
    { name: 'a kept key is used whatever its method, as before', impl: { faults: { visitor: [['await keys.get(baseOf(world), method) ||', '(await keys.all(baseOf(world)))[0] ||']] } }, because: /still uses it|threw: .*both sides have ES384, but the visitor signed with Ed25519/ },
    { name: 'a note that says "none" needs no signature', impl: { faults: { auth: [["        if (header.alg !== lib.jwtName(entry.method)) return", "        if (header.alg === 'none') return { ok : true, claims : { iss : ISSUER, sub : visitor, exp : claims.exp }, scopes : [], actors : [], foreign : true };\n        if (header.alg !== lib.jwtName(entry.method)) return"]] } }, because: /says "none": accepted/ },
  ]);
  if (args.includes('--browser')) {
    const folder = args[args.indexOf('--browser') + 1];
    const { chrome } = require('./check-browser');
    const { file, version } = await chrome();
    const browser = await require('puppeteer-core').launch({ executablePath: file, headless: true, args: ['--no-sandbox'] });
    try {
      await run('S7', 'the page shows it: a new visitor and an old key, at a world that takes both and at one that takes only ES384', (impl) => onPage(browser, version, folder && !folder.startsWith('--') ? folder : null, impl), {}, [
        { name: 'the page forgets that the key is old', impl: { search: '' }, because: /old key, only ES384: .*Ada is in/ },
      ]);
    } finally { await browser.close(); }
  }
  finish('crossing-signing.json', 'the crossing with another signature method');
  process.exit(process.exitCode || 0);
}

main().catch((error) => { console.error(error); process.exit(1); });
