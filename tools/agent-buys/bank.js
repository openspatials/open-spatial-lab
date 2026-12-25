'use strict';

/*
 * The play bank of the agent-buys demo, in its own process. The coins are made up and gone when it stops.
 *
 * The person's side (only from the demo's page):
 *   POST /account        { holder }        a new account with some coins. The bank knows its holder.
 *   GET  /account                          coins, coins set aside, and a statement. Both answers say the bank's time
 *   GET  /shops                            the shops that take this bank's coins, and what they sell
 *   POST /errand         { note, limit }   set `limit` coins aside for the errand in the note. The bank keeps the limit
 *                                          to itself.
 *   POST /errand/stop    { stop }          end an errand, free its coins and pass the signed stop to the shop
 *
 * The shop's side (x402 calls this a facilitator; the shop shows its own secret):
 *   GET  /supported, POST /verify, POST /settle   as in x402 version 2, section 7
 *   POST /errand/known   { errand }        whether an account holder here allowed this errand and it is still open. It
 *                                          does not say who. x402 has no such question.
 *
 * An errand pays once. The bank decides again when it settles, after its last wait, so of two payments one is refused. The
 * same payment sent again gets the same answer and moves no coins, so a lost answer does not cost the person her goods.
 */

const crypto = require('crypto');
const http = require('http');
const { settings, crossOrigin, send, readJson, guard, serve } = require('../crossing-demo/common');

const failure = (status, message) => Object.assign(new Error(message), { status });
const bearer = (req) => (/^Bearer ([^ ]+)$/.exec(req.headers.authorization || '') || [])[1] || null;

async function main() {
  const config = settings();
  const { limits } = config;
  const { PLAY, KINDS, REASONS, opened, paymentSignedBy } = await import('./errand.mjs');
  const accounts = new Map();
  const errands = new Map();
  const now = () => Date.now();

  /**
   * What the shops sell and where to pay them, read on the bank's own clock (`look_s`). If the bank asked when a person
   * opens her page or writes an errand, each question would tell the shop that somebody just did.
   */
  const shops = new Map();
  async function lookAtShops() {
    for (const { base } of config.shops) {
      const shop = await fetch(new URL('door/shop', base), { signal: AbortSignal.timeout(5000) }).then((r) => (r.ok ? r.json() : null)).catch(() => null);
      if (shop) shops.set(base, { base, ...shop });
    }
    setTimeout(lookAtShops, shops.size < config.shops.length ? 200 : config.look_s * 1000).unref();
  }
  const shopAt = async (base) => {
    if (!config.shops.some((s) => s.base === base)) throw failure(400, 'this bank does not know that shop');
    for (let i = 0; i < 100 && !shops.has(base); i++) await new Promise((resolve) => setTimeout(resolve, 100));
    if (!shops.has(base)) throw failure(502, 'the shop does not answer');
    return shops.get(base);
  };

  function holderOf(req) {
    const token = bearer(req);
    const account = token && [...accounts.values()].find((a) => a.token === token);
    if (!account) throw failure(401, 'this needs your own account');
    return account;
  }
  function shopOf(req) {
    const secret = crypto.createHash('sha256').update(bearer(req) || '').digest();
    const shop = config.shops.find((s) => crypto.timingSafeEqual(secret, crypto.createHash('sha256').update(s.secret).digest()));
    if (!shop) throw failure(401, 'this is for shops');
    return shop;
  }
  const write = (account, what, coins, more = {}) => account.lines.push({ at: new Date(now()).toISOString(), what, coins, ...more });
  const stateOf = (errand) => (errand.state === 'open' && errand.until * 1000 <= now() ? 'ended' : errand.state);

  /** End an open errand and give back what was set aside. */
  function free(errand, state) {
    errand.state = state;
    errand.account.aside -= errand.limit;
    errand.account.coins += errand.limit;
  }

  async function open(account, { note, limit }) {
    const claims = await opened(KINDS.note, note);
    if (!claims || !claims.errand || !claims.cnf) throw failure(400, 'the note is not signed by the key it names');
    if (!Number.isInteger(limit) || limit < 1) throw failure(400, 'the limit is a whole number of coins');
    if (!Number.isFinite(claims.exp) || claims.exp * 1000 <= now() || claims.exp * 1000 > now() + limits.pass_s * 1000) throw failure(400, `an errand ends within ${limits.pass_s / 60} minutes`);
    const shop = await shopAt(claims.aud);
    if (!shop.sells.some((s) => s.url === claims.errand.buy)) throw failure(400, 'the shop does not sell that');
    if (errands.has(claims.iss)) throw failure(409, 'this errand exists already');
    if (!gate.room([...errands.values()], limits.errands, account.caller)) throw failure(503, 'the bank is busy; try again in a few minutes');
    if (account.coins < limit) throw failure(409, 'there are not enough coins for that limit');
    account.coins -= limit;
    account.aside += limit;
    errands.set(claims.iss, { key: claims.iss, account, caller: account.caller, limit, state: 'open', until: claims.exp, shop: shop.base, pay_to: shop.pay_to, buy: claims.errand.buy, agent_key: claims.cnf.kid });
    return { errand: claims.iss, set_aside: limit };
  }

  /** Pass the signed stop to the shop. The sweep tries again while the shop does not answer. */
  async function tellShop(errand) {
    const r = await fetch(new URL('door/shop/stop', errand.shop), { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ stop: errand.stop }), signal: AbortSignal.timeout(3000) }).catch(() => null);
    errand.told = Boolean(r && r.ok);
    return errand.told;
  }
  async function stop(account, body) {
    const claims = await opened(KINDS.stop, body.stop);
    const errand = claims && errands.get(claims.iss);
    if (!errand || errand.account !== account || claims.aud !== errand.shop) throw failure(404, 'no such errand of yours');
    errand.stop = body.stop;
    const was = stateOf(errand);
    if (errand.state === 'open') free(errand, 'stopped');
    return { was, stopped: was === 'open', shop_told: await tellShop(errand), coins: account.coins };
  }

  /** Why a payment would be refused now, or null. Reads only. */
  function problemWith(errand, authorization, required, shop) {
    const state = stateOf(errand);
    if (state === 'spent') return 'errand_spent';
    if (state === 'stopped') return 'errand_stopped';
    if (state === 'ended') return 'errand_ended';
    if (shop.base !== errand.shop || authorization.resource !== errand.buy) return 'errand_other_item';
    if (authorization.to !== errand.pay_to || ['asset', 'network'].some((k) => authorization[k] !== PLAY[k] || required[k] !== PLAY[k]) || required.payTo !== authorization.to || required.amount !== authorization.value || !/^[1-9]\d{0,8}$/.test(authorization.value)) return 'payment_wrong_terms';
    if (Number(authorization.value) > errand.limit) return 'errand_over_limit';
    if (!(Number(authorization.validAfter) * 1000 <= now() && now() < Number(authorization.validBefore) * 1000)) return 'errand_ended';
    return null;
  }
  async function judge(shop, { paymentPayload, paymentRequirements }) {
    const payment = (paymentPayload && paymentPayload.payload) || {};
    const { authorization } = payment;
    if (!authorization || !paymentRequirements || paymentRequirements.scheme !== PLAY.scheme) return { problem: 'invalid_payload' };
    const errand = errands.get(authorization.from);
    if (!errand) return { problem: 'errand_unknown' };
    if (!await paymentSignedBy(errand.agent_key, payment)) return { errand, problem: 'payment_not_by_agent' };
    if (errand.paid && errand.paid.signature === payment.signature && errand.shop === shop.base) return { errand, answered: errand.paid.answer };
    return { errand, authorization, problem: problemWith(errand, authorization, paymentRequirements, shop) };
  }

  async function verify(shop, body) {
    const { errand, problem } = await judge(shop, body);
    const payer = errand ? { payer: errand.key } : {};
    return problem ? { isValid: false, invalidReason: problem, invalidMessage: REASONS[problem], ...payer } : { isValid: true, ...payer };
  }
  async function settle(shop, body) {
    const judged = await judge(shop, body);
    if (judged.answered) return judged.answered;
    const { errand, authorization } = judged;
    const payer = errand ? { payer: errand.key } : {};
    const problem = judged.problem || problemWith(errand, authorization, body.paymentRequirements, shop); // no wait from here on
    if (problem) return { success: false, errorReason: problem, errorMessage: REASONS[problem], transaction: '', network: PLAY.network, ...payer };
    const paid = Number(authorization.value);
    const transaction = 'play-' + crypto.randomBytes(12).toString('hex');
    free(errand, 'spent');
    errand.account.coins -= paid;
    write(errand.account, 'One thing bought by your agent', -paid, { shop: errand.shop, transaction, errand: errand.key });
    const answer = { success: true, transaction, network: PLAY.network, amount: String(paid), ...payer };
    errand.paid = { signature: body.paymentPayload.payload.signature, answer };
    return answer;
  }

  const routes = {
    'POST /account': async (req) => {
      const caller = gate.callerOf(req);
      if (!gate.room([...accounts.values()], limits.passes, caller)) throw failure(503, 'the bank is full; try again in a few minutes');
      const { holder } = await readJson(req);
      const account = { id: 'account-' + crypto.randomBytes(8).toString('hex'), token: crypto.randomBytes(24).toString('base64url'), holder: String(holder || '').slice(0, 60), coins: config.coins, aside: 0, lines: [], caller, until: now() + 4 * limits.pass_s * 1000 };
      write(account, 'Coins to start with', config.coins);
      accounts.set(account.id, account);
      return { id: account.id, token: account.token, coins: account.coins, now: now() };
    },
    'GET /account': (req) => { const { id, holder, coins, aside, lines } = holderOf(req); return { id, holder, coins, aside, lines, now: now() }; },
    'GET /shops': async () => ({ shops: await Promise.all(config.shops.map((s) => shopAt(s.base))) }),
    'POST /errand': async (req) => open(holderOf(req), await readJson(req)),
    'POST /errand/stop': async (req) => stop(holderOf(req), await readJson(req)),
    'GET /supported': () => ({ kinds: [{ x402Version: 2, scheme: PLAY.scheme, network: PLAY.network }], extensions: [], signers: {} }),
    'POST /verify': async (req) => verify(shopOf(req), await readJson(req)),
    'POST /settle': async (req) => settle(shopOf(req), await readJson(req)),
    'POST /errand/known': async (req) => {
      const shop = shopOf(req);
      const errand = errands.get(String((await readJson(req)).errand));
      if (!errand || errand.shop !== shop.base) return { known: false, reason: 'errand_unknown' };
      const state = stateOf(errand);
      return state === 'open' ? { known: true, until: errand.until } : { known: false, reason: 'errand_' + state };
    },
  };

  const server = http.createServer((req, res) => {
    const run = async () => {
      if (!crossOrigin(req, res, config.pages)) throw failure(403, 'this page may not use this bank');
      if (req.method === 'OPTIONS') { res.writeHead(204); return res.end(); }
      const route = routes[req.method + ' ' + req.url.split('?')[0]];
      if (!route) throw failure(404, 'the bank does not offer that');
      return send(res, 200, await route(req));
    };
    run().catch((e) => send(res, e.status || 500, { error: e.message }));
  });
  const gate = guard(server, config);
  setInterval(() => {
    for (const errand of errands.values()) {
      if (errand.state === 'open' && stateOf(errand) === 'ended') free(errand, 'ended');
      if (errand.stop && !errand.told && errand.until * 1000 > now()) tellShop(errand);
      if ((errand.until + limits.pass_s) * 1000 < now()) errands.delete(errand.key);
    }
    for (const account of accounts.values()) if (account.until < now() && !account.aside) accounts.delete(account.id);
  }, limits.sweep_s * 1000).unref();
  await serve(server, config.port, 'bank');
  lookAtShops();
}

module.exports = { main };

if (require.main === module) main().catch((error) => { console.error(error); process.exit(1); });
