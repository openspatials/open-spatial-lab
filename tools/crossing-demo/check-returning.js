'use strict';

/*
 * C10 to C17 of check.js: a visitor who comes back, a ban, and a visitor who clears the key.
 *
 *   C10  a visitor who is known in both worlds has another ID in each: nothing joins the visits but the name
 *   C11  the agent has another ID in each world
 *   C12  a world knows a returning visitor only when the visitor chose a lasting visit; one-time is the default, and a
 *        world that takes only lasting visits hears nothing from a visitor who does not agree
 *   C13  a ban ends the visit, and the next one with that ID is refused; so is the agent, before and after
 *   C14  a world can ban an agent, whoever sends it
 *   C15  no list, log or file of a world holds an ID, and the lists outlive a restart
 *   C16  a visitor who clears the key is let in as new, and the ban on the old ID stays
 *   C17  what a world remembers ends when the world said it would
 */

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { pathToFileURL } = require('url');
const { ROOT, loadMutant, makeTempDir } = require('../arch-i1/lib');

const MODERATOR = 'a-moderator-secret-for-this-check-0123456789';
const BOOK = path.join('runtime', 'world-server', 'src', 'known-visitors.js');
const DAY_MS = 24 * 60 * 60 * 1000;
const web = (name) => import(pathToFileURL(path.join(ROOT, 'web', name)).href);
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const today = () => new Date().toISOString().slice(0, 10);

/** Collects what is wrong; the verdict is `right` when nothing is. */
function judge() {
  const wrong = [];
  return { expect: (ok, text) => { if (!ok) wrong.push(text); }, verdict: (right) => ({ ok: !wrong.length, detail: wrong.join('; ') || right }) };
}

/** What a promise that should be refused was refused with: { status, answer, message }, or null when it was not. */
const refusal = (promise) => promise.then(() => null, ({ status, answer, message }) => ({ status, answer, message }));

async function returningChecks({ open, run, json, report, joinable, bothSaw, MAY }) {
  const { ADA, Visit, Agent, forgetMe, watch } = await import('./visitor.mjs');
  const { memoryKeys } = await web('visit-keys.mjs');
  const { enterWorld, presentation, visitKey } = await web('wow-handshake.mjs');

  const post = (url, token, body) => json(url, token, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  const banIn = (demo, terms) => post(demo.b + 'door/bans', MODERATOR, { reason: 'shouting at the market', by: 'the check', days: 7, ...terms });
  const withModerator = (change = (config) => config) => (config) => { config.a.moderator = MODERATOR; config.b.moderator = MODERATOR; config.b.contact = 'appeals@world-b.example'; return change(config); };

  // ---- C10, C11 -------------------------------------------------------------------------------------------
  await run('C10', 'a visitor known in both worlds has another ID in each: only the name joins the two visits', joinable, { visit: 'lasting' }, [
    { name: 'the visitor\'s code keeps one lasting key for every world', impl: { visit: 'lasting', agent: [['await keys.get(baseOf(world), method) || visitKey(method, { lasting: true })', 'keys.one || (keys.one = await visitKey(method, { lasting: true }))']] }, because: /one visitor: .*z82/ },
  ]);

  await run('C11', 'the agent has another ID in each world, and neither world receives the other\'s', async (faults) => {
    const { expect, verdict } = judge();
    const { agents: [atA, atB], seen: [inA, inB] } = await bothSaw(faults, ADA, ADA);
    expect(inA.has(atA) && inB.has(atB), 'the check does not even see the agent\'s ID where it belongs');
    expect(atA !== atB && !inA.has(atB) && !inB.has(atA), `both worlds know the agent as ${atA}`);
    return verdict(`world A knows ${atA}, world B knows ${atB}`);
  }, {}, [
    { name: 'the agent uses one ID everywhere', impl: { settings: (config) => { const [one] = config.a.agents; config.b.agents[0].id = one.id; config.agent.ids[config.b.base] = one.id; return config; } }, because: /both worlds know the agent as/ },
  ]);

  // ---- C12 ------------------------------------------------------------------------------------------------
  await run('C12', 'a world knows a returning visitor only after a lasting visit; one-time is the default; a world that takes only lasting visits hears nothing from a visitor who does not agree', async (faults) => {
    const { expect, verdict } = judge();
    const keyWith = faults.agent && { keyWith: (await require('../arch-i1/lib').webModule('wow-handshake.mjs', faults.agent)).keyForVisit };
    const keys = memoryKeys();
    const both = await open(faults, (config) => config);
    const visits = [];
    try {
      for (const visit of [undefined, undefined, 'lasting', 'lasting']) visits.push(await Visit.begin(both.b, both.page, { ...(visit ? { visit } : {}), keys, ...keyWith }));
      const { kept } = await report(both.processes[1]);
      expect(same(kept.door.book.visits.map((v) => v.mark === null), [true, true, false, false]), 'the world kept a mark of a one-time visit, or none of a lasting one');
    } finally { await both.close(); }
    const ids = visits.map((v) => v.key.did);
    expect(new Set(ids.slice(0, 3)).size === 3, 'a one-time visit repeats an ID');
    expect(ids[2] === ids[3], 'a lasting visit does not repeat its ID');
    expect(await refusal(crypto.webcrypto.subtle.exportKey('pkcs8', visits[2].key.privateKey)), 'code on the visitor\'s side can copy out a lasting key');
    expect(same(visits.map((v) => v.knownSince), [null, null, null, today()]), 'known since: ' + JSON.stringify(visits.map((v) => v.knownSince)));

    const strict = await open(faults, (config) => { config.b.visits.takes = ['lasting']; return config; });
    try {
      const refused = await refusal(Visit.begin(strict.b, strict.page));
      const { received } = await report(strict.processes[1]);
      expect(refused && /takes only lasting visits/.test(refused.message) && received.every((r) => r.method === 'GET'), 'a visitor who did not agree sent something, or was let in: ' + JSON.stringify(refused));
      const pushy = await post(strict.b + 'door/pass', null, { visit: 'one-time', ...await presentation({ values: {}, key: await visitKey(), audience: strict.b, pilot: 'human' }) });
      expect(pushy.status === 403, 'the world let in a one-time visit that it does not take');
      expect((await Visit.begin(strict.b, strict.page, { visit: 'lasting', keys: memoryKeys() })).token, 'a visitor who agreed was refused');
    } finally { await strict.close(); }
    return verdict('two one-time visits: two IDs, never known; two lasting visits: one ID, known since today at the second; a world that takes only lasting visits received no POST from a visitor who did not agree');
  }, {}, [
    { name: 'the visitor\'s code makes every visit lasting', impl: { agent: [['  if (visit === "one-time") return visitKey(method);\n', '']] }, because: /lasting visit needs a place|a one-time visit repeats an ID/ },
    { name: 'the visitor\'s code reuses a kept key for a one-time visit', impl: { agent: [['if (visit === "one-time") return visitKey(method);', 'if (visit === "one-time") return (visitKey.kept = visitKey.kept || visitKey(method));']] }, because: /a one-time visit repeats an ID/ },
    { name: 'the visitor\'s code makes a lasting key that can be copied', impl: { agent: [['{ lasting: true }', '{ lasting: false }']] }, because: /can copy out a lasting key/ },
    { name: 'the world keeps a mark of every visitor', impl: { door: [['book.began(subject, lasting ? mark : null, caller)', 'book.began(subject, mark, caller)']] }, because: /kept a mark of a one-time visit/ },
    { name: 'the world does not say that it takes only lasting visits', impl: { door: [['visits: { ...config.visits, ...LIVES }', "visits: { ...config.visits, takes: ['one-time', 'lasting'], ...LIVES }"]] }, because: /a visitor who did not agree sent something/ },
    { name: 'the world takes a visit it said it does not take', impl: { door: [['if (!kind.ok) return', 'if (false) return']] }, because: /let in a one-time visit that it does not take/ },
  ]);

  // ---- C13 ------------------------------------------------------------------------------------------------
  await run('C13', 'a ban ends the visit and the agent\'s within 5 s; the next visit with that ID is refused with the reason, and so is the agent; someone who only names the ID hears no reason; nobody else is touched', async (faults) => {
    const { expect, verdict } = judge();
    const demo = await open(faults, withModerator());
    try {
      const id = demo.agentIds[demo.b];
      const keys = memoryKeys();
      const bob = await Visit.begin(demo.b, demo.page);
      await bob.enter({ ...ADA, claims: { ...ADA.claims, display_name: 'Bob', avatar: 'bob' } });
      const before = (await bob.world()).users.active_user_count;
      const ada = await Visit.begin(demo.b, demo.page, { visit: 'lasting', keys });
      await ada.enter(ADA);
      const { ticket } = await post(demo.b + 'door/agent', ada.token, { agent: id, may: MAY }).then((r) => r.json);
      const note = await ada.note(id, ticket);
      const agent = new Agent(demo.agent);
      await agent.send(note, 'user 1');
      expect((await agent.try('order')).status === 200, 'the agent did not even work before the ban');
      let closed = null;
      await new Promise((resolve) => watch(demo.b, ada.token, { onEvent: (e) => { if (e.type === 'hello') resolve(); }, onClose: (why) => { closed = why; resolve(); } }));

      const { answer: swapped } = await enterWorld(demo.b, { wallet: { ...ADA, claims: { ...ADA.claims, avatar: { uri: 'https://example.org/a.glb' } } }, token: bob.token });
      expect(swapped.outcome === 'deny' && /given for another ID/.test(swapped.reason), 'a pass let in another ID than the one it was given for: ' + swapped.outcome);
      expect((await post(demo.b + 'door/bans', ada.token, { visit: 'nobody', reason: 'x', by: 'x', days: 1 })).status === 401, 'a visitor used the moderator\'s door');
      const { visits } = (await json(demo.b + 'door/visits', MODERATOR)).json;
      expect(same(visits.map((v) => [v.visit, v.lasting]), [[bob.subject, false], [ada.subject, true]]), 'the moderator does not see the two visits: ' + JSON.stringify(visits));
      const at = Date.now();
      const made = await banIn(demo, { visit: ada.subject });
      expect(made.status === 201, 'the ban was not made: ' + JSON.stringify(made));
      while (Date.now() - at < 5500 && !(closed && !(await agent.state()).stream.open)) await sleep(50);
      const { stream } = await agent.state();
      const took = Math.max(closed ? closed.at - at : Infinity, stream.closed ? stream.closed.at - at : Infinity);
      expect(took <= 5000, 'a stream stayed open after the ban');
      expect((await refusal(ada.read('wow/world')))?.status === 403 && (await refusal(ada.log()))?.status === 401, 'the banned visitor\'s pass still works');
      const order = await agent.try('order');
      expect(order.status === 403, 'the banned visitor\'s agent still acts: ' + order.status);
      const seen = await bob.world().catch(() => null);
      expect(seen, 'another visitor was put out too');
      const after = seen && seen.users.active_user_count;
      expect(!seen || after === before, `the banned visitor or the agent is still among the people (${before}, then ${after})`);

      const back = await refusal(Visit.begin(demo.b, demo.page, { visit: 'lasting', keys }));
      const told = back && back.answer;
      expect(told, 'the banned visitor came back');
      expect(told && told.reason === 'shouting at the market' && told.until === made.json.until && told.contact === 'appeals@world-b.example', 'the banned visitor is not told why: ' + JSON.stringify(told));
      expect(await refusal(Visit.begin(demo.b, demo.page, { visit: 'one-time', keyWith: () => keys.get(demo.b, 'ES384') })), 'the banned ID came back on a one-time visit');
      const agentBack = [note, await ada.note(id, ticket)].map((n) => refusal(new Agent(demo.agent).send(n, 'user 1')));
      expect((await Promise.all(agentBack)).every((r) => r && r.status === 403), 'the banned visitor\'s agent came back');

      const stranger = () => visitKey(ada.key.method); // the same kind of key, so that only the ban could make a difference
      // Everything else that ID had is over too, also what was still on its way.
      const { kept } = await report(demo.processes[1]);
      const alive = kept.grants.filter((g) => !g.withdrawn_at && [g.subject, g.acting_for].includes(ada.subject));
      expect(!alive.length, `after the ban ${alive.length} permissions of the banned visitor still stand`);
      const cat = await Visit.begin(demo.b, demo.page, { visit: 'lasting', keys: memoryKeys(), methods: ['Ed25519'] });
      await cat.enter(ADA);
      const late = await new Promise((resolve, reject) => {
        const body = JSON.stringify({ agent: id, may: ['read'] });
        const r = require(demo.b.startsWith('https:') ? 'https' : 'http').request(new URL('door/agent', demo.b), { method: 'POST', headers: { Authorization: `Bearer ${cat.token}`, 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) } }, (answer) => { answer.resume(); resolve(answer.statusCode); });
        r.once('error', reject);
        r.write(body.slice(0, 5));
        setTimeout(() => banIn(demo, { visit: cat.subject }).then(() => r.end(body.slice(5)), reject), 300);
      });
      expect(late === 403, `an agent was allowed by a request that ended after the ban: ${late}`);
      const alias = { ...cat.key, did: `${cat.key.did}#${cat.key.did.slice('did:key:'.length)}` };
      const second = await post(demo.b + 'door/pass', null, { visit: 'one-time', ...await presentation({ values: {}, key: alias, audience: demo.b, pilot: 'human', methods: ['Ed25519'] }) });
      expect(second.status === 403, `the banned key came back under a second spelling of its name: ${second.status}`);
      const naming = async (did) => post(demo.b + 'door/pass', null, { visit: 'lasting', ...await presentation({ values: {}, key: { ...await stranger(), did }, audience: demo.b, pilot: 'human' }) });
      const [banned, unknown] = [await naming(ada.key.did), await naming((await stranger()).did)];
      expect(banned.status === 403 && same(banned, unknown), 'someone who only names a banned ID learns of the ban: ' + JSON.stringify([banned, unknown]));
      // Somebody who begins visit after visit does not get the first one out of the moderator's reach.
      const often = memoryKeys();
      const [rude] = [await Visit.begin(demo.b, demo.page, { visit: 'lasting', keys: often })];
      const more = await Promise.all(Array.from({ length: 50 }, () => refusal(Visit.begin(demo.b, demo.page, { visit: 'lasting', keys: often }))));
      expect(more.filter(Boolean).length === 1 && more.find(Boolean).status === 429, `one visitor began ${51 - more.filter(Boolean).length} lasting visits in a day`);
      const listed = (await json(demo.b + 'door/visits', MODERATOR)).json.visits.some((v) => v.visit === rude.subject);
      const barred = await banIn(demo, { visit: rude.subject });
      expect(listed && barred.status === 201 && await refusal(Visit.begin(demo.b, demo.page, { visit: 'lasting', keys: often })), `the first of 50 visits cannot be banned any more: ${barred.status}`);
      return verdict(`streams closed after ${took} ms; the visitor's pass 403, the agent's order ${order.status}; back: ${told && told.error} (${told && told.reason}); the agent back: refused; only naming the ID: ${banned.json && banned.json.error}`);
    } finally { await demo.close(); }
  }, {}, [
    { name: 'B does not look at its bans when it gives a pass', impl: { door: [['if (banned) return send', 'if (false) return send']] }, because: /the banned visitor came back/ },
    { name: 'B forgets that the agent acts for a banned visitor', impl: { door: [['visitors.has(name) ? visitors.get(name).banned :', 'visitors.has(name) ? false :'], ['      endVisit(visitor);\n      if (agreements) agreements.close(visitor.subject);\n', '      putOut(visitor);\n']] }, because: /agent still acts: 200.*the banned visitor's agent came back/ },
    { name: 'B leaves the banned visitor among its people', impl: { door: [['for (const { user } of people.filter((p) => p.subject === visitor.subject)) handshake.depart(user);', '']] }, because: /still among the people/ },
    { name: 'B leaves the permissions of the banned visitor\'s agent, as before', impl: { door: [['      endVisit(visitor);\n      if (agreements) agreements.close(visitor.subject);\n', '      putOut(visitor);\n']] }, because: /permissions of the banned visitor still stand/ },
    { name: 'B does not look again after a slow request, as before', impl: { door: [['if (me.banned) return', 'if (false) return']] }, because: /a request that ended after the ban: 201/ },
    { name: 'B tells anyone who names the ID', impl: { door: [["if (!proved.ok) return send(res, 403, { error: 'this world gives no pass: ' + proved.reason });", "if (!proved.ok) return send(res, 403, { error: 'this world gives no pass: ' + proved.reason, ...(book.banOf(book.markOf(body.manifest.subject)) || {}) });"]] }, because: /who only names a banned ID learns of the ban/ },
    { name: 'B lets anyone join with a pass, whatever the ID', impl: { door: [['visitor && visitor.mark !== book.markOf(id) ?', 'false ?']] }, because: /a pass let in another ID/ },
    { name: 'B puts everyone out', impl: { door: [['.filter((v) => v.mark === mark)', '']] }, because: /another visitor was put out too/ },
    { name: 'B gives one visitor any number of passes', impl: { door: [['if (lasting && !book.mayBegin(mark, caller)) return', 'if (false) return']] }, because: /one visitor began 51 lasting visits/ },
    { name: 'B lets a visitor moderate', impl: { door: [["return Boolean(config.moderator) && crypto.timingSafeEqual(given, wanted);", 'return true;']] }, because: /a visitor used the moderator's door/ },
  ]);

  // ---- C14 ------------------------------------------------------------------------------------------------
  await run('C14', 'a world bans an agent: it stops for everyone who sent it, gets no pass, and cannot be allowed again; the visitors stay', async (faults) => {
    const { expect, verdict } = judge();
    let secret = null;
    let secretA = null;
    const demo = await open(faults, withModerator((config) => { secret = config.b.agents[0].secret; secretA = config.a.agents[0].secret; return config; }));
    try {
      const id = demo.agentIds[demo.b];
      const ada = await Visit.begin(demo.b, demo.page);
      await ada.enter(ADA);
      const agent = new Agent(demo.agent);
      await agent.send(await ada.allowAgent(id, MAY), 'user 1');
      await banIn(demo, { agent: id });
      const order = await agent.try('order');
      expect(order.status === 403, 'the banned agent still acts: ' + order.status);
      const again = await refusal(ada.allowAgent(id, MAY));
      expect(again && again.status === 403, 'the banned agent was allowed again');
      const own = await fetch(demo.b + 'oauth/token', { method: 'POST', body: new URLSearchParams({ grant_type: 'client_credentials', client_id: id, client_secret: secret }) });
      expect(own.status === 400, 'the banned agent got a pass of its own: ' + own.status);
      expect((await refusal(ada.world())) === null, 'the visitor was put out with the agent');
      // World A, where the agent is as itself and acts for nobody.
      const atA = demo.agentIds[demo.a];
      const { access_token: token } = await (await fetch(demo.a + 'oauth/token', { method: 'POST', body: new URLSearchParams({ grant_type: 'client_credentials', client_id: atA, client_secret: secretA }) })).json();
      const guest = await Visit.begin(demo.a, demo.page);
      const count = async () => (await guest.world()).users.active_user_count;
      const before = await count();
      const inA = await enterWorld(demo.a, { wallet: { pilot: 'agent', claims: { display_name: 'Agent' } }, token });
      const during = await count();
      await post(demo.a + 'door/bans', MODERATOR, { agent: atA, reason: 'too loud', by: 'the check', days: 1 });
      const after = await count();
      expect(inA.status === 201 && during === before + 1 && after === before, `the banned agent is still counted in world A (${before}, ${during}, ${after})`);
      return verdict(`order ${order.status}, a pass of its own ${own.status}, allowed again: ${again && again.message}; the visitor stays`);
    } finally { await demo.close(); }
  }, {}, [
    { name: 'B does not look at its bans of agents', impl: { door: [['Boolean(book.banOf(agentMark(name)))', 'false']] }, because: /allowed again; the banned agent got a pass of its own/ },
    { name: 'a banned agent stays where it is as itself, as before', impl: { door: [['    for (const { user } of people.filter((p) => p.subject === id || p.actor === id)) handshake.depart(user); // also where it is as itself\n', '']] }, because: /still counted in world A/ },
  ]);

  // ---- C15 ------------------------------------------------------------------------------------------------
  await run('C15', 'no list, log or file of a world holds an ID in any form that another world could match; after a restart the world still knows a visitor and still refuses a banned one', async (faults) => {
    const { expect, verdict } = judge();
    const records = makeTempDir('records');
    const change = withModerator((config) => { config.b.records = path.join(records, 'b'); return config; });
    const [ada, cyd] = [memoryKeys(), memoryKeys()];
    const keys = [];
    const filesIn = (dir) => fs.readdirSync(dir, { recursive: true, withFileTypes: true }).filter((f) => f.isFile()).map((f) => path.join(f.parentPath, f.name));
    let looked = 0;
    const look = async (demo) => {
      const { kept, printed } = await report(demo.processes[1]);
      const places = { memory: JSON.stringify(kept), 'printed text': printed.join('\n'), ...Object.fromEntries(filesIn(records).map((f) => [path.basename(f), fs.readFileSync(f, 'latin1')])) };
      looked = Object.keys(places).length;
      for (const { did, publicKey } of keys) {
        const raw = Buffer.from(publicKey);
        const half = raw.subarray(1, 49); // the part of an ES384 key that its did:key holds
        const plain = [did.slice('did:key:'.length), ...[raw, half].flatMap((v) => ['hex', 'base64', 'base64url'].map((form) => v.toString(form)))];
        const hashed = [did, raw].flatMap((v) => ['hex', 'base64', 'base64url'].map((form) => crypto.createHash('sha256').update(v).digest(form)));
        for (const [place, text] of Object.entries(places)) if ([...plain, ...hashed].some((form) => text.includes(form))) expect(false, `an ID is in the world's ${place}`);
      }
    };
    const first = await open(faults, change);
    try {
      const bob = await Visit.begin(first.b, first.page);
      await bob.enter(ADA);
      const known = await Visit.begin(first.b, first.page, { visit: 'lasting', keys: cyd });
      const rude = await Visit.begin(first.b, first.page, { visit: 'lasting', keys: ada });
      await rude.enter(ADA);
      await new Agent(first.agent).send(await rude.allowAgent(first.agentIds[first.b], MAY), 'user 1');
      await banIn(first, { visit: rude.subject });
      keys.push(...[bob, known, rude].map((v) => v.key));
      await look(first);
    } finally { await first.close(); }
    const again = await open(faults, (config) => { const changed = change(config); changed.b.visits.newcomers = false; return changed; });
    try {
      await look(again);
      const kept = await refusal(Visit.begin(again.b, again.page, { visit: 'lasting', keys: ada }));
      expect(kept && kept.answer.reason === 'shouting at the market', 'the ban does not hold after a restart');
      const back = await Visit.begin(again.b, again.page, { visit: 'lasting', keys: cyd }).catch(() => ({}));
      expect(back.knownSince === today(), 'the world does not know its visitor after a restart');
      const fresh = await refusal(Visit.begin(again.b, again.page, { visit: 'lasting', keys: memoryKeys() }));
      expect(fresh && /no new visitors/.test(fresh.message), 'a world closed to newcomers let one in');
    } finally { await again.close(); }
    const lost = path.join(records, 'lost');
    const opensWithOnly = (name) => {
      fs.mkdirSync(lost);
      fs.copyFileSync(path.join(records, 'b', name), path.join(lost, name));
      try { loadMutant(BOOK, faults.book || []).createKnownVisitors({ dir: lost }); return true; } catch (error) { return false; } finally { fs.rmSync(lost, { recursive: true }); }
    };
    expect(!opensWithOnly('visitors.json'), 'a world that lost its secret, and so its bans, opens anyway');
    expect(!opensWithOnly('secret'), 'a world that lost its lists opens as if it had no bans');
    const modes = filesIn(records).map((f) => (fs.statSync(f).mode & 0o777).toString(8));
    expect(same(modes, ['600', '600']), 'the files can be read by others: ' + modes);
    return verdict(`${keys.length} IDs looked for in ${looked} places, in 13 forms each: none; after the restart the banned visitor is refused, the known one is known, and newcomers are refused when the world is closed to them`);
  }, {}, [
    { name: 'B keeps the ID itself', impl: { book: [["crypto.createHmac('sha256', secret).update(String(id)).digest('base64url')", 'String(id)']] }, because: /an ID is in the world's memory.*an ID is in the world's visitors\.json/ },
    { name: 'B keeps a plain hash, the same in every world', impl: { book: [["crypto.createHmac('sha256', secret)", "crypto.createHash('sha256')"]] }, because: /an ID is in the world's visitors\.json/ },
    { name: 'B prints who came', impl: { door: [['    const mark = book.markOf(proved.subject);\n    const banned = book.banOf(mark);\n    if (banned)', '    console.log(proved.subject);\n    const mark = book.markOf(proved.subject);\n    const banned = book.banOf(mark);\n    if (banned)']] }, because: /an ID is in the world's printed text/ },
    { name: 'B forgets its bans when it stops', impl: { book: [['bans = kept.bans;', '']] }, because: /the ban does not hold after a restart/ },
    { name: 'B makes a new secret when it starts', impl: { book: [['const secret = dir ? keptSecret(dir) : crypto.randomBytes(32);', 'if (dir) keptSecret(dir);\n    const secret = crypto.randomBytes(32);']] }, because: /the ban does not hold after a restart; the world does not know its visitor/ },
    { name: 'B opens although it lost its secret', impl: { book: [["if (!fs.existsSync(file) && fs.existsSync(path.join(dir, 'visitors.json'))) throw", 'if (false) throw']] }, because: /opens anyway/ },
    { name: 'B opens although it lost its lists', impl: { book: [["if (fs.existsSync(file) && !fs.existsSync(path.join(dir, 'visitors.json'))) throw", 'if (false) throw']] }, because: /opens as if it had no bans/ },
    { name: 'B lets newcomers in when it is closed to them', impl: { door: [['if (!config.visits.newcomers && !known_since) return', 'if (false) return']] }, because: /closed to newcomers let one in/ },
  ]);

  // ---- C16 ------------------------------------------------------------------------------------------------
  await run('C16', 'a visitor who clears the key is let in as new; the world drops the old ID from its known visitors, the ban on it stays, and the guide says so', async (faults) => {
    const { expect, verdict } = judge();
    const demo = await open(faults, withModerator());
    try {
      const real = memoryKeys();
      const keys = faults.keepsKey ? { ...real, forget: async () => {} } : real;
      const ada = await Visit.begin(demo.b, demo.page, { visit: 'lasting', keys });
      const made = await banIn(demo, { visit: ada.subject });
      const answer = await forgetMe(demo.b, keys);
      expect(answer && answer.was_known === true && answer.banned_until === made.json.until, 'the world\'s answer: ' + JSON.stringify(answer));
      const { kept: { door: { book } } } = await report(demo.processes[1]);
      expect(book.known.length === 0, 'the world still lists the visitor as known');
      const holds = (await json(demo.b + 'door/bans', MODERATOR)).json.bans.length;
      expect(holds === 1 && await refusal(Visit.begin(demo.b, demo.page, { visit: 'lasting', keyWith: () => ada.key })), 'the ban on the old ID did not stay');
      const back = await Visit.begin(demo.b, demo.page, { visit: 'lasting', keys }).catch((error) => ({ refused: error.message }));
      expect(!back.refused && back.knownSince === null && back.key.did !== ada.key.did, 'the visitor who cleared the key was not let in as new: ' + back.refused);
      for (const guide of ['README.md', 'RUN-WORLD-B.md']) expect(/recognizes a key, not a person/.test(fs.readFileSync(path.join(__dirname, guide), 'utf8').replace(/\s+/g, ' ')), guide + ' does not say what a ban cannot do');
      return verdict('the key is gone, the world dropped its record, the old ID is still banned, and the same person was let in with a new ID that the world does not know');
    } finally { await demo.close(); }
  }, {}, [
    { name: 'the visitor\'s side does not delete the key', impl: { keepsKey: true }, because: /was not let in as new/ },
    { name: 'forgetting a visitor also lifts the ban', impl: { book: [['const had = known.delete(mark);', 'const had = known.delete(mark);\n        bans = bans.filter((b) => b.mark !== mark);']] }, because: /the ban on the old ID did not stay/ },
    { name: 'the world only says that it forgot', impl: { book: [['const had = known.delete(mark);', 'const had = known.has(mark);']] }, because: /still lists the visitor as known/ },
  ]);

  // ---- C17 ------------------------------------------------------------------------------------------------
  await run('C17', 'a world forgets a known visitor after 90 days away and a visit after 30; a ban ends on its day and never lasts more than a year; strangers cannot push a known visitor out', async ({ edits }) => {
    const { expect, verdict } = judge();
    const { createKnownVisitors } = loadMutant(BOOK, edits || []);
    let clock = Date.parse('2027-01-01T12:00:00Z');
    const book = createKnownVisitors({ now: () => clock, most: { known: 2, visits: 3, bans: 9 } });
    const other = createKnownVisitors({ now: () => clock });
    const pass = (days) => { clock += days * DAY_MS; book.sweep(); };
    expect(book.markOf('x') === book.markOf('x') && book.markOf('x') !== other.markOf('x'), 'two worlds give one ID the same mark');
    book.began('v1', 'ada');
    for (const mark of ['bob', 'cyd']) book.began('v-' + mark, mark);
    expect(book.knownSince('ada') === '2027-01-01' && book.knownSince('cyd') === null, 'a full list let a stranger push someone out');
    pass(29);
    expect(book.markOfVisit('v1') === 'ada', 'a visit was dropped too soon');
    pass(2);
    expect(book.markOfVisit('v1') === undefined, 'a visit is kept longer than 30 days');
    pass(58);
    book.began('v2', 'ada');
    pass(89);
    expect(book.knownSince('ada') === '2027-01-01' && book.knownSince('bob') === null, 'known visitors do not end 90 days after the last visit');
    pass(2);
    expect(book.knownSince('ada') === null && !book.kept().known.length, 'a visitor away for 91 days is still known');
    const long = book.ban({ mark: 'eve', reason: 'r', by: 'b', days: 9999 });
    expect(Date.parse(long.until) - clock === 365 * DAY_MS, 'a ban lasts more than a year');
    book.ban({ mark: 'eve', reason: 'r2', by: 'b', days: 10 });
    expect(book.bans().length === 1 && book.banOf('eve').reason === 'r2', 'a new ban does not replace the old one');
    pass(9);
    expect(book.banOf('eve'), 'a ban ended too soon');
    pass(2);
    expect(book.banOf('eve') === null && !book.kept().bans.length, 'a ban did not end');
    const { number } = book.ban({ mark: 'eve', reason: 'r', by: 'b', days: 10 });
    expect(book.lift(number) && book.banOf('eve') === null && !('mark' in long), 'a ban could not be lifted, or an answer shows a mark');
    // Strangers and the lists.
    const crowd = createKnownVisitors({ now: () => clock });
    let taken = 0;
    for (let i = 0; i < 230; i += 1) taken += crowd.began('c' + i, 'stranger ' + i, '192.0.2.1');
    expect(taken === 200 && crowd.began('d', 'somebody else', '192.0.2.2') === true, `one address put ${taken} strangers on the list in a day`);
    const small = createKnownVisitors({ now: () => clock, most: { known: 2, visits: 4, bans: 9 } });
    small.began('r1', 'regular', 'x');
    small.began('o1', 'came once', 'x');
    clock += DAY_MS;
    small.began('r2', 'regular', 'x');
    expect(small.began('n1', 'new', 'x') === false && small.knownSince('came once'), 'a full list pushed out somebody who came yesterday, or did not say that it is full');
    clock += 8 * DAY_MS;
    expect(small.began('n2', 'new', 'x') === true && small.knownSince('regular') && small.knownSince('came once') === null, 'a full list has no place for a newcomer after somebody came once, a week ago');
    // A list full of people who came on two days: they make room too, and before somebody who came on three.
    clock += DAY_MS;
    small.began('r3', 'regular', 'x');
    small.began('n3', 'new', 'x');
    clock += 8 * DAY_MS;
    expect(small.began('n4', 'newer', 'x') === true && small.knownSince('regular') && small.knownSince('new') === null, 'strangers who came on two days hold the list for ever, or push out who came more often');
    // Somebody who misbehaved comes back again and again: the first visit can still be banned.
    const one = createKnownVisitors({ now: () => clock });
    let begun = 0;
    for (let i = 0; i < 60; i += 1) if (one.mayBegin('rude', '192.0.2.1')) { one.began('rude ' + i, 'rude', '192.0.2.1'); begun += 1; }
    expect(one.markOfVisit('rude 0') === 'rude', 'a visitor pushed out the visit to ban');
    expect(begun === 50 && one.mayBegin('polite', '192.0.2.1'), `one ID began ${begun} lasting visits in a day, or others had to wait for it`);
    clock += DAY_MS;
    expect(one.mayBegin('rude', '192.0.2.1'), 'the next day does not begin at nothing');
    for (let i = 0; i < 9; i += 1) small.began('once ' + i, null, 'x');
    expect(small.markOfVisit('n4') === 'newer', 'one-time visits pushed out the record of a visitor who can still be banned');
    return verdict('90 days, 30 days, at most 365 days; two worlds, two marks; 200 new names a day from one address; a full list keeps whoever came back');
  }, {}, [
    { name: 'a visitor stays known for ever', impl: { edits: [['Date.parse(seen.last) + LIVES.known_days * DAY_MS >= now()', 'true']] }, because: /away for 91 days is still known/ },
    { name: 'a ban never ends', impl: { edits: [['Date.parse(ban.until) > now()', 'true']] }, because: /a ban did not end/ },
    { name: 'a ban lasts as long as anyone likes', impl: { edits: [['Math.min(days, LIVES.ban_days)', 'days']] }, because: /more than a year/ },
    { name: 'one address may fill the list, as before', impl: { edits: [["if (countOf('added', caller) >= LIVES.new_each_day) return false;", '']] }, because: /one address put 230 strangers/ },
    { name: 'a full list lets anybody push anybody out', impl: { edits: [['Date.parse(seen.last) + AWAY_DAYS * DAY_MS < now()', 'true']] }, because: /pushed out somebody who came yesterday|let a stranger push someone out/ },
    { name: 'whoever came on two days stays for ever, as before', impl: { edits: [['Date.parse(seen.last) + AWAY_DAYS * DAY_MS < now()', 'seen.first === seen.last && Date.parse(seen.last) + AWAY_DAYS * DAY_MS < now()']] }, because: /came on two days hold the list/ },
    { name: 'a visitor keeps only the last 20 visits, as before', impl: { edits: [["        if (mark) count('lasting', caller);", "        if (mark) count('lasting', caller);\n        const theirs = visits.filter((v) => mark && v.mark === mark);\n        if (theirs.length > 20) visits.splice(visits.indexOf(theirs[0]), 1);"]] }, because: /pushed out the visit to ban/ },
    { name: 'one ID may begin any number of lasting visits', impl: { edits: [['.length < LIVES.same_each_day', '.length < Infinity']] }, because: /one ID began 60 lasting visits/ },
    { name: 'the oldest visit goes first, whoever it was', impl: { edits: [['Math.max(0, visits.findIndex((v) => v.mark === null))', '0']] }, because: /one-time visits pushed out the record/ },
    { name: 'visits are kept', impl: { edits: [['visits = visits.filter((v) => Date.parse(v.at) >= oldest);', '']] }, because: /kept longer than 30 days/ },
  ]);
}

module.exports = { returningChecks };
