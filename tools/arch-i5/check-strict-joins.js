'use strict';

/*
 * A world refuses a copied, repeated or unproved join, checked over real HTTP.
 *
 *   node tools/arch-i5/check-strict-joins.js [--port 27600] [--only J1,J2]
 *
 *   J1  a join counts once: sent twice, sent twice at the same moment, and sent again after the world restarted
 *   J2  the world decides what kind of visit it is, and a visitor without a holder proof gets only what it lists
 *   J3  a proof opens the one world whose full base address it names
 *   J4  the same three faults in the Lab's own form of join, as an agent sends it
 *   J5  a value nobody expects, a second spelling of an ID and a changed statement get a plain reason
 *   J6  a world with terms and no passes lets go of the agreements of those who left, and of nobody else's
 *   J7  a visit that has ended makes room in a full world, and cannot agree again with the same pass
 *   J8  nobody joins with the end of an agreement
 *
 * Each part takes ports of its own, so the parts can run side by side. Each planted fault must fail its part, for the
 * reason named with it. No page and no browser.
 */

const path = require('path');
const { pathToFileURL } = require('url');
const { ROOT, run, finish, line, makeTempDir, httpReq, webModule } = require('../arch-i1/lib');
const { B_CLAIMS } = require('./lab');
const { serverModule } = require('../arch-i6/lab');

const args = process.argv.slice(2);
const option = (name) => (args.includes(name) ? args[args.indexOf(name) + 1] || '' : null);
const PORT = Number(option('--port') || 27600);
const ONLY = option('--only') && option('--only').split(',');
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const copy = (value) => JSON.parse(JSON.stringify(value));

const ADA = { avatar: { uri: 'https://ada.example/ada.glb', label: 'Ada' }, display_name: 'Ada', preferences: { preferred_height_m: 1.72 } };

/** A world at /w/b/ of its port, so that other worlds can be named at the same origin. */
async function open(port, { edits, handshake = {} } = {}) {
  const prefix = '/w/b';
  const base = `http://127.0.0.1:${port}${prefix}/`;
  const saved = process.env.OSL_WOW_SPATIAL_DIR;
  process.env.OSL_WOW_SPATIAL_DIR = makeTempDir('strict');
  let built;
  try {
    built = serverModule(Array.isArray(edits) ? { handshake: edits } : edits).createServer('b', { http_port: port, base_path: prefix, handshake: { base, claims: copy(B_CLAIMS), issues: [], ...handshake } });
  } finally { if (saved === undefined) delete process.env.OSL_WOW_SPATIAL_DIR; else process.env.OSL_WOW_SPATIAL_DIR = saved; }
  await new Promise((resolve, reject) => { built.server.once('error', reject); built.server.listen(port, '127.0.0.1', resolve); });
  const get = async (at) => (await httpReq('GET', port, `${prefix}/${at}`)).json;
  const counted = async () => (await get('wow/world')).users.active_user_count;
  const before = await counted();
  return {
    base,
    get,
    /** Send a join. Anything the visitor's code left undefined is not on the wire. */
    async join(body) { const { status, json } = await httpReq('POST', port, prefix + '/wow/user', body); return { status, answer: json || {} }; },
    /** How many Users the joins made. */
    present: async () => (await counted()) - before,
    leave: async (user) => (await httpReq('DELETE', port, `${prefix}/${user}`)).status,
    agreements: built.handshake.agreements,
    close: () => built.closeAll(),
  };
}

/** Collects what went wrong. */
function notes() {
  const wrong = [];
  let refused = 0;
  return {
    wrong,
    enters(what, { status, answer }) { if (status !== 201) wrong.push(`${what}: ${status} ${answer.reason || JSON.stringify(answer)}`); },
    denied(what, { status, answer }, words) {
      if (status !== 403 || answer.outcome !== 'deny' || answer.user || !words.test(answer.reason)) wrong.push(`${what}: ${status} ${JSON.stringify(answer.reason || answer.outcome)}`);
      else refused += 1;
    },
    equal(what, got, want) { if (JSON.stringify(got) !== JSON.stringify(want)) wrong.push(`${what}: ${JSON.stringify(got)}, not ${JSON.stringify(want)}`); },
    verdict: (detail) => ({ ok: !wrong.length, detail: wrong.join('; ') || `${refused} refusals, each with its own reason; ${detail}` }),
  };
}

const client = () => webModule('wow-handshake.mjs');
/** A Universal Manifest join for the world at `audience`. */
const umJoin = async (audience, more = {}) => copy(await (await client()).presentationUmV07({ values: ADA, audience, pilot: 'human', ...more }));
/** A Universal Manifest join with no holder proof. The World API wants the member, so it is there and empty. */
const umBare = async (audience) => ({ ...await umJoin(audience, { regime: 'public-carrier' }), proof: {} });
/** A join in the Lab's own form, as an agent sends it. */
const ownJoin = async (audience, more = {}) => { const hs = await client(); return copy(await hs.presentation({ values: ADA, key: await hs.visitKey(), audience, pilot: 'agent', ...more })); };

/** One form of join, sent again in each of the three ways. */
async function countsOnce(port, make, edits, again) {
  const n = notes();
  let world = await open(port, { edits });
  try {
    const first = await make(world.base);
    n.enters('a first join', await world.join(first));
    n.denied('the same join again', await world.join(first), again);
    n.equal('users after a join sent twice', await world.present(), 1);

    const both = await make(world.base);
    const answers = await Promise.all([world.join(both), world.join(both)]);
    n.equal('two equal joins at the same moment', answers.map((a) => a.status).sort(), [201, 403]);
    n.equal('users after two at the same moment', await world.present(), 2);
    n.enters('the same visitor with a new join', await world.join(await make(world.base)));

    const old = await make(world.base);
    n.enters('a join before the restart', await world.join(old));
    await sleep(2100); // the manifest gives whole seconds
    await world.close();
    world = await open(port, { edits });
    n.denied('that join after the restart', await world.join(old), /was made before this world started; please try again/);
    n.equal('users after the restart', await world.present(), 0);
    n.enters('a new join after the restart', await world.join(await make(world.base)));
    return n.verdict('a new join of the same visitor always enters');
  } finally { await world.close(); }
}

const j1 = ({ edits }) => countsOnce(PORT, umJoin, edits, /^holder proof failed: it was already used for a join/);

async function j2({ edits }) {
  const n = notes();
  const world = await open(PORT + 10, { edits });
  const lists = await open(PORT + 11, { edits, handshake: { claims: [{ name: 'avatar', required: false }, { name: 'display_name', required: false }], claims_without_proof: ['display_name'] } });
  const issuer = await open(PORT + 12, { edits, handshake: { claims: [{ name: 'display_name', required: true, issuers: ['did:key:zIssuer'] }] } });
  const missing = /^holder proof missing/;
  try {
    // No proof, whatever the visitor calls the visit.
    for (const kind of ['public-carrier', 'ephemeral-first-contact', 'pairwise-v2-target', undefined]) {
      const bare = await umBare(world.base);
      bare.um_session_v07.encounterRegime = kind;
      n.denied(`no proof, called ${kind}`, await world.join(bare), missing);
    }
    const alone = await umBare(world.base);
    delete alone.um_session_v07;
    n.denied('no proof and no session', await world.join(alone), missing);

    // A good join under a wrong name is still judged by its proof.
    const misnamed = await umJoin(world.base);
    misnamed.um_session_v07.encounterRegime = 'public-carrier';
    n.enters('a proved join called public-carrier', await world.join(misnamed));
    n.denied('and sent again', await world.join(misnamed), /already used for a join/);

    // What the visitor's session says for the world is not read.
    const swapped = await umJoin(world.base);
    swapped.um_session_v07.rawManifest = JSON.stringify(swapped.manifest);
    for (const manifest of [swapped.manifest, swapped.um_session_v07.manifest]) for (const facet of manifest.facets) if (facet.entity.displayName) facet.entity.displayName = 'Eve';
    n.denied('a changed manifest beside the signed one', await world.join(swapped), /signature-invalid/);
    const two = await umJoin(world.base);
    two.um_session_v07.manifest = (await umJoin(world.base)).manifest;
    n.denied('two manifests', await world.join(two), /two different manifests/);

    // A pairing the visitor made up.
    const { derivePairwiseRelationshipV2 } = await import(pathToFileURL(path.join(ROOT, 'web', 'manifest', 'um-manifest-emitter.mjs')).href);
    const made = derivePairwiseRelationshipV2();
    const relationshipPin = { recordVersion: 2, secretSet: true, pairwiseSubject: made.pairwiseSubject, recipientKid: made.recipientKid, acceptedRequestHash: 'A'.repeat(43) };
    n.denied('a pairing of the visitor\'s own making', await world.join(await umJoin(world.base, { relationshipPin })), /no pairing with this visitor/);

    // A world that lists something for a visitor without a proof gives that and no more.
    const bare = await umBare(lists.base);
    const entry = await lists.join(bare);
    n.enters('no proof, where the world lists the name', entry);
    n.equal('what it was given', [entry.answer.outcome, (entry.answer.satisfied || []).map((c) => c.name), (entry.answer.not_satisfied || []).map((c) => c.reason)],
      ['proceed-in-part', ['display_name'], ['this world takes avatar only with a holder proof']]);
    const user = entry.answer.user ? await lists.get(entry.answer.user) : {};
    n.equal('the User it became', [user.name, user.AvatarURI, user.osl_preferences], ['Ada', undefined, undefined]);
    n.equal('the record of it', (await lists.get(entry.answer.record)).holder_proof, false);
    n.denied('and sent again', await lists.join(bare), /^the manifest was already used for a join/);
    const stripped = await umJoin(world.base);
    delete stripped.manifest.presentationProof;
    delete stripped.um_session_v07;
    n.denied('another world\'s join with its proof taken off', await lists.join({ ...stripped, proof: {} }), missing);

    // The other form of join is no way round what the world asks for.
    n.denied('a claim that needs an issuer', await issuer.join(await umJoin(issuer.base)), /^required claim not satisfied: display_name/);
    return n.verdict('a visitor without a proof got the listed name and nothing else');
  } finally { await Promise.all([world.close(), lists.close(), issuer.close()]); }
}

/** The addresses a proof must not open the world at `base` with, all at the same origin. */
const elsewhere = (base) => [
  ['only the origin', new URL(base).origin],
  ['the origin with a slash', new URL('/', base).href],
  ['the world next door', new URL('../a/', base).href],
  ['a world below this one', new URL('c/', base).href],
  ['a world whose name starts the same', new URL('../bb/', base).href],
];

async function j3({ edits }) {
  const n = notes();
  const hs = await client();
  const { buildAndSignSessionV07 } = await import(pathToFileURL(path.join(ROOT, 'web', 'manifest', 'um-manifest-emitter.mjs')).href);
  const { facets } = (await umJoin('https://facets.example/')).manifest;
  /** A join whose proof names exactly `address`, also one that is no base address. */
  const naming = async (address, options) => {
    const { manifest, session } = await buildAndSignSessionV07({ encounterRegime: 'ephemeral-first-contact', worldOrigin: address, facets, pilot: 'human' }, options);
    return copy({ manifest, proof: manifest.presentationProof, um_session_v07: session });
  };
  const world = await open(PORT + 20, { edits });
  try {
    n.equal('the address in the visitor\'s own proof', (await umJoin(world.base + 'wow/world')).proof.audience, world.base);
    n.equal('a proof for no address', await hs.presentationUmV07({ values: ADA, pilot: 'human' }).then(() => 'made', () => 'not made'), 'not made');
    n.enters('a proof for this world', await world.join(await naming(world.base)));
    for (const [what, address] of elsewhere(world.base)) n.denied(what, await world.join(await naming(address)), /it was made for http.*, not this world$/);

    // Nonce and address are signed as one text: a proof for a longer address must not be cut into one for this world.
    const nonce = 'N'.repeat(43);
    const cut = await naming('https://elsewhere.example/' + world.base, { challenge: nonce });
    for (const proof of [cut.proof, cut.manifest.presentationProof, cut.um_session_v07.manifest.presentationProof]) Object.assign(proof, { challenge: nonce + 'https://elsewhere.example/', audience: world.base });
    n.denied('a proof cut at another place', await world.join(cut), /its nonce is not 43 characters/);

    const spoiled = await umJoin(world.base);
    for (const proof of [spoiled.proof, spoiled.manifest.presentationProof, spoiled.um_session_v07.manifest.presentationProof]) proof.proofValue = 'A'.repeat(86);
    n.denied('a changed proof', await world.join(spoiled), /does not match this manifest and its key/);
    const beside = await umJoin(world.base);
    beside.proof = (await umJoin(world.base)).proof;
    n.denied('another proof beside the manifest', await world.join(beside), /not the one in it/);
    const early = new Date(Date.now() - 600000).toISOString();
    n.denied('a proof ten minutes old', await world.join(await umJoin(world.base, { created: early })), /not fresh/);
    n.equal('users at the end', await world.present(), 1);
    return n.verdict('only the full base address of this world opens it');
  } finally { await world.close(); }
}

async function j4({ edits }) {
  const once = await countsOnce(PORT + 30, ownJoin, edits, /its nonce was already used \(a replay\)/);
  if (!once.ok) return once;
  const n = notes();
  const world = await open(PORT + 31, { edits });
  try {
    for (const [what, address] of elsewhere(world.base)) n.denied(what, await world.join(await ownJoin(address)), /it was made for http.*, not this world$/);
    for (const kind of ['public-carrier', 'pairwise-v2-target']) {
      const bare = { ...await ownJoin(world.base), proof: {}, encounterRegime: kind };
      n.denied(`no proof, called ${kind}`, await world.join(bare), /^holder proof missing/);
    }
    n.enters('an agent with its own join', await world.join(await ownJoin(world.base)));
    return n.verdict('and ' + once.detail);
  } finally { await world.close(); }
}

async function j5({ edits }) {
  const n = notes();
  const hs = await client();
  const { signForm } = await webModule('signing/index.mjs');
  const strange = { toString: null, valueOf: null };
  const world = await open(PORT + 40, { edits });
  const rule = await open(PORT + 41, { edits, handshake: { claims: [{ name: 'display_name', required: false }], claims_without_proof: ['display_name'], admits: () => null } });
  try {
    const key = await hs.visitKey();
    /** A join in the Lab's own form whose proof was changed before it was signed. */
    const resigned = async (change) => { const { proof: { signature, ...proof }, ...body } = await ownJoin(world.base, { key }); change(proof); return { ...body, proof: await signForm(proof, key) }; };
    const any = /^(this join cannot be read|holder proof failed|integrity check failed|signature method|um:reason:)/;
    n.denied('an address that is no text', await world.join(await resigned((p) => { p.audience = strange; })), any);
    n.denied('a time that is no text', await world.join(await resigned((p) => { p.created = strange; })), any);
    const own = await ownJoin(world.base);
    own.manifest.signature.algorithm = strange;
    n.denied('a method that is no text', await world.join(own), any);
    for (const [what, spoil] of [['method', (m) => { m.signature.algorithm = strange; }], ['form of signing', (m) => { m.signature.canonicalization = strange; }], ['time of the proof', (m) => { m.presentationProof.created = strange; }]]) {
      const um = await umJoin(world.base);
      spoil(um.manifest);
      n.denied(`a Universal Manifest whose ${what} is no text`, await world.join({ manifest: um.manifest, proof: um.manifest.presentationProof }), /./);
    }
    const alias = { ...key, did: `${key.did}#${key.did.slice('did:key:'.length)}` };
    n.denied('the same key under a second spelling of its name', await world.join(await ownJoin(world.base, { key: alias })), /not written as its key gives it/);
    const human = await ownJoin(world.base);
    human.pilot = 'human';
    n.denied('an agent turned into a human on the way', await world.join(human), /pilot statement is not the one the visitor signed/);
    n.enters('a proof from before it held the pilot', await world.join(await resigned((p) => { delete p.pilot; })));
    const long = await world.join({ manifest: { manifestVersion: Array(2000).fill(1) }, proof: {}, um_session_v07: {} });
    n.denied('a version that is a long list', long, /./);
    n.equal('the version in its record', (await world.get(long.answer.record)).um_version, undefined);
    n.denied('a name nobody proved, at a world with a rule about names', await rule.join(await umBare(rule.base)), /^holder proof missing/);
    return n.verdict('and an older proof still enters');
  } finally { await world.close(); await rule.close(); }
}

const FULL = 3;
async function j6({ edits = {} }) {
  const n = notes();
  const hs = await client();
  const lib = await webModule('wow-terms.mjs');
  const world = await open(PORT + 50, { edits: { ...edits, agreements: [['HOLDERS_KEPT = 2000', `HOLDERS_KEPT = ${FULL}`], ...(edits.agreements || [])] }, handshake: { terms: require('../crossing-demo/terms/world-b.json') } });
  try {
    const terms = await world.agreements.served();
    const wishes = { refuses: ['adverts'], agreements: ['https://customercommons.org/myterm/SD-BY/0.9/'] };
    const agreed = async (key) => { const record = await lib.draft(terms, wishes, { visitor: key.did }); return { ...await ownJoin(world.base, { key }), agreement: { record, visitor_signature: await lib.signRecord(record, key) } }; };
    const visitors = [];
    for (let i = 0; i < FULL; i += 1) { const key = await hs.visitKey(); const joined = await world.join(await agreed(key)); n.enters(`visitor ${i + 1}`, joined); visitors.push({ key, user: joined.answer.user }); }
    n.denied('one more when the list is full', await world.join(await agreed(await hs.visitKey())), /holds as many agreements as it can/);
    n.equal('agreements in force', visitors.filter(({ key }) => world.agreements.current(key.did)).length, FULL);
    const again = await world.join(await ownJoin(world.base, { key: visitors[0].key }));
    n.enters('a second time under the same agreement', again);
    await world.leave(visitors[0].user);
    n.equal('after one of two Users left', world.agreements.count(), FULL);
    await world.leave(again.answer.user);
    n.equal('after both left', world.agreements.count(), FULL - 1);
    n.enters('the next visitor then', await world.join(await agreed(await hs.visitKey())));
    return n.verdict(`${FULL} agreements at most here, none pushed out, each gone with its visitor's last User`);
  } finally { await world.close(); }
}

/** A join is made under an agreement, not under the end of one. */
async function j8({ edits = [] }) {
  const n = notes();
  const hs = await client();
  const lib = await webModule('wow-terms.mjs');
  const world = await open(PORT + 60, { edits, handshake: { terms: require('../crossing-demo/terms/world-b.json') } });
  try {
    const terms = await world.agreements.served();
    const key = await hs.visitKey();
    const joinUnder = async (record) => world.join({ ...await ownJoin(world.base, { key }), agreement: { record, visitor_signature: await lib.signRecord(record, key) } });
    const first = await joinUnder(await lib.draft(terms, { refuses: ['adverts'], agreements: ['https://customercommons.org/myterm/SD-BY/0.9/'] }, { visitor: key.did }));
    n.enters('a visitor who agrees', first);
    n.denied('a second join with the end of that agreement', await joinUnder(await lib.ending(first.answer.agreement.record)), /a join needs an agreement, not the end of one/);
    n.equal('the agreement is still in force', Boolean(world.agreements.current(key.did)), true);
    n.equal('users', await world.present(), 1);
    return n.verdict('the first agreement stays in force');
  } finally { await world.close(); }
}

/** An ended visit makes room in a full list, but it stays ended while its pass lives. */
async function j7({ edits = [] }) {
  const n = notes();
  const hs = await client();
  const lib = await webModule('wow-terms.mjs');
  const world = await open(PORT + 70, { edits: { agreements: [['HOLDERS_KEPT = 2000', 'HOLDERS_KEPT = 1'], ...edits] }, handshake: { terms: require('../crossing-demo/terms/world-b.json') } });
  try {
    const terms = await world.agreements.served();
    const wishes = { refuses: ['adverts'], agreements: ['https://customercommons.org/myterm/SD-BY/0.9/'] };
    const settler = async (holder) => { const key = await hs.visitKey(); return {
      agree: async () => settle(await lib.draft(terms, wishes, { visitor: key.did })),
      end: async ({ agreement }) => settle(await lib.ending(agreement.record), true),
    }; async function settle(record, last) { return world.agreements.settle({ record, visitor_signature: await lib.signRecord(record, key) }, { holder, visitor: key.did, last }); } };
    const [guest, next] = [await settler('guest-1'), await settler('guest-2')];
    const first = await guest.agree();
    n.equal('a visit that agrees and ends', [first.ok, (await guest.end(first)).ok], [true, true]);
    n.equal('the ended visit asks again', (await guest.agree()).reason, 'this visit has ended');
    n.equal('the next visitor, who takes its place', (await next.agree()).ok, true);
    n.equal('the ended visit asks again in the full world', (await guest.agree()).reason, 'this visit has ended');
    world.agreements.forget('guest-1');
    n.equal('after its pass is over, the full world', (await guest.agree()).reason, 'this world holds as many agreements as it can; try again later');
    return n.verdict('an ended visit makes room and stays ended until its pass is over');
  } finally { await world.close(); }
}

const RESTART = ["        if (made + 1000 <= startedAt) return what + ' was made before this world started; please try again';\n", ''];
const PARTS = [
  ['J1', 'a Universal Manifest join counts once, also when two arrive together and after a restart', j1, [
    { name: 'the world does not look whether a join was used, as before', impl: { edits: [["        if (seenNonces.has(umOnce(manifest))) return what + ' was already used for a join (a replay)';\n", '']] }, because: /the same join again: 201/ },
    { name: 'the world waits between looking and remembering', impl: { edits: [['        rememberNonce(umOnce(manifest), at);\n', '        await new Promise((resolve) => setTimeout(resolve, 1500));\n        rememberNonce(umOnce(manifest), at);\n']] }, because: /two equal joins at the same moment: \[201,201\]/ },
    { name: 'the world forgets that it restarted', impl: { edits: [RESTART] }, because: /that join after the restart: 201/ },
  ]],
  ['J2', 'the world decides the kind of visit, and gives a visitor without a proof only what it lists', j2, [
    { name: 'a visit without a proof is taken anywhere, as before', impl: { edits: [['            if (!unproved || typeof spec.admits === \'function\' || /^urn:um:(ephemeral|pairwise):/.test(manifest.subject)) return', '            if (false) return'], ['!manifest.presentationProof && !unproved.includes(claim.name)', 'unproved && !manifest.presentationProof && !unproved.includes(claim.name)']] }, because: /no proof, called public-carrier: 201/ },
    { name: 'a proof taken off is not noticed', impl: { edits: [['|| /^urn:um:(ephemeral|pairwise):/.test(manifest.subject)', '']] }, because: /its proof taken off: 201/ },
    { name: 'the list is not kept to', impl: { edits: [['!manifest.presentationProof && !unproved.includes(claim.name)', 'false']] }, because: /what it was given: \["proceed"/ },
    { name: 'a claim the world did not accept still reaches the User', impl: { edits: [['        for (const name of Object.keys(extracted)) if (!satisfied.some((c) => c.name === name)) delete extracted[name];\n', '']] }, because: /the User it became: \["Ada","https:/ },
    { name: 'the visitor\'s session speaks for the world, as before', impl: { edits: [['            sessionId : sessionIn.sessionId,\n', '            ...sessionIn,\n']] }, because: /a changed manifest beside the signed one: 201/ },
    { name: 'a needed issuer is not asked for, as before', impl: { edits: [['if (!reason && claim.issuers) reason', 'if (false) reason']] }, because: /a claim that needs an issuer: 201/ },
  ]],
  ['J3', 'a proof opens only the world whose full base address it names', j3, [
    { name: 'the world compares the origin only, as before', impl: { edits: [['if (proof.audience !== base) return', 'if (new URL(proof.audience).origin !== new URL(base).origin) return'], ['worldOrigin : base, // the evaluator compares the proof\'s audience with this', 'worldOrigin : manifest.presentationProof && manifest.presentationProof.audience,']] }, because: /the world next door: 201/ },
    { name: 'a nonce of any length is taken', impl: { edits: [['if (!/^[A-Za-z0-9_-]{43}$/.test(proof.challenge)) return', 'if (false) return']] }, because: /a proof cut at another place: 201/ },
  ]],
  ['J4', 'the Lab\'s own form of join, as an agent sends it, has none of the three faults', j4, [
    { name: 'the world does not look whether a proof was used', impl: { edits: [['if (seenNonces.has(proof.nonce)) return', 'if (false) return']] }, because: /the same join again: 201/ },
    { name: 'the world forgets that it restarted, as before', impl: { edits: [["        if (created < startedAt) return { ok : false, reason : 'holder proof failed: it was made before this world started; please try again' };\n", '']] }, because: /that join after the restart: 201/ },
    { name: 'the world compares the origin only', impl: { edits: [['if (!sameBase(proof.audience, spec.base)) return', 'if (new URL(proof.audience).origin !== new URL(spec.base).origin) return']] }, because: /the world next door: 201/ },
  ]],
  ['J5', 'a value nobody expects, a second spelling of an ID and a changed statement get a plain reason, never an error', j5, [
    { name: 'the world stops at a strange value, as before', impl: { edits: [['await verifyPresentation(body, at).catch(unreadable);', 'await verifyPresentation(body, at);']] }, because: /an address that is no text: 500/ },
    { name: 'the world stops at a strange Universal Manifest', impl: { edits: [['            const { reason } = unreadable(error);\n', '            throw error;\n            const { reason } = unreadable(error);\n']] }, because: /a Universal Manifest whose [a-z ]+ is no text: 500/ },
    { name: 'nobody compares the pilot, as before', impl: { edits: [['if (proof.pilot !== undefined && proof.pilot !== body.pilot) return', 'if (false) return']] }, because: /an agent turned into a human on the way: 201/ },
    { name: 'the record keeps any version, as before', impl: { edits: [["(isObject(manifest) && typeof manifest.manifestVersion === 'string' ? manifest.manifestVersion.slice(0, 20) : undefined)", '(manifest && manifest.manifestVersion)']] }, because: /the version in its record/ },
    { name: 'a rule about names is asked about a name nobody proved', impl: { edits: [["|| typeof spec.admits === 'function' ", '']] }, because: /a name nobody proved.*: 201/ },
  ]],
  ['J6', 'a world with terms and no passes keeps agreements only for those who are there, and a full list pushes nobody out', j6, [
    { name: 'agreements stay when their visitors leave, as before', impl: { edits: { handshake: [['        if (holder && ![ ...holders.values() ].includes(holder)) agreements.forget(holder);\n', '']] } }, because: /after both left/ },
    { name: 'the list has no end', impl: { edits: { agreements: [['            if (held.size >= HOLDERS_KEPT) return no(', '            if (false) return no(']] } }, because: /one more when the list is full: 201/ },
  ]],
  ['J8', 'nobody joins with the end of an agreement', j8, [
    { name: 'the world settles whatever record a join carries, as before', impl: { edits: [["        if (signed && signed.record && signed.record.state === 'ended') return { ok : false, reason : 'a join needs an agreement, not the end of one' };\n", '']] }, because: /a second join with the end of that agreement: 201/ },
  ]],
  ['J7', 'a visit that has ended makes room in a full world, and cannot agree again with the same pass', j7, [
    { name: 'the clean-up of a full list forgets that a visit has ended, as before', impl: { edits: [['> OLD_MS) held.delete(one);', '> OLD_MS) forget(one);']] }, because: /the ended visit asks again in the full world/ },
    { name: 'a visit can agree again after its end', impl: { edits: [["        if (over.has(holder)) return no('this visit has ended');\n", '']] }, because: /the ended visit asks again:/ },
  ]],
];

async function main() {
  line('Joins: copied, repeated and unproved ones are refused');
  for (const [id, title, check, faults] of PARTS) if (!ONLY || ONLY.includes(id)) await run(id, title, check, {}, faults);
  finish(`strict-joins${ONLY ? '-' + ONLY.join('-') : ''}.json`, 'joins');
  process.exit(process.exitCode || 0);
}

main().catch((error) => { console.error(error); process.exit(1); });
