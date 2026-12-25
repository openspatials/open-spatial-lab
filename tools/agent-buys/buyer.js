'use strict';

/*
 * The agent of the agent-buys demo, in its own process. It makes a key for each errand, crosses from world A to world B
 * with the person's note, buys one thing with x402 and leaves. It is never told whose errand it is.
 *
 *   POST /errand                    a new errand: { id, agent_key, agent }
 *   POST /errand/{id}/go            { note, limit, wait?, careless?, quick? }: go and buy
 *   POST /errand/{id}/stop          stop, if this agent listens
 *   GET  /errand/{id}               where the agent is, and how it ended
 *   GET  /errand/{id}/shop-record   what the shop wrote down about this errand
 *
 * The rest shows that nothing depends on this agent's good will. `careless` makes it ignore the limit and the stop;
 * `wait` makes it stand in the shop until it is told to buy:
 *   POST /errand/{id}/buy           try to buy, whatever has happened since
 *   POST /errand/{id}/copy          a second agent, with its own name and secret at the shop, tries this errand's note, then
 *                                   the note with this agent's proof, then this agent's payment
 */

const crypto = require('crypto');
const http = require('http');
const { settings, crossOrigin, send, readJson, guard, serve } = require('../crossing-demo/common');
const { agentSteps } = require('../crossing-demo/agent-steps');

/** How often one errand may try to buy, or have its papers copied, by hand. */
const TRIES = 20;
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function main() {
  const config = settings();
  const { EXTENSION, PLAY, newKey, proveHolder, writePayment, toHeader, fromHeader } = await import('./errand.mjs');
  const me = await agentSteps(config);
  const thief = await agentSteps({ ...config, ...config.other });
  const errands = new Map();

  const mark = (errand, state, more = {}) => { errand.state = state; errand.steps.push({ at: Date.now(), state, ...more }); };
  const answerOf = ({ status, json, headers }) => ({ status, code: (json && json.code) || null, error: status === 200 ? null : (json && json.error) || `answered ${status}`, by: (json && json.by) || null, settled: fromHeader(headers.get('PAYMENT-RESPONSE') || '') });

  /** Ask for the price. */
  async function ask(errand) {
    const r = await me.ask(errand, 'POST', errand.buy, {});
    const required = r.status === 402 && fromHeader(r.headers.get('PAYMENT-REQUIRED') || '');
    return required ? { required } : { refused: answerOf(r) };
  }
  /** Pay one of the ways the shop accepts, if this agent knows it. */
  async function pay(errand, required) {
    const accepted = required.accepts.find((a) => Object.keys(PLAY).every((k) => a[k] === PLAY[k]));
    if (!accepted) return { status: 0, code: 'no_way_to_pay', error: 'The shop takes no play coins.' };
    const extension = (required.extensions || {})[EXTENSION];
    const message = {
      x402Version: 2, resource: required.resource, accepted,
      payload: await writePayment({ key: errand.key, errand: errand.errand, required: accepted, resource: required.resource.url }),
      ...(extension ? { extensions: { [EXTENSION]: { ...extension, info: { ...extension.info, errand: errand.errand } } } } : {}),
    };
    errand.payment = toHeader(message);
    let r;
    for (let tries = 0; tries < 3; tries++) { // if the bank's answer was lost, the same payment again: it pays once
      if (tries) await sleep(500);
      r = await me.ask(errand, 'POST', errand.buy, {}, { 'PAYMENT-SIGNATURE': errand.payment });
      if (r.status !== 502) break;
    }
    const answer = answerOf(r);
    if (r.status !== 200) return answer;
    const receipt = answer.settled.extensions['offer-receipt'].info.receipt;
    errand.bought = { goods: r.json.goods, price: Number(answer.settled.amount), transaction: answer.settled.transaction, receipt };
    return answer;
  }

  const leave = (errand) => (errand.user ? me.ask(errand, 'DELETE', errand.user).catch(() => null) : null);

  async function go(errand, { note, limit, wait, careless, quick }) {
    const pace = () => sleep(quick ? 0 : config.pace_ms);
    const halted = () => errand.stopped && !careless;
    const { iss, aud, exp, errand: thing } = JSON.parse(Buffer.from(String(note).split('.')[1], 'base64url').toString('utf8'));
    Object.assign(errand, { note, errand: iss, buy: thing.buy, ends: exp * 1000 });
    mark(errand, 'crossing');
    errand.base = await me.cross();
    await pace();
    if (halted()) return mark(errand, 'stopped');
    if (errand.base !== aud) return mark(errand, 'refused', { error: 'The door leads to another world.' });
    errand.proof = await proveHolder({ key: errand.key, note, shop: aud, agent: config.id });
    const own = { base: errand.base, token: await me.ownToken(errand.base) };
    const brought = await me.ask(own, 'POST', 'door/shop/errand', { note, proof: errand.proof });
    if (brought.status !== 201) return mark(errand, 'refused', answerOf(brought));
    errand.token = await me.tokenFor(errand.base, note);
    errand.user = (await me.enter(errand.base, errand.token, 'Errand agent', 'world B')).user;
    mark(errand, 'in_shop');
    if (wait) return null;
    await pace();
    if (halted()) return mark(errand, 'stopped');
    const { required, refused } = await ask(errand);
    if (refused) return mark(errand, 'refused', refused);
    const price = Number(required.accepts[0].amount);
    mark(errand, 'price', { price });
    await pace();
    if (halted()) return mark(errand, 'stopped');
    if (price > limit && !careless) { await leave(errand); return mark(errand, 'too_dear', { price }); }
    const answer = await pay(errand, required);
    if (answer.status !== 200) return mark(errand, errand.stopped ? 'stopped' : 'refused', answer);
    mark(errand, 'bought');
    if (!careless) await leave(errand);
    return null;
  }

  /** Try to buy, whatever has happened. */
  async function buyNow(errand) {
    const { required, refused } = await ask(errand);
    return refused || pay(errand, required);
  }

  async function copy(errand) {
    const own = { base: errand.base, token: await thief.ownToken(errand.base) };
    const key = await newKey();
    const bring = (proof) => thief.ask(own, 'POST', 'door/shop/errand', { note: errand.note, proof }).then(answerOf);
    return {
      note: await bring(await proveHolder({ key, note: errand.note, shop: errand.base, agent: config.other.id })),
      note_and_proof: await bring(errand.proof),
      ...(errand.payment ? { payment: answerOf(await thief.ask(own, 'POST', errand.buy, {}, { 'PAYMENT-SIGNATURE': errand.payment })) } : {}),
    };
  }

  async function route(req, res) {
    if (!crossOrigin(req, res, config.pages)) return send(res, 403, { error: 'this page may not send the agent' });
    if (req.method === 'OPTIONS') { res.writeHead(204); return res.end(); }
    // Each of these makes this agent ask the worlds, which count all its requests to its one address.
    if ((req.method === 'POST' || req.url.endsWith('/shop-record')) && !gate.work(req)) return send(res, 429, { error: 'too much for the agent from your address; wait a few seconds and try again' });
    if (req.method === 'POST' && req.url === '/errand') {
      const caller = gate.callerOf(req);
      if (!gate.room([...errands.values()], config.limits.errands, caller)) return send(res, 503, { error: 'the agent is busy; try again in a few minutes' });
      const key = await newKey();
      const errand = { id: crypto.randomBytes(12).toString('hex'), caller, key, until: Date.now() + 2 * config.limits.pass_s * 1000, state: 'waiting', steps: [] };
      errands.set(errand.id, errand);
      return send(res, 201, { id: errand.id, agent_key: key.did, agent: config.id });
    }
    const m = /^\/errand\/([0-9a-f]{24})(?:\/(go|stop|buy|copy|shop-record))?$/.exec(req.url);
    const errand = m && errands.get(m[1]);
    if (!errand) return send(res, 404, { error: 'no such errand' });
    if (req.method === 'GET' && !m[2]) return send(res, 200, { state: errand.state, steps: errand.steps, bought: errand.bought || null });
    if (req.method === 'GET' && m[2] === 'shop-record') {
      if (!errand.base) return send(res, 200, { lines: [] });
      const r = await me.ask({ base: errand.base, token: await me.ownToken(errand.base) }, 'GET', 'door/shop/errand/' + encodeURIComponent(errand.errand));
      return send(res, 200, r.status === 200 ? r.json : { lines: [] });
    }
    if (req.method !== 'POST') return send(res, 405, { error: 'not that way' });
    const body = await readJson(req);
    if (m[2] === 'go') {
      if (errand.state !== 'waiting') return send(res, 409, { error: 'this errand has begun' });
      go(errand, body).catch((e) => mark(errand, errand.stopped ? 'stopped' : errand.ends <= Date.now() ? 'too_late' : 'failed', { error: e.message }));
      return send(res, 202, { state: errand.state });
    }
    if (m[2] === 'stop') { errand.stopped = true; if (errand.state === 'in_shop') mark(errand, 'stopped'); return send(res, 200, { heard: true }); }
    if (!errand.token) return send(res, 409, { error: 'the agent is not in the shop' });
    if ((errand.tries = (errand.tries || 0) + 1) > TRIES) return send(res, 429, { error: 'this errand has tried often enough' });
    return send(res, 200, m[2] === 'buy' ? await buyNow(errand) : await copy(errand));
  }

  const server = http.createServer((req, res) => { route(req, res).catch((e) => send(res, e.status || 502, { error: e.message })); });
  const gate = guard(server, config);
  setInterval(() => { for (const [id, errand] of errands) if (errand.until < Date.now()) errands.delete(id); }, config.limits.sweep_s * 1000).unref();
  await serve(server, config.port, 'agent');
}

module.exports = { main };

if (require.main === module) main().catch((error) => { console.error(error); process.exit(1); });
