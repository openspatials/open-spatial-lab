'use strict';

/*
 * The agent-buys demo, checked on the real five processes (start.js), through the same code as the page (errand.mjs).
 *
 *   node tools/agent-buys/check.js [--port 17950] [--only R1,R2] [--browser [folder for pictures]]
 *
 *   A1  the agent crosses, buys one lantern within the limit and brings a receipt; the messages have x402's required parts
 *   A2  the shop knows that an account holder allowed this errand; an agent that made the errand up is turned away
 *   N1  nothing the shop receives, keeps, prints or writes to its files names the person
 *   N2  two errands of one person have nothing in common that errands of two persons lack
 *   N3  the shop cannot tell when a person opens her page or writes an errand: nothing reaches it before the agent does
 *   N4  a person's clock that is wrong does not show in what the shop gets
 *   R1  over the price    R2  after the time    R3  a second purchase    R4  a copied errand    R5  after a stop
 *   R6  someone who saw an errand's key cannot spoil the errand
 *   R7  a lost answer of the bank: the person pays once and still gets the lantern
 *   R8  a banned agent buys nothing, also when the ban comes while it pays, and it leaves
 *   R9  an errand ends when the bank says so, whatever time another note of the same key names
 *   R10 one caller cannot keep the agent so busy that nobody else is served
 *   N5  the shop's record of an errand holds only what belongs to it, and its log neither a secret from an address nor a stranger's flood
 *   B1  (--browser) a newcomer uses the page, on a wide and a narrow screen
 *   B2  (--browser) the page believes the bank, not the agent, about what was bought
 *
 * Each check also runs with planted faults. A fault must fail that check, for the reason named with it.
 */

const fs = require('fs');
const path = require('path');
const { pathToFileURL } = require('url');
const { ROOT, run, finish, line, editedSource, loadEsmMutant, staleEdit } = require('../arch-i1/lib');
const { agentSteps } = require('../crossing-demo/agent-steps');
const { start, OTHER } = require('./start');

const args = process.argv.slice(2);
const option = (name) => (args.includes(name) ? args[args.indexOf(name) + 1] || '' : null);
const PORT = Number(option('--port') || 17950);
const ONLY = option('--only') && option('--only').split(',');
const FILES = { auth: 'runtime/world-server/src/world-auth.js', shop: 'tools/agent-buys/shop.js', bank: 'tools/agent-buys/bank.js', buyer: 'tools/agent-buys/buyer.js', person: 'tools/agent-buys/errand.mjs', door: 'tools/crossing-demo/world.js' };
const SIGNING = '"../../web/signing/index.mjs"';
const PERSON = Object.freeze({ pilot: 'human', claims: Object.freeze({ display_name: 'Zephyrine Quill', avatar: 'ada', home_address: '4417 Larkspur Row' }) });
const NEIGHBOUR = Object.freeze({ pilot: 'human', claims: Object.freeze({ display_name: 'Barnaby Thistle', avatar: 'bob', home_address: '902 Mallow Court' }) });
const MODERATOR = 'a-moderator-secret-for-this-check-0123456789';
const COINS = 90731;
const LIMIT = 8461;
/** Long enough for an agent to get into the shop on a very busy computer. */
const LATE = 25;
const ENDS = ['bought', 'too_dear', 'too_late', 'stopped', 'refused', 'failed'];
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const claimsOf = (statement) => JSON.parse(Buffer.from(statement.split('.')[1], 'base64url').toString('utf8'));

/** The demo, real or with faults, and what a check needs around it. */
async function open(faults = {}, change = (config) => config) {
  for (const [name, edits] of Object.entries(faults)) if (FILES[name]) editedSource(FILES[name], edits);
  const lib = faults.person ? await loadEsmMutant(FILES.person, [[SIGNING, JSON.stringify(pathToFileURL(path.join(ROOT, 'web', 'signing', 'index.mjs')).href)], ...faults.person]) : await import('./errand.mjs');
  const { Visit } = await import('../crossing-demo/visitor.mjs');
  process.env.CROSSING_FAULTS = JSON.stringify({ ...(faults.auth ? { auth: faults.auth } : {}), ...(faults.shop ? { shop: faults.shop } : {}), ...(faults.door ? { door: faults.door } : {}) });
  process.env.AGENT_BUYS_FAULTS = JSON.stringify(faults);
  const world = path.join(__dirname, '..', 'crossing-demo', 'check-world.js');
  let demo;
  try {
    demo = await start(PORT, {
      scripts: { b: world, ...(faults.bank ? { bank: path.join(__dirname, 'check-bank.js') } : {}), ...(faults.buyer ? { agent: path.join(__dirname, 'check-buyer.js') } : {}) },
      change: (config) => { config.agent.pace_ms = 0; config.bank.coins = COINS; config.bank.look_s = 3600; for (const part of Object.values(config)) part.limits = { ...part.limits, sweep_s: 0.3 }; return change(config); },
    });
  } catch (error) { throw staleEdit('the demo did not start', error.message, 0); } finally { delete process.env.CROSSING_FAULTS; delete process.env.AGENT_BUYS_FAULTS; }

  const shop = (await (await fetch(demo.bank + 'shops')).json()).shops[0];
  const settle = async (errand, ready = () => false) => {
    for (const end = Date.now() + 60000; Date.now() < end; await sleep(60)) { const s = await errand.state(); if (ENDS.includes(s.state) || ready(s.state)) return s; }
    throw new Error('the errand timed out');
  };
  const api = {
    ...demo, lib, shop, settle,
    /** A person: they enter world A under their name, and have an account at the bank. */
    async person(who = PERSON) {
      const visit = await Visit.begin(demo.a, demo.page);
      await visit.enter(who);
      return { who, visit, account: await lib.Account.open(demo.bank, who.claims.display_name) };
    },
    send: (person, { limit = LIMIT, seconds = 120, key, ...orders } = {}) => lib.Errand.send({ account: person.account, agent: demo.agent, shop, limit, seconds, key, orders: { quick: true, ...orders } }),
    /** An agent in the shop, waiting. */
    async waiting(person, more = {}) { const errand = await api.send(person, { careless: true, wait: true, ...more }); const s = await settle(errand, (state) => state === 'in_shop'); if (s.state !== 'in_shop') throw new Error('the agent did not get in: ' + JSON.stringify(s.steps)); return errand; },
    book: () => { try { return fs.readFileSync(path.join(demo.folder, 'book.jsonl'), 'utf8').trim().split('\n').map(JSON.parse); } catch (e) { return []; } },
    report: () => new Promise((resolve) => { const { child } = demo.processes.b; child.once('message', resolve); child.send('report'); }),
    settleAt: async (payload) => (await fetch(demo.bank + 'settle', { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + demo.config.b.shop.secret }, body: JSON.stringify({ x402Version: 2, paymentPayload: payload, paymentRequirements: payload.accepted }) })).json(),
    async close() { await demo.close(); fs.rmSync(demo.folder, { recursive: true, force: true }); },
  };

  /** An agent written here, step by step, so that a check can do what no honest agent does. */
  api.byHand = async (person, { limit = LIMIT, seconds = 120, until = Math.floor(Date.now() / 1000) + seconds, agent = demo.config.agent.id, known = true, aud = demo.b } = {}) => {
    const { config } = demo;
    const steps = await agentSteps(agent === OTHER ? { ...config.agent, ...config.agent.other } : config.agent);
    const [key, agentKey] = [await lib.newKey(), await lib.newKey()];
    const note = await lib.writeNote({ key, agentKey: agentKey.did, shop: aud, buy: shop.sells[0].url, until });
    if (known && Number.isFinite(until)) await person.account.ask('errand', { note, limit });
    const own = { base: demo.b, token: await steps.ownToken(demo.b) };
    const proof = await lib.proveHolder({ key: agentKey, note, shop: demo.b, agent });
    const brought = await steps.ask(own, 'POST', 'door/shop/errand', { note, proof });
    const at = brought.status === 201 ? { base: demo.b, token: await steps.tokenFor(demo.b, note) } : null;
    const post = (payload) => steps.ask(at, 'POST', shop.sells[0].url, {}, payload ? { 'PAYMENT-SIGNATURE': lib.toHeader(payload) } : {});
    const payment = async (required) => ({ x402Version: 2, resource: required.resource, accepted: required.accepts[0], payload: await lib.writePayment({ key: agentKey, errand: key.did, required: required.accepts[0], resource: required.resource.url }) });
    const price = async () => lib.fromHeader((await post()).headers.get('PAYMENT-REQUIRED'));
    return { key, agentKey, note, brought, own, steps, post, payment, price };
  };
  return api;
}

/** Run one scenario on a fresh demo; it lists what is wrong. */
const scenario = (fn, change) => async ({ faults } = {}) => {
  const demo = await open(faults, change);
  const wrong = [];
  try {
    const detail = await fn(demo, (ok, text) => { if (!ok) wrong.push(text); });
    return { ok: !wrong.length, detail: wrong.join('; ') || detail };
  } catch (error) { return { ok: false, detail: [...wrong, 'a step failed: ' + error.message].join('; ') }; } finally { await demo.close(); }
};
const saysOf = (r) => `${r.code || r.status} by the ${r.by}`;

/** What x402 version 2 requires of its three messages (specification sections 5.1.2, 5.2.2, 5.3.2). */
function missing(name, message, types) {
  return Object.entries(types).filter(([k, type]) => { const v = k.split('.').reduce((at, part) => (at == null ? at : at[part]), message); return type === 'array' ? !Array.isArray(v) : typeof v !== type; }).map(([k]) => `${name}.${k}`);
}
const TERMS = { scheme: 'string', network: 'string', amount: 'string', asset: 'string', payTo: 'string', maxTimeoutSeconds: 'number' };
const under = (prefix, types) => Object.fromEntries(Object.entries(types).map(([k, v]) => [prefix + k, v]));

/** A bank whose first answer about a payment is lost on the way, after the coins have moved. */
const LOST = ["'POST /settle': async (req) => settle(shopOf(req), await readJson(req)),", "'POST /settle': async (req) => { const answer = await settle(shopOf(req), await readJson(req)); if (!main.lost) { main.lost = true; req.socket.destroy(); } return answer; },"];

const checks = {
  A1: scenario(async (demo, expect) => {
    const ada = await demo.person();
    const before = (await demo.report()).kept.present;
    const errand = await demo.send(ada);
    const end = await demo.settle(errand);
    expect(same(end.steps.map((s) => s.state), ['crossing', 'in_shop', 'price', 'bought']), 'the agent did not cross, ask, pay and buy: ' + JSON.stringify(end.steps));
    const receipt = end.bought && await errand.receiptHolds(end.bought.receipt);
    expect(receipt, 'the receipt is not the shop\'s own');
    const [head, , signature] = end.bought.receipt.signature.split('.');
    expect(await errand.receiptHolds({ signature: `${head}.${Buffer.from(JSON.stringify({ ...receipt, issuedAt: 1 })).toString('base64url')}.${signature}` }) === null, 'a changed receipt still holds');
    const { coins, aside, lines } = await ada.account.look();
    expect(coins === COINS - 12 && aside === 0 && lines.length === 2 && lines[1].transaction === receipt.transaction, `the bank took ${COINS - coins} coins and keeps ${aside} aside`);
    const book = demo.book();
    expect(book.length === 1 && book[0].price === 12 && book[0].paid_from === errand.key.did, 'the shop\'s book does not show the one sale');
    for (let i = 0; i < 40 && (await demo.report()).kept.present !== before; i++) await sleep(50);
    expect((await demo.report()).kept.present === before, 'the agent is still in world B');
    const hand = await demo.byHand(ada);
    const first = await hand.post();
    const required = demo.lib.fromHeader(first.headers.get('PAYMENT-REQUIRED'));
    const payload = await hand.payment(required);
    const paid = await hand.post(payload);
    const response = demo.lib.fromHeader(paid.headers.get('PAYMENT-RESPONSE'));
    const lacks = [
      ...missing('PaymentRequired', required, { x402Version: 'number', 'resource.url': 'string', accepts: 'array', ...under('accepts.0.', TERMS) }),
      ...missing('PaymentPayload', payload, { x402Version: 'number', payload: 'object', ...under('accepted.', TERMS) }),
      ...missing('SettlementResponse', response, { success: 'boolean', transaction: 'string', network: 'string' }),
    ];
    expect(first.status === 402 && paid.status === 200 && !lacks.length, `x402: ${first.status}, then ${paid.status}; missing: ${lacks.join(', ') || 'nothing'}`);
    if (!lacks.length) {
      fs.mkdirSync(path.join(ROOT, 'diagnostics'), { recursive: true });
      fs.writeFileSync(path.join(ROOT, 'diagnostics', 'agent-buys-x402.json'), JSON.stringify({ required, payload, response }, null, 2) + '\n');
    }
    return `crossed, asked, paid 12 of at most ${LIMIT}; ${COINS} coins became ${COINS} - 12; the receipt holds and a changed one does not; the agent left; 402, then 200, with every required x402 field`;
  }),

  A2: scenario(async (demo, expect) => {
    const ada = await demo.person();
    const real = await demo.byHand(ada);
    expect(real.brought.status === 201, 'a real errand was turned away: ' + JSON.stringify(real.brought.json));
    const told = claimsOf(real.note);
    expect(same(Object.keys(told).sort(), ['aud', 'cnf', 'errand', 'exp', 'iat', 'iss', 'jti', 'sub']) && same(told.errand, { buy: demo.shop.sells[0].url, count: 1 }), 'the note says more than it should: ' + JSON.stringify(told));
    const line = fs.readFileSync(path.join(demo.folder, 'requests.jsonl'), 'utf8').split('\n').find((l) => l.includes('"bank_says"'));
    expect(/An account holder of this bank allowed this errand/.test(line || ''), 'the shop did not write down that someone allowed it');
    const invented = await demo.byHand(ada, { known: false });
    expect(invented.brought.status === 403 && invented.brought.json.code === 'errand_unknown', 'an errand the agent made up was let in: ' + JSON.stringify(invented.brought.json));
    const without = await real.steps.ask(real.own, 'POST', demo.shop.sells[0].url, {});
    expect(without.status === 403 && without.json.code === 'no_errand', 'the shop sold to an agent with no errand: ' + without.status);
    const page = await fetch(demo.b + 'door/shop', { headers: { Origin: demo.page.slice(0, -1) } });
    expect(page.status === 403, 'the shop answers pages');
    const broken = await real.steps.ask(real.own, 'GET', 'door/shop/errand/%E0%A4%A');
    expect(broken.status === 404 && broken.json.code === 'errand_unknown', `a name with a broken escape: ${broken.status}`);
    const odd = { toString: 1 };
    for (const [what, token, route, body] of [['a stop that is no text', false, 'stop', { stop: odd }], ['a note that is no text', true, 'errand', { note: odd, proof: 1 }], ['a note inside a list', true, 'errand', { note: [real.note], proof: odd }]]) {
      const r = await real.steps.ask(token ? real.own : { base: demo.b }, 'POST', 'door/shop/' + route, body);
      expect(r.status === 400, `${what}: ${r.status}`);
    }
    const endless = await demo.byHand(ada, { until: odd });
    expect(endless.brought.status === 400 && endless.brought.json.code === 'errand_unreadable', `a note whose end is no time: ${endless.brought.status}`);
    return 'the bank confirmed the errand and named nobody; an errand made up by the agent: errand_unknown; no errand: no_errand; a page: refused';
  }),

  N1: scenario(async (demo, expect) => {
    const ada = await demo.person();
    const bought = await demo.send(ada, { whom: ada.who.claims.display_name });
    expect((await demo.settle(bought)).state === 'bought', 'nothing was bought');
    const stopped = await demo.waiting(ada);
    await stopped.stop();
    await stopped.tell('buy');
    await demo.settle(await demo.send(ada, { limit: 5, careless: true }));
    const report = await demo.report();
    const files = fs.readdirSync(demo.folder, { recursive: true, withFileTypes: true }).filter((f) => f.isFile()).map((f) => [f.name, fs.readFileSync(path.join(f.parentPath, f.name), 'latin1')]);
    const places = { ...Object.fromEntries(files), 'what world B received': JSON.stringify(report.received), 'what world B keeps': JSON.stringify(report.kept), 'what world B printed': JSON.stringify(report.printed) };
    const { id, token } = ada.account;
    const secret = { 'her first name': 'Zephyrine', 'her last name': 'Quill', 'her address': 'Larkspur', 'her account': id, 'her account\'s key': token, 'her limit': String(LIMIT), 'her coins': String(COINS), 'her coins after': String(COINS - 12), 'her name in world A': ada.visit.subject, 'her pass in world A': ada.visit.token.split('.')[2], 'her page': demo.page };
    let size = 0;
    for (const [place, text] of Object.entries(places)) {
      const all = demo.lib.unfold(text);
      size += all.length;
      for (const [what, value] of Object.entries(secret)) expect(!all.includes(value), `${what} is in ${place}`);
    }
    const requests = places['requests.jsonl'] || '';
    expect(demo.lib.unfold(requests).includes(bought.key.did) && places['book.jsonl'] && report.received.length > 10, 'the search did not look at the shop\'s real files');
    return `searched ${files.length} files (${files.map(([name]) => name).join(', ')}), ${report.received.length} requests and all that world B keeps and prints, ${size} characters with what is inside tokens and headers, for ${Object.keys(secret).length} things that name or describe the person: none found`;
  }),

  N2: async (impl) => {
    const demo = await open(impl.faults);
    try {
      const people = new Map([[PERSON, await demo.person(PERSON)], [NEIGHBOUR, await demo.person(NEIGHBOUR)]]);
      const key = impl.oneKey ? await demo.lib.newKey() : undefined;
      const seen = [];
      let read = new Set(); let got = (await demo.report()).received.length;
      for (const who of [PERSON, NEIGHBOUR, PERSON]) {
        const end = await demo.settle(await demo.send(people.get(who), { key: who === PERSON ? key : undefined }));
        if (end.state !== 'bought') throw new Error('nothing was bought: ' + JSON.stringify(end.steps.at(-1)));
        await sleep(200);
        const lines = ['book.jsonl', 'requests.jsonl'].flatMap((f) => fs.readFileSync(path.join(demo.folder, f), 'utf8').split('\n'));
        const { received } = await demo.report();
        seen.push(wordsOf(demo.lib.unfold(lines.filter((l) => !read.has(l)).join('\n') + JSON.stringify(received.slice(got)))));
        read = new Set(lines); got = received.length;
      }
      const [first, neighbour, again] = seen;
      const everyone = [...first].filter((w) => neighbour.has(w));
      const only = [...first].filter((w) => again.has(w) && !neighbour.has(w));
      return { ok: !only.length && everyone.length > 20, detail: only.length ? `in common only because it is one person: ${only.slice(0, 6).join(', ')}` : `one person, a neighbour, then the same person again: ${everyone.length} words are in the errands of both people; the person's own two errands share none beyond those` };
    } finally { await demo.close(); }
  },

  N3: scenario(async (demo, expect) => {
    const arrived = async () => (await demo.report()).received.map((r) => `${r.method} ${r.url}`);
    await demo.person(NEIGHBOUR);
    await sleep(500);
    const before = (await arrived()).length;
    const ada = await demo.person();
    await fetch(demo.bank + 'shops');
    const [key, agentKey] = [await demo.lib.newKey(), await demo.lib.newKey()];
    const note = await demo.lib.writeNote({ key, agentKey: agentKey.did, shop: demo.b, buy: demo.shop.sells[0].url, until: Math.floor(Date.now() / 1000) + 60 });
    await ada.account.ask('errand', { note, limit: LIMIT });
    await sleep(500);
    const told = (await arrived()).slice(before);
    expect(!told.length, `before any agent came, the shop's world got ${told.length} requests because a person acted: ${told.join(', ')}`);
    return 'a person opened her page, asked for the shops and wrote an errand: the shop\'s world got no request';
  }),

  N4: scenario(async (demo, expect) => {
    const real = Date.now;
    const WRONG = 300;
    Date.now = () => real() + WRONG * 1000; // the person's side runs in this process; the bank, the agent and the shop do not
    try {
      const ada = await demo.person();
      const errand = await demo.waiting(ada, { seconds: 120 });
      const about = Math.floor(real() / 1000);
      await errand.stop();
      const { received } = await demo.report();
      const stop = claimsOf(JSON.parse(received.find((r) => r.url === '/door/shop/stop').body).stop);
      const note = claimsOf(errand.note);
      const off = { 'the note was written': note.iat - about, 'the errand ends': note.exp - 120 - about, 'the stop was written': stop.iat - about };
      for (const [what, by] of Object.entries(off)) expect(Math.abs(by) < WRONG / 2, `the person's clock is ${WRONG} s wrong, and the shop sees it in when ${what}: ${by} s off`);
      return `a clock ${WRONG} s wrong: every time the shop gets is the bank's`;
    } finally { Date.now = real; }
  }),

  R1: scenario(async (demo, expect) => {
    const ada = await demo.person();
    const greedy = await demo.send(ada, { limit: 11, careless: true });
    const end = (await demo.settle(greedy)).steps.at(-1);
    expect(end.code === 'errand_over_limit' && end.by === 'bank' && !demo.book().length, 'an agent paid 12 with a limit of 11: ' + JSON.stringify(end));
    const honest = (await demo.settle(await demo.send(ada, { limit: 11 }))).steps.at(-1);
    expect(honest.state === 'too_dear', 'an honest agent did not turn back: ' + JSON.stringify(honest));
    expect((await demo.settle(await demo.send(ada, { limit: 12 }))).state === 'bought', 'a limit of exactly 12 was refused');
    return `limit 11, price 12: ${saysOf(end)}; an honest agent turned back by itself; limit 12: bought`;
  }),

  R2: scenario(async (demo, expect) => {
    const ada = await demo.person();
    const slow = await demo.waiting(ada, { seconds: LATE });
    const hand = await demo.byHand(ada, { seconds: LATE });
    const payload = await hand.payment(await hand.price());
    payload.payload = await demo.lib.writePayment({ key: hand.agentKey, errand: hand.key.did, required: { ...payload.accepted, maxTimeoutSeconds: 600 }, resource: payload.resource.url });
    const over = Math.max(slow.until, claimsOf(hand.note).exp) * 1000 + 1300; // both errands, by the clock the bank reads: a timer can run ahead of it
    while (Date.now() < over) await sleep(100);
    const late = await slow.tell('buy');
    expect(late.code === 'errand_ended' && late.by === 'shop', 'the shop did not refuse after the time: ' + JSON.stringify(late));
    const alone = await demo.settleAt(payload);
    expect(alone.success === false && alone.errorReason === 'errand_ended', 'the bank paid after the time: ' + JSON.stringify(alone));
    expect(!demo.book().length, 'something was sold');
    const { coins, aside } = await ada.account.look();
    expect(alone.success || (coins === COINS && aside === 0), `the coins set aside did not come back: ${coins}, ${aside} aside`);
    return `an agent in the shop after the time: ${saysOf(late)}; the bank asked alone: ${alone.errorReason}; the coins came back`;
  }),

  R3: scenario(async (demo, expect) => {
    const ada = await demo.person();
    const errand = await demo.send(ada, { careless: true });
    await demo.settle(errand);
    const again = await errand.tell('buy');
    expect(again.code === 'errand_spent' && again.by === 'bank' && demo.book().length === 1, 'a second lantern was sold: ' + JSON.stringify(again));
    const hand = await demo.byHand(ada);
    const required = await hand.price();
    const two = [await hand.payment(required), await hand.payment(required)];
    const answers = await Promise.all(two.map((p) => hand.post(p)));
    expect(same(answers.map((r) => r.status).sort(), [200, 402]) && demo.book().length === 2, `two payments at once: ${answers.map((r) => r.status)}, ${demo.book().length - 1} sold`);
    const won = answers.findIndex((r) => r.status === 200);
    const repeat = await hand.post(two[won]);
    expect(repeat.status === 200 && same(repeat.json, answers[won].json) && demo.book().length === 2, 'the same payment sent again did not get the same answer: ' + repeat.status);
    const rewritten = await hand.post({ ...two[won], again: true });
    expect(rewritten.status === 200 && same(rewritten.json, answers[won].json) && demo.book().length === 2, `one payment, written in another way, sold another lantern: ${rewritten.status}, ${demo.book().length - 1} sold`);
    const sold = demo.book().length;
    const twin = await demo.byHand(ada);
    const once = await twin.payment(await twin.price());
    const both = await Promise.all([twin.post(once), twin.post(once)]);
    expect(both.every((r) => r.status === 200) && same(both[0].json, both[1].json) && demo.book().length === sold + 1, `one payment sent twice at once: ${both.map((r) => r.status)}, ${demo.book().length - sold} sold`);
    return `a second purchase: ${saysOf(again)}; two payments at once: one sold; the same payment again, written in another way, or twice at once: the same lantern, nothing more sold`;
  }),

  R4: scenario(async (demo, expect) => {
    const ada = await demo.person();
    const errand = await demo.waiting(ada);
    const copies = await errand.tell('copy');
    await errand.tell('buy');
    copies.payment = (await errand.tell('copy')).payment;
    for (const [what, r] of Object.entries(copies)) expect(r.status === 403 && r.by === 'shop', `another agent with a copy of the ${what.replaceAll('_', ' ')} was not refused: ${JSON.stringify(r)}`);
    expect(same([copies.note.code, copies.note_and_proof.code, copies.payment.code], ['errand_not_yours', 'errand_not_yours', 'no_errand']), 'refused for another reason: ' + JSON.stringify(copies));
    const sold = demo.book().length;
    const mine = await demo.byHand(ada);
    const caught = await mine.payment(await mine.price());
    const bob = await demo.person(NEIGHBOUR);
    const thief = await demo.byHand(bob, { agent: OTHER });
    const swapped = await thief.post(caught);
    expect(swapped.status === 403 && swapped.json.code === 'payment_other_errand' && demo.book().length === sold, 'an agent on another errand used this payment: ' + JSON.stringify(swapped.json));
    const elsewhere = await demo.byHand(ada, { aud: demo.a, known: false });
    expect(elsewhere.brought.status === 403 && elsewhere.brought.json.code === 'errand_elsewhere', 'an errand for world A was taken in world B: ' + JSON.stringify(elsewhere.brought.json));
    return `another agent with the note: ${copies.note.code}; with note and proof: ${copies.note_and_proof.code}; with the payment: ${copies.payment.code}; on an errand of its own with this payment: ${swapped.json.code}; an errand for world A: errand_elsewhere`;
  }),

  R5: scenario(async (demo, expect) => {
    const ada = await demo.person();
    const before = (await demo.report()).kept.present;
    const errand = await demo.waiting(ada);
    expect((await demo.report()).kept.present === before + 1, 'the agent was not in world B');
    const other = await demo.person(NEIGHBOUR);
    const stop = await demo.lib.writeStop({ key: errand.key, shop: demo.b });
    expect(await other.account.ask('errand/stop', { stop }).then(() => false, (e) => e.status === 404), 'another person stopped this errand');
    const began = Date.now();
    const told = await errand.stop();
    const took = Date.now() - began;
    const { coins, aside } = await ada.account.look();
    expect(told.stopped && coins === COINS && aside === 0, `the coins did not come back: ${coins}, ${aside} aside`);
    expect(told.shop_told && (await demo.report()).kept.present === before, 'the agent is still in world B after the stop');
    const after = await errand.tell('buy');
    expect(after.code === 'errand_stopped' && after.by === 'shop', 'the shop did not refuse after the stop: ' + JSON.stringify(after));
    const hand = await demo.byHand(ada);
    const payload = await hand.payment(await hand.price());
    await ada.account.ask('errand/stop', { stop: await demo.lib.writeStop({ key: hand.key, shop: demo.b }) });
    const alone = await demo.settleAt(payload);
    expect(alone.success === false && alone.errorReason === 'errand_stopped', 'the bank paid after the stop: ' + JSON.stringify(alone));
    const early = await demo.send(ada, { careless: true });
    await early.stop();
    const door = await demo.settle(early);
    expect(door.steps.at(-1).code === 'errand_stopped', 'an errand stopped on the way: ' + JSON.stringify(door.steps.at(-1)));
    expect(!demo.book().length, 'something was sold');
    return `the agent was out of world B and the coins were back ${took} ms after the press; then ${saysOf(after)}; the bank asked alone: ${alone.errorReason}; stopped on the way: ${door.steps.at(-1).code}; another person cannot stop it`;
  }),

  R6: scenario(async (demo, expect) => {
    const ada = await demo.person();
    const { config } = demo;
    const steps = await agentSteps(config.agent);
    const [key, agentKey] = [await demo.lib.newKey(), await demo.lib.newKey()];
    const note = await demo.lib.writeNote({ key, agentKey: agentKey.did, shop: demo.b, buy: demo.shop.sells[0].url, until: Math.floor(Date.now() / 1000) + 120 });
    await ada.account.ask('errand', { note, limit: LIMIT });
    const own = { base: demo.b, token: await steps.ownToken(demo.b) };
    const brought = await steps.ask(own, 'POST', 'door/shop/errand', { note, proof: await demo.lib.proveHolder({ key: agentKey, note, shop: demo.b, agent: config.agent.id }) });
    const { Visit } = await import('../crossing-demo/visitor.mjs');
    const guest = await Visit.begin(demo.b, demo.page);
    const at = { base: demo.b, token: guest.token };
    const named = await steps.ask(at, 'POST', 'door/agent', { key: demo.lib.keyHex(key.did), agent: config.agent.id, may: ['read'] });
    expect(named.status === 404, `a guest let the agent in without an errand: ${named.status}`);
    const ended = await steps.ask(at, 'DELETE', 'door/agent');
    const token = await steps.tokenFor(demo.b, note).catch((error) => error);
    expect(brought.status === 201 && typeof token === 'string', `a guest who saw the errand's key ended it (${named.status}, ${ended.status}): ${token.message}`);
    return `a guest named the errand's key as their own (${named.status}) and withdrew it (${ended.status}); the agent still got in`;
  }),

  R7: async ({ faults = {} } = {}) => scenario(async (demo, expect) => {
    const ada = await demo.person();
    const end = await demo.settle(await demo.send(ada));
    const { coins, aside } = await ada.account.look();
    const sold = demo.book().length;
    expect(end.state === 'bought' && sold === 1, `the bank took ${COINS - coins} coins, the shop sold ${sold} and the agent says ${end.state}: ${JSON.stringify(end.steps.at(-1))}`);
    expect(coins === COINS - 12 && aside === 0, `the bank took ${COINS - coins} coins and keeps ${aside} aside`);
    return 'the bank\'s first answer was lost after it had moved the coins; the agent sent the same payment again: 12 coins, one lantern';
  })({ faults: { ...faults, bank: [LOST, ...(faults.bank || [])] } }),

  R8: async ({ faults = {} } = {}) => scenario(async (demo, expect) => {
    const ada = await demo.person();
    const people = async () => (await demo.report()).kept.present;
    const before = await people();
    await demo.waiting(ada);
    const [paid, slow] = [await demo.byHand(ada), await demo.byHand(ada)];
    const [first, second] = [await paid.payment(await paid.price()), await slow.payment(await slow.price())];
    const during = slow.post(second); // the bank takes a second to look at it
    await sleep(300);
    const ban = await fetch(demo.b + 'door/bans', { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + MODERATOR }, body: JSON.stringify({ agent: demo.config.agent.id, reason: 'shouting', by: 'the check', days: 1 }) });
    const caught = await during;
    const after = await paid.post(first);
    expect(ban.status === 201 && caught.status === 403 && after.status === 403, `a banned agent paid: ${caught.status} while the ban was made, ${after.status} after it`);
    const again = await paid.steps.ask(paid.own, 'POST', 'door/shop/errand', { note: paid.note, proof: await demo.lib.proveHolder({ key: paid.agentKey, note: paid.note, shop: demo.b, agent: demo.config.agent.id }) });
    expect(again.status === 403, `a banned agent brought an errand: ${again.status}`);
    const { coins, aside } = await ada.account.look();
    expect(!demo.book().length && coins + aside === COINS, `${demo.book().length} sold to a banned agent, ${COINS - coins - aside} coins gone`);
    expect(await people() === before, 'the banned agent is still in world B');
    return `a payment on its way: ${caught.json.code}; one after the ban: ${after.json.code}; nothing sold, no coin gone, nobody left in the shop`;
  }, (config) => { config.b.moderator = MODERATOR; return config; })({ faults: { ...faults, bank: [["'POST /verify': async (req) => verify(shopOf(req), await readJson(req)),", "'POST /verify': async (req) => { const answer = await verify(shopOf(req), await readJson(req)); await new Promise((resolve) => setTimeout(resolve, 1000)); return answer; },"], ...(faults.bank || [])] } }),

  R9: scenario(async (demo, expect) => {
    const ada = await demo.person();
    const now = Math.floor(Date.now() / 1000);
    const { config, lib } = demo;
    const steps = await agentSteps(config.agent);
    const own = { base: demo.b, token: await steps.ownToken(demo.b) };
    const show = async (until) => {
      const [key, agentKey] = [await lib.newKey(), await lib.newKey()];
      const write = (end) => lib.writeNote({ key, agentKey: agentKey.did, shop: demo.b, buy: demo.shop.sells[0].url, until: end });
      await ada.account.ask('errand', { note: await write(now + 60), limit: 20 });
      const note = await write(until);
      const answer = await steps.ask(own, 'POST', 'door/shop/errand', { note, proof: await lib.proveHolder({ key: agentKey, note, shop: demo.b, agent: config.agent.id }) });
      const ends = (await demo.report()).kept.grants.filter((g) => g.acting_for === key.did).map((g) => Date.parse(g.expires_at) / 1000 - now);
      return { status: answer.status, ends };
    };
    const [years, minutes] = [await show(now + 10 * 365 * 86400), await show(now + 600)];
    expect(years.status === 403, `a note for ten years was taken: ${years.status}`);
    expect(minutes.status === 201 && minutes.ends.length && minutes.ends.every((s) => s <= 60), `the bank knows of 60 seconds, the shop gave ${minutes.ends} (${minutes.status})`);
    return 'a second note for ten years: refused; one for ten minutes: the stay still ends after the 60 seconds the bank knows';
  }),

  R10: scenario(async (demo, expect) => {
    const answers = await Promise.all(Array.from({ length: 90 }, () => fetch(new URL('errand', demo.agent), { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' }).then((r) => r.status)));
    const refused = answers.filter((s) => s === 429).length;
    expect(refused >= 20, `90 errands at once from one address: ${refused} refused`);
    return `90 errands at once from one address: ${refused} refused`;
  }),

  N5: async ({ faults = {} } = {}) => scenario(async (demo, expect) => {
    const { Visit } = await import('../crossing-demo/visitor.mjs');
    const ada = await demo.person();
    const hand = await demo.byHand(ada);
    const forged = `x.${Buffer.from(JSON.stringify({ sub: hand.key.did, act: { sub: 'z' } })).toString('base64url')}.x`;
    const forge = () => fetch(demo.b + 'door/shop?access_token=SECRET-IN-ADDRESS', { headers: { Authorization: 'Bearer ' + forged, 'X-Made-Up': 'forged ' + 'y'.repeat(2000) } });
    await forge();
    for (let i = 0; i < 14; i += 1) await (await Visit.begin(demo.b, demo.page)).enter({ ...NEIGHBOUR, claims: { ...NEIGHBOUR.claims, preferences: { language: 'en' } } });
    for (let i = 0; i < 79; i += 1) await forge();
    const bought = await hand.post(await hand.payment(await hand.price()));
    const { json } = await hand.steps.ask(hand.own, 'GET', 'door/shop/errand/' + encodeURIComponent(hand.key.did));
    const lines = (json && json.lines) || [];
    expect(bought.status === 200 && lines.some((l) => l.sold), `the sale is not in the shop's record of the errand: ${lines.length} lines`);
    expect(!JSON.stringify(lines).includes('forged'), 'requests with a made-up token are in the record of the errand');
    const log = fs.readFileSync(path.join(demo.folder, 'requests.jsonl'), 'utf8');
    expect(!log.includes('SECRET-IN-ADDRESS'), 'the log holds a secret from an address');
    expect(!/y{600}/.test(log), 'the log holds a header at any length');
    const strangers = log.split('\n').filter((l) => l && JSON.parse(l).errand !== hand.key.did).join('\n').length;
    expect(strangers > 0 && strangers <= 6000 && log.includes('"asked_bank":"settle"'), `strangers filled ${strangers} characters of the log`);
    return `14 joins, and 80 requests in the errand's name: none in its record, ${strangers} characters in the log; the sale is in both`;
  })({ faults: { ...faults, shop: [['STRANGERS_SIZE = 2e6', 'STRANGERS_SIZE = 6000'], ...(faults.shop || [])] } }),
};

/** The words of a text without times and lengths. A long run, such as a signature, counts as one word. */
function wordsOf(text) {
  const plain = text.replace(/\d{4}-\d\d-\d\dT[\d:.]+Z/g, ' ').replace(/"content-length":"\d+"/g, ' ').replace(/\b1[789]\d{8}(\d{3})?\b/g, ' ');
  const long = /[A-Za-z0-9+/_=.-]{61,}/g;
  return new Set([...(plain.match(long) || []), ...plain.replace(long, ' ').split(/[^A-Za-z0-9_-]+/).filter((w) => w.length > 2)]);
}

const FAULTS = {
  A1: [
    { name: 'the bank takes the whole limit', faults: { bank: [['errand.account.coins -= paid;', 'errand.account.coins -= errand.limit;']] }, because: /the bank took 8461 coins/ },
    { name: 'the shop signs the receipt with a key nobody knows', faults: { shop: [['transaction: settled.transaction }, key);', 'transaction: settled.transaction }, await lib.newKey());']] }, because: /receipt is not the shop's own/ },
    { name: 'the shop does not say whom to pay', faults: { shop: [['accepts: [terms(item)]', 'accepts: [{ ...terms(item), payTo: undefined }]']] }, because: /payment does not match|did not cross, ask, pay and buy/ },
  ],
  A2: [
    { name: 'the shop reads a statement that is no text, as before', faults: { shop: [["const lib = await import('./errand.mjs');", "const real = await import('./errand.mjs');\n  const lib = { ...real, opened: (kind, statement, did) => real.opened(kind, String(statement), did) };"]] }, because: /a stop that is no text: 500; a note that is no text: 500/ },
    { name: 'the shop does arithmetic with any end of a note, as before', faults: { shop: [[' || !Number.isFinite(claims.exp)', '']] }, because: /a note whose end is no time: 500/ },
    { name: 'a broken escape in a name is an error of the shop, as before', faults: { shop: [['try { name = decodeURIComponent(', 'try { throw null; } catch (e) { name = decodeURIComponent('], [' } catch (e) { /* a broken escape names no errand */ }', ' }']] }, because: /a name with a broken escape: 500/ },
    { name: 'the shop does not ask the bank', faults: { shop: [['    if (!answer.known) throw failure(403, answer.reason);\n', '']] }, because: /an errand the agent made up was let in/ },
  ],
  N1: [
    { name: 'the note carries the person\'s account', faults: { person: [['iss: key.did, sub: key.did, aud: shop, iat: now, exp: until, jti: random(),', 'iss: key.did, sub: key.did, aud: shop, iat: now, exp: until, jti: globalThis.agentBuysAccount || random(),'], ['constructor(bank, opened) { Object.assign(this, { bank, ...opened }); }', 'constructor(bank, opened) { Object.assign(this, { bank, ...opened }); globalThis.agentBuysAccount = opened.id; }']] }, because: /her account is in requests\.jsonl/ },
    { name: 'the bank says who', faults: { bank: [["state === 'open' ? { known: true, until: errand.until", "state === 'open' ? { known: true, until: errand.until, holder: errand.account.holder"]] }, because: /her first name is in requests\.jsonl/ },
    { name: 'the bank tells the shop the limit', faults: { bank: [['{ isValid: true, ...payer }', '{ isValid: true, limit: errand.limit, ...payer }']] }, because: /her limit is in requests\.jsonl/ },
    { name: 'the person tells the agent who she is, and the agent passes it on', faults: { buyer: [['{ note, limit, wait, careless, quick }', '{ note, limit, wait, careless, quick, whom }'], ["errand.token, 'Errand agent', 'world B'", "errand.token, 'Errand agent for ' + whom, 'world B'"]] }, because: /her first name is in requests\.jsonl.*what world B received/ },
  ],
  N2: [
    { name: 'the person uses one key for every errand', impl: { oneKey: true }, because: /one person: .*z6Mk|exists already/ },
    { name: 'the bank gives the shop a customer number', impl: { faults: { bank: [["state === 'open' ? { known: true, until: errand.until", "state === 'open' ? { known: true, until: errand.until, customer: crypto.createHash('sha256').update(errand.account.id).digest('hex').slice(0, 20)"]] } }, because: /one person: [0-9a-f]{20}/ },
  ],
  N3: [
    { name: 'the bank asks the shop when a person asks the bank', faults: { bank: [["    return shops.get(base);\n", "    return { base, ...await (await fetch(new URL('door/shop', base))).json() };\n"]] }, because: /the shop's world got 2 requests because a person acted/ },
  ],
  N4: [
    { name: 'the person writes her own time in the note', faults: { person: [['return Date.now() + this.ahead;', 'return Date.now();']] }, because: /the shop sees it in when the note was written: (2|3)\d\d s off/ },
  ],
  R1: [
    { name: 'the bank does not look at the limit', faults: { bank: [["    if (Number(authorization.value) > errand.limit) return 'errand_over_limit';\n", '']] }, because: /paid 12 with a limit of 11/ },
  ],
  R2: [
    { name: 'the shop does not look at the clock', faults: { auth: [["        if (!(Number.isFinite(claims.exp) && now() / 1000 < claims.exp)) return { ok : false, reason : 'the token has expired' };\n", '']], shop: [['const expires_at = new Date(ends * 1000).toISOString();', 'const expires_at = new Date(ends * 1000 + 6e5).toISOString();'], ['        if (errand.until * 1000 < now && errand.grants.length) end(errand);\n', '']] }, because: /the shop did not refuse after the time: .*"by":"bank"/ },
    { name: 'the bank does not look at the clock', faults: { bank: [["(errand.state === 'open' && errand.until * 1000 <= now() ? 'ended' : errand.state)", 'errand.state']] }, because: /the bank paid after the time/ },
  ],
  R3: [
    { name: 'the bank forgets that an errand has paid', faults: { bank: [["    free(errand, 'spent');\n", "    free(errand, 'open');\n    errand.account.coins -= errand.limit;\n    errand.account.aside += errand.limit;\n"]] }, because: /a second lantern was sold/ },
    { name: 'the bank does not decide again when it settles', faults: { bank: [['const problem = judged.problem || problemWith(errand, authorization, body.paymentRequirements, shop); // no wait from here on', 'const problem = null;']] }, because: /two payments at once: 200,200/ },
    { name: 'the shop sells again when the bank says yes to the same payment again', faults: { shop: [["    if (errand.sale) return handOver(res, errand.sale); // the bank says yes to the same payment again: it still buys one thing\n", '']] }, because: /one payment, written in another way, sold another lantern/ },
  ],
  R4: [
    { name: 'the shop does not ask for proof that the errand is this agent\'s', faults: { shop: [["    if (!shown || shown.agent !== agent || shown.aud !== resource || shown.note !== note.split('.')[2]) throw failure(403, 'errand_not_yours');\n", '']] }, because: /with a copy of the note was not refused/ },
    { name: 'the shop does not look at whose proof it is', faults: { shop: [['shown.agent !== agent || ', '']] }, because: /with a copy of the note and proof was not refused/ },
    { name: 'the shop takes any errand\'s payment', faults: { shop: [["    if (authorization.from !== errand.key) throw failure(403, 'payment_other_errand');\n", '']] }, because: /an agent on another errand used this payment/ },
    { name: 'the shop does not look at which world an errand is for', faults: { shop: [["    if (claims.aud !== resource) throw failure(403, 'errand_elsewhere');\n", '']] }, because: /an errand for world A was taken/ },
  ],
  R5: [
    { name: 'the bank does not end the errand', faults: { bank: [["    if (errand.state === 'open') free(errand, 'stopped');\n", '']] }, because: /the coins did not come back.*the bank paid after the stop/ },
    { name: 'the bank does not tell the shop', faults: { bank: [['shop_told: await tellShop(errand)', 'shop_told: (errand.told = true)']] }, because: /still in world B after the stop.*the shop did not refuse after the stop: .*"by":"bank"/ },
    { name: 'the shop ignores the stop', faults: { shop: [['if (errand) { errand.stopped = true; end(errand);', 'if (errand) {']] }, because: /still in world B after the stop/ },
  ],
  R6: [
    { name: 'the shop\'s world lets a guest send in the agent, as other worlds do', faults: { door: [["    if (route === 'agent' && shop) return send(res, 404, { error: 'agents come to this world with an errand, at its shop' });\n", '']] }, because: /a guest let the agent in without an errand: 201/ },
  ],
  R7: [
    { name: 'the bank does not know a payment again', faults: { bank: [["    errand.paid = { signature: body.paymentPayload.payload.signature, answer };\n", '']] }, because: /the bank took 12 coins, the shop sold 0 and the agent says refused/ },
  ],
  R8: [
    { name: 'the shop does not hear of a ban, as before', faults: { shop: [['.some(barred)) throw', '.some(() => false)) throw'], ['  const endAgent = (agent) => {', '  const endAgent = (agent) => { if (agent) return;'], ['if (barred(agent)) throw', 'if (false) throw']] }, because: /a banned agent paid: 200 while the ban was made, 200 after it/ },
    { name: 'the shop does not look again after the bank answered', faults: { shop: [['    await errandOf(req); // while', '    // while']] }, because: /a banned agent paid: 200 while the ban was made, 403/ },
  ],
  R9: [
    { name: 'the shop takes any end from the note, as before', faults: { shop: [["    if (claims.exp > Date.now() / 1000 + limits.pass_s + CLOCKS_APART_S) throw failure(403, 'errand_too_long');\n", '']] }, because: /a note for ten years was taken: 201/ },
    { name: 'the shop does not take the bank\'s end', faults: { shop: [['Number.isFinite(answer.until) ? answer.until : claims.exp', 'claims.exp']] }, because: /the bank knows of 60 seconds, the shop gave (59\d|60\d)/ },
  ],
  R10: [
    { name: 'the agent serves one caller without end, as before', faults: { buyer: [['&& !gate.work(req)) return', '&& false) return']] }, because: /90 errands at once from one address: 0 refused/ },
  ],
  N5: [
    { name: 'the shop believes the name in any token, as before', faults: { shop: [['const read = token ? await auth.verifyToken(token[1]).catch(() => null) : null;', "const read = token ? { claims: JSON.parse(Buffer.from(token[1].split('.')[1], 'base64url').toString('utf8')) } : null;"]] }, because: /made-up token are in the record/ },
    { name: 'the shop writes down whole addresses, as before', faults: { shop: [["req.url.split('?')[0]", 'req.url']] }, because: /a secret from an address/ },
    { name: 'the shop writes lines of any length, as before', faults: { shop: [['value.length > LONGEST ?', 'false ?']] }, because: /a header at any length/ },
    { name: 'strangers can fill the log, as before', faults: { shop: [['!(stranger && strangers > STRANGERS_SIZE) && ', '']] }, because: /strangers filled \d{5}/ },
    { name: 'visitors who join do not count as strangers, as before', faults: { shop: [["const stranger = name === 'requests' &&", 'const stranger = Boolean(line.request) &&']] }, because: /strangers filled/ },
  ],
};

const TITLES = {
  A1: 'the agent crosses, buys one lantern within the limit and brings the shop\'s receipt, with x402\'s messages',
  A2: 'the shop knows that someone allowed this errand; an agent that made one up is turned away',
  N1: 'nothing the shop receives, keeps, prints or writes to its files names the person',
  N2: 'the shop cannot tell that two errands are one person\'s',
  N3: 'the shop cannot tell when a person opens her page or writes an errand',
  N4: 'a person\'s wrong clock does not show in what the shop gets',
  R1: 'refused: over the price limit',
  R2: 'refused: after the time, by the shop and by the bank alone',
  R3: 'refused: a second purchase, also when two payments arrive at once',
  R4: 'refused: a copied errand, a copied payment, and an errand for another world',
  R5: 'refused: after the person stopped it; the agent leaves and the coins come back',
  R6: 'someone who saw an errand\'s key cannot spoil the errand',
  R7: 'a lost answer of the bank: the person pays once and still gets the lantern',
  R8: 'a banned agent buys nothing, also when the ban comes while it pays, and it leaves the shop',
  R9: 'an errand ends when the bank says so, whatever another note of the same key says',
  R10: 'one caller cannot keep the agent so busy that nobody else is served',
  N5: 'the shop\'s record of an errand holds only what belongs to it; its log holds no secret from an address and no flood',
};

async function main() {
  line('An agent buys something in another world without showing who it acts for');
  for (const [id, check] of Object.entries(checks)) if (!ONLY || ONLY.includes(id)) await run(id, TITLES[id], check, {}, FAULTS[id].map(({ name, faults, impl, because }) => ({ name, because, impl: impl || { faults } })));
  if (args.includes('--browser')) await require('./check-browser').browserCheck({ open, run, folder: option('--browser') || null });
  finish('agent-buys.json', 'an agent buys something');
  process.exit(process.exitCode || 0);
}

main().catch((error) => { console.error(error); process.exit(1); });
