'use strict';

/*
 * The shop in world B of the agent-buys demo: a part of the world's door (tools/crossing-demo/world.js), below
 * {base}door/shop. It sells to agents on an errand and refuses browsers.
 *
 *   GET  {base}door/shop                 where to pay and what is sold, without prices
 *   POST {base}door/shop/errand          { note, proof }, with the agent's own token: may this agent come in for this
 *                                        errand? The shop asks the bank whether an account holder allowed it. The agent
 *                                        then swaps the note for a token of its own at oauth/token (RFC 8693).
 *   GET  {base}door/shop/errand/{key}    what this shop wrote down about an errand, for the agent that brought it
 *   POST {base}door/shop/buy/{item}      with that token: x402 version 2 over HTTP. 402 and the price, then a paid request
 *   POST {base}door/shop/stop            { stop }: a stop signed by the errand's key ends the agent's stay
 *
 * The shop keeps two files in its folder, as a shop would: book.jsonl, one line for each sale, and requests.jsonl, one line
 * for each request it answers, each answer of the bank and each visitor who joins. A token is written down as what it says, never as itself.
 */

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { send, readJson } = require('../crossing-demo/common');

const FILE_SIZE = 5e6;
/** Of that, for lines that belong to no errand this shop let in: strangers cannot fill the file, so what the shop does for errands still fits. */
const STRANGERS_SIZE = 2e6;
const LINES = 60;
const LONGEST = 500;
const CLOCKS_APART_S = 30;
const failure = (status, code, message) => Object.assign(new Error(message || code), { status, code });

async function openShop({ config, auth, barred, gate, depart, resource }) {
  const { shop, limits } = config;
  const lib = await import('./errand.mjs');
  const { PLAY, EXTENSION, KINDS, REASONS } = lib;
  const key = await lib.newKey();
  const errands = new Map();
  const stops = new Map();
  const items = new Map(shop.items.map((item) => [item.id, { ...item, url: resource + 'door/shop/buy/' + item.id }]));
  fs.mkdirSync(shop.folder, { recursive: true });

  const pathOf = (name) => path.join(shop.folder, name + '.jsonl');
  const files = Object.fromEntries(['book', 'requests'].map((name) => [name, fs.existsSync(pathOf(name)) ? fs.statSync(pathOf(name)).size : 0]));
  let strangers = files.requests; // whose the lines from before a restart are, nobody knows
  const short = (_, value) => (typeof value === 'string' && value.length > LONGEST ? value.slice(0, LONGEST) + '...' : value);
  function write(name, line) {
    const said = JSON.stringify({ at: new Date().toISOString(), ...line }, short) + '\n';
    const stranger = name === 'requests' && !errands.has(line.errand);
    if (stranger) strangers += said.length;
    const fits = !(stranger && strangers > STRANGERS_SIZE) && files[name] + said.length < FILE_SIZE;
    if (fits) files[name] += said.length;
    if (fits) fs.appendFileSync(pathOf(name), said);
    const errand = errands.get(line.errand);
    // Requests cannot push out what the shop itself did for an errand: the bank's answers, the sale, the stop.
    const kind = line.request ? 'asked' : 'done';
    if (errand && (errand[kind] += 1) <= LINES) errand.lines.push(JSON.parse(said));
  }

  /** Whose token a request carries, or null. Only a token of this world counts: anybody can write another errand's name in one. */
  async function sender(req) {
    const token = /^Bearer ([^ ]+)$/.exec(req.headers.authorization || '');
    const read = token ? await auth.verifyToken(token[1]).catch(() => null) : null;
    return read && read.claims ? read.claims : null;
  }
  /** Every request to this world goes in the log, with its headers. A question mark and what follows stay out: that can hold a secret. */
  async function saw(req) {
    const { authorization, ...headers } = req.headers;
    const [request, address] = [req.method + ' ' + req.url.split('?')[0], gate().callerOf(req)];
    const token = await sender(req);
    write('requests', { errand: token && token.act ? token.sub : undefined, request, address, headers, ...(token ? { token } : authorization ? { signed_in: authorization.split(' ')[0] } : {}) });
  }
  /** A visitor who joins: what they sent, written down once the world has said whose User it is. */
  const joins = new Map();
  const joined = (body, user) => { joins.set(user, { claims: body && body.manifest && body.manifest.claims, pointer: body && body.manifest && body.manifest.subject, pilot: body && body.pilot }); };
  const owns = (user, subject) => { write('requests', { errand: errands.has(subject) ? subject : undefined, joined: joins.get(user) }); joins.delete(user); };

  /** Ask the bank. What it answers is written down too: it is something this shop knows. */
  async function bank(pathname, errand, body) {
    const r = await fetch(new URL(pathname, shop.bank), { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + shop.secret }, body: JSON.stringify(body), signal: AbortSignal.timeout(5000) }).catch(() => null);
    if (!r || !r.ok) throw failure(502, 'bank_silent', 'The bank does not answer.');
    const answer = await r.json();
    write('requests', { errand, asked_bank: pathname, bank_answered: answer });
    return answer;
  }

  const verified = async (req) => { const m = /^Bearer ([^ ]+)$/.exec(req.headers.authorization || ''); if (!m) return { ok: false, reason: 'this needs a token of this world' };
    const token = await auth.verifyToken(m[1]);
    // A token outlives a ban by minutes, so every step asks again.
    if (token.ok && [token.claims.sub, ...token.actors.map((a) => a.sub)].some(barred)) throw failure(403, 'agent_banned');
    return token;
  };
  async function agentOf(req) {
    const token = await verified(req);
    if (!token.ok || token.actors.length) throw failure(401, 'not_an_agent', 'This needs the agent\'s own token.');
    return token.claims.sub;
  }

  /** The errand behind a request, if its token and the shop's own records still allow it. */
  async function errandOf(req) {
    const token = await verified(req);
    const errand = token.claims && errands.get(token.claims.sub);
    if (!token.ok) throw failure(401, /expired/.test(token.reason) ? 'errand_ended' : 'no_errand', /expired/.test(token.reason) ? null : 'No errand: ' + token.reason + '.');
    if (!errand || token.actors.length !== 1) throw failure(403, 'no_errand', 'This shop sells only to an agent on an errand.');
    if (errand.stopped) throw failure(403, 'errand_stopped');
    if (!auth.grants.holdsFor(token.actors[0].sub, { sub: errand.key, iss: errand.key }, 'enter', 'world')) throw failure(403, 'errand_ended');
    return errand;
  }

  function end(errand) {
    for (const id of errand.grants.splice(0)) auth.grants.withdraw(id);
    auth.trust.withdraw(errand.key);
    depart(errand.key);
  }

  async function bring(req) {
    const agent = await agentOf(req);
    const { note, proof } = await readJson(req);
    const claims = await lib.opened(KINDS.note, note);
    if (!claims || !claims.cnf || !claims.errand || !Number.isFinite(claims.exp) || claims.sub !== claims.iss) throw failure(400, 'errand_unreadable', 'The note is not signed by the key it names.');
    if (claims.aud !== resource) throw failure(403, 'errand_elsewhere');
    if (!(claims.exp * 1000 > Date.now())) throw failure(403, 'errand_ended');
    if (claims.exp > Date.now() / 1000 + limits.pass_s + CLOCKS_APART_S) throw failure(403, 'errand_too_long');
    const shown = await lib.opened(KINDS.proof, proof, claims.cnf.kid);
    if (!shown || shown.agent !== agent || shown.aud !== resource || shown.note !== note.split('.')[2]) throw failure(403, 'errand_not_yours');
    if (![...items.values()].some((item) => item.url === claims.errand.buy)) throw failure(404, 'errand_other_item');
    const answer = await bank('errand/known', claims.iss, { errand: claims.iss });
    if (!answer.known) throw failure(403, answer.reason);
    if (stops.has(claims.iss)) throw failure(403, 'errand_stopped');
    if (barred(agent)) throw failure(403, 'agent_banned'); // while the bank was asked
    // The note shown here can be another one than the bank was given: the earlier end holds.
    const ends = Math.min(claims.exp, Number.isFinite(answer.until) ? answer.until : claims.exp);
    if (!errands.has(claims.iss)) {
      const expires_at = new Date(ends * 1000).toISOString();
      auth.trust.add({ issuer: claims.iss, public_key: lib.keyHex(claims.iss) });
      const grants = ['read', 'enter'].map((scope) => auth.grants.add({ subject: agent, scope, resource: 'world', expires_at, acting_for: claims.iss, subject_issuer: claims.iss }).id);
      errands.set(claims.iss, { key: claims.iss, agent, buy: claims.errand.buy, until: ends, grants, lines: [], asked: 0, done: 0, sale: null, stopped: false });
      write('requests', { errand: claims.iss, brought_by: agent, note: claims, bank_says: 'An account holder of this bank allowed this errand. The bank does not say who.' });
    }
    return { errand: claims.iss, agent };
  }

  /** What this shop asks for one item, in x402's words. */
  const terms = (item) => ({ ...PLAY, amount: String(item.price), payTo: key.did, maxTimeoutSeconds: 60 });
  const priceTag = (item, error) => ({
    x402Version: 2,
    error,
    resource: { url: item.url, description: item.label, mimeType: 'application/json', serviceName: 'Lantern stall' },
    accepts: [terms(item)],
    extensions: { [EXTENSION]: { info: { required: true, bring: resource + 'door/shop/errand' }, schema: { $schema: 'https://json-schema.org/draft/2020-12/schema', type: 'object', properties: { required: { type: 'boolean' }, bring: { type: 'string' }, errand: { type: 'string' } }, required: ['required', 'bring'] } } },
  });
  const same = (a, b) => Object.keys(b).every((k) => a && a[k] === b[k]);

  async function buy(req, res, item) {
    const errand = await errandOf(req);
    if (!item || errand.buy !== item.url) throw failure(403, 'errand_other_item');
    const unpaid = (code, settled) => {
      write('requests', { errand: errand.key, asked: item.price, refused: code });
      res.setHeader('PAYMENT-REQUIRED', lib.toHeader(priceTag(item, code)));
      if (settled) res.setHeader('PAYMENT-RESPONSE', lib.toHeader(settled));
      return send(res, 402, { error: REASONS[code] || code, code, by: 'bank' });
    };
    const header = req.headers['payment-signature'];
    if (!header) return unpaid('PAYMENT-SIGNATURE header is required');
    if (errand.sale && errand.sale.header === header) return handOver(res, errand.sale); // the first answer was lost
    const payload = lib.fromHeader(header);
    const authorization = payload && payload.payload && payload.payload.authorization;
    if (!authorization || payload.x402Version !== 2) throw failure(400, 'invalid_payload', 'The payment cannot be read.');
    if (authorization.from !== errand.key) throw failure(403, 'payment_other_errand');
    if (!same(payload.accepted, terms(item))) return unpaid('payment_wrong_terms');
    const question = { x402Version: 2, paymentPayload: payload, paymentRequirements: terms(item) };
    const { isValid, invalidReason } = await bank('verify', errand.key, question);
    if (!isValid) return unpaid(invalidReason);
    await errandOf(req); // while the bank was asked, the errand may have been stopped or the agent banned
    const goods = { item: item.id, label: item.label, serial: crypto.randomBytes(6).toString('hex') };
    const settled = await bank('settle', errand.key, question);
    if (!settled.success) return unpaid(settled.errorReason, settled);
    const receipt = await lib.signed(KINDS.receipt, { version: 1, network: PLAY.network, resourceUrl: item.url, payer: errand.key, issuedAt: Math.floor(Date.now() / 1000), transaction: settled.transaction }, key);
    if (errand.sale) return handOver(res, errand.sale); // the bank says yes to the same payment again: it still buys one thing
    errand.sale = { header, goods, settled: { ...settled, extensions: { 'offer-receipt': { info: { receipt: { format: 'jws', signature: receipt } } } } } };
    write('book', { errand: errand.key, sold: goods, price: item.price, paid_from: errand.key, bought_by: errand.agent, transaction: settled.transaction });
    return handOver(res, errand.sale);
  }
  function handOver(res, sale) {
    res.setHeader('PAYMENT-RESPONSE', lib.toHeader(sale.settled));
    return send(res, 200, { goods: sale.goods });
  }

  async function stop(req) {
    const claims = await lib.opened(KINDS.stop, (await readJson(req)).stop);
    if (!claims || claims.aud !== resource) throw failure(400, 'stop_unreadable', 'The stop is not signed by an errand of this shop.');
    if (stops.size < limits.passes.all) stops.set(claims.iss, Date.now() + limits.pass_s * 1000);
    const errand = errands.get(claims.iss);
    if (errand) { errand.stopped = true; end(errand); write('requests', { errand: errand.key, stopped: 'The key of this errand signed a stop.' }); }
    return { stopped: Boolean(errand) };
  }

  async function answer(req, res, route) {
    res.setHeader('Vary', 'Origin');
    if (req.headers.origin) throw failure(403, 'no_browsers', 'This shop sells to agents, not to pages.');
    if (req.method === 'GET' && route === '') return send(res, 200, { pay_to: key.did, sells: [...items.values()].map(({ id, label, url }) => ({ id, label, url })) });
    if (req.method === 'POST' && route === 'errand') return send(res, 201, await bring(req));
    if (req.method === 'POST' && route === 'stop') return send(res, 200, await stop(req));
    if (req.method === 'POST' && route.startsWith('buy/')) return buy(req, res, items.get(route.slice('buy/'.length)));
    if (req.method === 'GET' && route.startsWith('errand/')) {
      const agent = await agentOf(req);
      let name = null;
      try { name = decodeURIComponent(route.slice('errand/'.length)); } catch (e) { /* a broken escape names no errand */ }
      const errand = errands.get(name);
      if (!errand || errand.agent !== agent) throw failure(404, 'errand_unknown', 'This shop has no such errand from you.');
      return send(res, 200, { lines: errand.lines });
    }
    throw failure(404, 'not_here', 'The shop does not offer that.');
  }

  /** A ban of an agent ends every errand it is on. The bank gives the coins back when the errand's time is over. */
  const endAgent = (agent) => { for (const errand of errands.values()) if (errand.agent === agent) { errand.stopped = true; end(errand); write('requests', { errand: errand.key, stopped: 'This world banned the agent.' }); } };
  /** When an errand's stay in this world ends (ms), or null when the shop knows of none that holds. */
  const endOf = (subject) => { const errand = errands.get(subject); return errand && !errand.stopped ? errand.until * 1000 : null; };

  return {
    saw,
    joined,
    owns,
    endOf,
    endAgent,
    route: (req, res, route) => answer(req, res, route).catch(async (e) => {
      const token = await sender(req);
      if (e.code) write('requests', { errand: token && token.act ? token.sub : undefined, refused: e.code });
      send(res, e.status || 500, { error: REASONS[e.code] || e.message, code: e.code, by: e.code === 'bank_silent' ? 'bank' : 'shop' });
    }),
    /** Let go of what ended a pass's life ago. */
    sweep(now) {
      for (const errand of [...errands.values()]) {
        if (errand.until * 1000 < now && errand.grants.length) end(errand);
        if ((errand.until + limits.pass_s) * 1000 < now) errands.delete(errand.key);
      }
      joins.clear();
      for (const [k, until] of stops) if (until < now) stops.delete(k);
    },
  };
}

module.exports = { openShop };
