'use strict';

/*
 * The errand agent of the crossing demo, in its own process. It has a name and a secret of its own at each world. To
 * act for a visitor it also needs a note that visitor signed. World B exchanges the two for a token that names both
 * (RFC 8693), and decides on each request from its own grant records.
 *
 *   GET  /about                 the agent's name
 *   POST /errand                { note, visitor }: enter world A as itself, take A's portal to world B, exchange the
 *                               note there, enter as an agent and watch B's event stream
 *   POST /errand/{id}/order     leave an order on B's order board (allowed)
 *   POST /errand/{id}/price     change B's price sign (not allowed: the agent tries, B refuses)
 *   GET  /errand/{id}           whether the stream is open, and how it closed
 *
 * An errand ends with the visitor's pass; the numbers are in limits.js.
 */

const crypto = require('crypto');
const http = require('http');
const { settings, crossOrigin, send, readJson, guard, serve } = require('./common');

const TOKEN = 'urn:ietf:params:oauth:token-type:access_token';
const at = (x, y, z) => [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, x, y, z, 1];

async function main() {
  const config = settings();
  const { baseOf, enterWorld } = await import('../../web/wow-handshake.mjs');
  const { watch } = await import('./visitor.mjs');
  const errands = new Map();
  const starting = new Set();
  const wallet = (name) => ({ pilot: 'agent', claims: { display_name: name, avatar: { uri: 'https://agent.example/avatar.glb', label: 'Errand agent' }, preferences: { language: 'en' }, no_adverts: false } });

  async function askToken(base, fields, basic) {
    const headers = { 'Content-Type': 'application/x-www-form-urlencoded' };
    if (basic) headers.Authorization = 'Basic ' + Buffer.from(encodeURIComponent(config.id) + ':' + encodeURIComponent(config.secrets[base])).toString('base64');
    const r = await fetch(new URL('oauth/token', base), { method: 'POST', headers, body: new URLSearchParams({ ...fields, resource: base }) });
    const json = await r.json();
    if (!r.ok) throw Object.assign(new Error('the world gave no token: ' + (json.error_description || json.error)), { status: 403 });
    return json.access_token;
  }
  const ownToken = (base) => askToken(base, { grant_type: 'client_credentials' }, true);

  /** One World API request; the answer is the world's own status and reason. */
  async function ask(errand, method, path, body) {
    const r = await fetch(new URL(path, errand.base), { method, headers: { Accept: 'application/wow+json', Authorization: 'Bearer ' + errand.token, ...(body ? { 'Content-Type': 'application/json' } : {}) }, ...(body ? { body: JSON.stringify(body) } : {}) });
    const json = await r.json().catch(() => null);
    return { status: r.status, json, reason: r.ok ? null : (json && (json.error_description || json.error)) || null };
  }

  async function begin(asked, caller) {
    if (!gate.room([...errands.values(), ...starting], config.limits.errands, caller)) throw Object.assign(new Error('the agent is busy; try again in a few minutes'), { status: 503 });
    const place = { caller };
    starting.add(place);
    try { return await go(asked, caller); } finally { starting.delete(place); }
  }

  async function go({ note, visitor }, caller) {
    const here = { base: config.start, token: await ownToken(config.start) };
    const start = await enterWorld(here.base, { wallet: wallet('Errand agent'), token: here.token });
    if (!start.answer.user) throw new Error('world A did not let the agent in: ' + start.answer.reason);
    const portal = await ask(here, 'GET', 'wow/portal/1');
    if (portal.status !== 200) throw new Error('world A showed no portal: ' + portal.reason);
    await ask(here, 'DELETE', start.answer.user);
    const base = baseOf(portal.json.destination);
    if (!config.secrets[base]) throw Object.assign(new Error('the agent has no name at ' + base), { status: 403 });
    const token = await askToken(base, { grant_type: 'urn:ietf:params:oauth:grant-type:token-exchange', subject_token: String(note), subject_token_type: 'urn:ietf:params:oauth:token-type:jwt', actor_token: await ownToken(base), actor_token_type: TOKEN });
    const claims = JSON.parse(Buffer.from(token.split('.')[1], 'base64url').toString('utf8'));
    const errand = { id: crypto.randomBytes(12).toString('hex'), caller, until: Date.now() + config.limits.pass_s * 1000, base, token, stream: { open: false, events: 0 } };
    const entry = await enterWorld(base, { wallet: wallet('Errand agent for ' + String(visitor || 'a visitor').slice(0, 40)), token });
    if (!entry.answer.user) throw new Error('world B did not let the agent in: ' + entry.answer.reason);
    const { json: graph } = await ask(errand, 'GET', 'wow/spatial/1');
    const { json: root } = await ask(errand, 'GET', 'wow/spatial/1/node/' + graph.rootNodeID);
    errand.things = Object.fromEntries(root.children.map((n) => [n.label, n]));
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('world B\'s stream did not open')), 5000);
      errand.socket = watch(base, token, {
        onEvent: (evt) => { errand.stream.events += 1; if (evt.type === 'hello') { errand.stream.open = true; clearTimeout(timer); resolve(); } },
        onClose: (why) => { errand.stream = { ...errand.stream, open: false, closed: why }; clearTimeout(timer); reject(new Error('world B closed the stream: ' + why.reason)); },
      });
    });
    errands.set(errand.id, errand);
    return { id: errand.id, came_from: here.base, world: base, acts_for: claims.sub, agent: claims.act.sub, scope: claims.scope, outcome: entry.answer.outcome, user: entry.answer.user, stream: errand.stream };
  }

  async function attempt(errand, what) {
    if (what === 'order') {
      const board = errand.things[config.board];
      return ask(errand, 'POST', 'wow/spatial/1/node/' + board.id, [{ label: 'Order: one lantern', localTransform: at(0, 0, 0) }]);
    }
    const sign = errand.things[config.sign];
    return ask(errand, 'PUT', 'wow/spatial/1/node/' + sign.id, { label: sign.label, localTransform: sign.localTransform, properties: { price: 1 } });
  }

  async function route(req, res) {
    if (!crossOrigin(req, res, config.pages)) return send(res, 403, { error: 'this page may not send the agent' });
    if (req.method === 'OPTIONS') { res.writeHead(204); return res.end(); }
    if (req.method === 'GET' && req.url === '/about') return send(res, 200, { id: config.id });
    if (req.method === 'POST' && !gate.work(req)) return send(res, 429, { error: 'too many errands from your address; wait a few seconds and try again' });
    if (req.method === 'POST' && req.url === '/errand') return send(res, 201, await begin(await readJson(req), gate.callerOf(req)));
    const m = /^\/errand\/([0-9a-f]{24})(?:\/(order|price))?$/.exec(req.url);
    const errand = m && errands.get(m[1]);
    if (!errand) return send(res, 404, { error: 'no such errand' });
    if (req.method === 'GET' && !m[2]) return send(res, 200, { stream: errand.stream });
    if (req.method !== 'POST' || !m[2]) return send(res, 405, { error: 'not that way' });
    const { status, reason } = await attempt(errand, m[2]);
    return send(res, 200, { tried: m[2], status, reason });
  }

  const server = http.createServer((req, res) => { route(req, res).catch((e) => send(res, e.status || 502, { error: e.message })); });
  const gate = guard(server, config);
  setInterval(() => {
    for (const [id, errand] of errands) if (errand.until < Date.now()) { errand.socket.close(); errands.delete(id); }
  }, config.limits.sweep_s * 1000).unref();
  await serve(server, config.port, 'agent');
}

main().catch((error) => { console.error(error); process.exit(1); });
