'use strict';

/*
 * One world of the crossing demo, in its own process: its own origin, its own signing key (made when it starts, never
 * shared) and its own authorization server. The world itself is the Lab's world server, unchanged
 * (runtime/world-server/src/server.js), with auth "required".
 *
 * The demo adds the world's "door", which the Web of Worlds contract does not define. Every route but the first needs
 * the visitor's own pass:
 *   POST   {base}door/pass              a short pass for anyone who asks; it names a random guest and lets that guest
 *                                       read, watch and enter
 *   GET    {base}door/received/{record} what this world asked for in one join, and what reached it
 *   GET    {base}door/adverts/{record}  the adverts this world shows that visitor
 *   POST   {base}door/agent             the visitor lets one agent act for them: { key, agent, may }. The key is the
 *                                       public half of a key the visitor made for this world. The world trusts it to
 *                                       sign for this visitor only.
 *   DELETE {base}door/agent             the visitor withdraws every agent they allowed, and those agents leave
 *   GET    {base}door/log               each request this world decided on in the visitor's name, and who made it
 *
 * Nothing piles up: a pass ends, and with it the visitor's records, their User and their agent's; an order ends too. The
 * numbers are in limits.js.
 */

const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { pathToFileURL } = require('url');
const { settings, crossOrigin, send, readJson, guard, serve } = require('./common');

const ROOT = path.resolve(__dirname, '..', '..');
const SIGNING = pathToFileURL(path.join(ROOT, 'web', 'signing', 'index.mjs')).href;
/** What this world offers a stranger, below its address. The Lab's other routes are not part of the demo. */
const OFFERED = /^(door\/.*|wow\/(world|context\.jsonld|user(\/\d+)?|portal\/\d+|spatial\/.*)|osl\/handshake\/record\/[0-9a-f]+|oauth\/token|events|healthz)$/;
const SIGN_IN = /^\/\.well-known\/oauth-/;
const GRAPH = '1';
const FLAT = { form: 'flat' };
const at = (x, y, z) => [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, x, y, z, 1];

/** Replace the Lab's fixture content with this world's own. Returns the ids of the things it made, by label. */
function furnish(runtime, things) {
  const root = runtime.getSpatialDescriptor(GRAPH).rootNodeID;
  for (const child of runtime.getSpatialNode(GRAPH, root, FLAT).children) runtime.deleteSpatialNode(GRAPH, child);
  const made = runtime.createSpatialNodes(GRAPH, root, things.map((t) => ({ label: t.label, localTransform: at(t.x, 0, t.z), ...(t.properties ? { properties: t.properties } : {}) })), FLAT);
  if (!made.ok) throw new Error('the world could not be furnished: ' + made.error);
  return new Map(made.value.map((node) => [node.label, node.id]));
}

/** Build a world from its settings. `createServer` is the world server's own, or a copy with a planted fault. */
async function createWorld(config, createServer) {
  const { hexToBytes, publicKeyToDidKey } = await import(SIGNING);
  const { limits } = config;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'crossing-world-'));
  process.env.OSL_WOW_SPATIAL_DIR = dir;
  const built = createServer(config.role, {
    http_port: config.port,
    title: config.title,
    portals: [],
    cors_allowed_origins: config.pages,
    auth: 'required',
    mirrors: false, // an order may hold an address, and this world must not ask it
    max_body_bytes: limits.body_bytes || 16384,
    event_replay_limit: 0, // an event names who joined, and would be kept after they left
    auth_server: { resource: config.base, token_ttl_s: limits.pass_s, log_size: 10000, log_each: 100, clients: config.agents.map((a) => ({ client_id: a.id, client_secret: a.secret })), grants: config.agents.flatMap((a) => (a.scopes || []).map((scope) => ({ subject: a.id, scope, resource: 'world' }))) },
    handshake: { base: config.base, label: config.title, claims: config.asks, issues: [] },
  });
  const { runtime, auth, handshake, server } = built;
  const ids = furnish(runtime, config.things);
  for (const p of config.portals || []) {
    const added = runtime.addPortal({ node_id: ids.get(p.on), destination: p.to, label: p.label });
    if (!added.ok) throw new Error('the portal could not be placed: ' + added.error);
  }

  const joins = new Map();
  const join = handshake.join;
  handshake.join = async (body, who) => {
    const out = await join(body);
    const visitor = who && visitors.get(who.subject);
    if (!visitor) return out; // only a visitor can ask for it, at the door
    for (const [id, seen] of joins) if (seen.subject === who.subject && seen.actor === who.actor) joins.delete(id);
    const claims = (body && body.manifest && body.manifest.claims) || {};
    joins.set(out.answer.record.split('/').pop(), { subject: who.subject, actor: who.actor, seen: {
      asked: handshake.worldFields().claims,
      received: Object.entries(claims).map(([name, c]) => ({ name, value: c && c.value })),
      pointer: (body && body.manifest && body.manifest.subject) || null,
      pilot: (body && body.pilot) || null,
      outcome: out.answer.outcome,
      not_satisfied: out.answer.not_satisfied,
    } });
    return out;
  };

  const visitors = new Map();
  let people = [];
  const ownUser = auth.ownUser;
  /** A pass is one person, and one agent for them: a new entry ends the one before, and all of them end with the pass. */
  auth.ownUser = (user, subject, actor) => {
    ownUser(user, subject, actor);
    const visitor = visitors.get(subject);
    if (visitor) for (const p of people) if (p.subject === subject && p.actor === actor) handshake.depart(p.user);
    if (actor && !(visitor && visitor.grants.length)) return void handshake.depart(user); // withdrawn while it came in
    people.push({ user, subject, actor, until: visitor ? visitor.until : Date.now() + limits.pass_s * 1000 });
  };

  let orders = [];
  const sizeOf = (nodes) => nodes.reduce((n, node) => n + 1 + (node && Array.isArray(node.children) ? sizeOf(node.children) : 0), 0);
  const createNodes = runtime.createSpatialNodes;
  runtime.createSpatialNodes = (graph, parent, nodes, options) => {
    const size = sizeOf(nodes);
    if (size > limits.orders) return { ok: false, status: 503, error: 'this world does not hold that many orders' };
    // A full board drops its oldest orders, so nobody can keep the others from ordering.
    while (orders.reduce((n, o) => n + o.size, 0) + size > limits.orders) for (const id of orders.shift().ids) runtime.deleteSpatialNode(GRAPH, id);
    const made = createNodes(graph, parent, nodes, options);
    if (made.ok) orders.push({ ids: made.top_level, size, until: Date.now() + limits.order_s * 1000 });
    return made;
  };

  /** Permission to order is a write on the board. It adds to the board, and does not change or remove the board itself. */
  const board = ids.get(config.board);
  for (const name of ['updateSpatialNode', 'deleteSpatialNode']) {
    const change = runtime[name];
    runtime[name] = (graph, id, ...rest) => (Number(id) === board ? { ok: false, status: 403, error: 'an order is added to the board; the board itself stays as it is' } : change(graph, id, ...rest));
  }

  /** Let go of what has ended. */
  function sweep(now = Date.now()) {
    for (const { ids } of orders.filter((o) => o.until < now)) for (const id of ids) runtime.deleteSpatialNode(GRAPH, id);
    orders = orders.filter((o) => o.until >= now);
    const ended = [...visitors.values()].filter((v) => v.until < now);
    for (const visitor of ended) { withdraw(visitor); visitors.delete(visitor.subject); }
    for (const [id, { subject }] of joins) if (!visitors.has(subject)) joins.delete(id);
    const gone = people.filter((p) => p.until < now || !handshake.user(p.user));
    for (const { user } of gone) handshake.depart(user);
    people = people.filter((p) => !gone.includes(p));
    auth.forget(now, gone.map((p) => p.user), ended.map((v) => v.subject));
    handshake.forget(now - limits.pass_s * 1000);
  }
  const sweeper = setInterval(sweep, limits.sweep_s * 1000);
  sweeper.unref();
  const resourceFor = { read: 'world', observe: 'world', enter: 'world', order: 'wow/spatial/' + GRAPH + '/node/' + ids.get(config.board) };

  function withdraw(visitor) {
    const ended = [];
    for (const id of visitor.grants.splice(0)) { auth.grants.withdraw(id); ended.push(id); }
    for (const issuer of visitor.issuers) auth.trust.withdraw(issuer);
    for (const { user } of people.filter((p) => p.subject === visitor.subject && p.actor)) handshake.depart(user);
    return ended.length;
  }

  async function visitorOf(req) {
    const m = /^Bearer ([^ ]+)$/.exec(req.headers.authorization || '');
    const verified = m ? await auth.verifyToken(m[1]) : { ok: false };
    if (!verified.ok || verified.actors.length) return null;
    return visitors.get(verified.claims.sub) || null;
  }

  async function door(req, res, route) {
    if (!crossOrigin(req, res, config.pages)) return send(res, 403, { error: 'this page may not use this door' });
    if (req.method === 'OPTIONS') { res.writeHead(204); return res.end(); }
    if (req.method === 'POST' && route === 'pass') {
      const caller = gate.callerOf(req);
      if (!gate.room([...visitors.values()], limits.passes, caller)) return send(res, 503, { error: 'this world is full; try again in a few minutes' });
      const subject = 'guest-' + crypto.randomBytes(9).toString('hex');
      const until = Date.now() + limits.pass_s * 1000;
      const expires_at = new Date(until).toISOString();
      for (const scope of ['read', 'observe', 'enter']) auth.grants.add({ subject, scope, resource: 'world', expires_at });
      visitors.set(subject, { subject, caller, until, grants: [], issuers: [] });
      return send(res, 201, { subject, token: await auth.issueToken(subject), expires_at });
    }
    const me = await visitorOf(req);
    if (!me) return send(res, 401, { error: 'this door needs your own pass' });
    if (req.method === 'GET' && route === 'log') {
      const mine = auth.decisions().filter((d) => d.subject === me.subject && (!d.subject_issuer || me.issuers.includes(d.subject_issuer)));
      return send(res, 200, { visitor: me.subject, entries: mine });
    }
    if (route === 'agent' && req.method === 'DELETE') return send(res, 200, { withdrawn: withdraw(me), at: Date.now() });
    if (route === 'agent' && req.method === 'POST') {
      const body = await readJson(req);
      if (!/^[0-9a-f]{64}$/.test(String(body.key))) return send(res, 400, { error: 'key is an Ed25519 public key, 64 hex digits' });
      if (!config.agents.some((a) => a.id === body.agent)) return send(res, 400, { error: 'this world does not know that agent' });
      const may = Array.isArray(body.may) ? [...new Set(body.may)] : [];
      if (!may.length || !may.every((m) => Object.hasOwn(resourceFor, m))) return send(res, 400, { error: 'may lists some of ' + Object.keys(resourceFor).join(', ') });
      withdraw(me);
      const issuer = publicKeyToDidKey(hexToBytes(body.key));
      auth.trust.add({ issuer, public_key: body.key });
      me.issuers.push(issuer);
      for (const what of may) {
        me.grants.push(auth.grants.add({ subject: body.agent, scope: what === 'order' ? 'write' : what, resource: resourceFor[what], expires_at: new Date(me.until).toISOString(), acting_for: me.subject, subject_issuer: issuer }).id);
      }
      return send(res, 201, { visitor: me.subject, agent: body.agent, may, key: issuer });
    }
    const about = /^(received|adverts)\/([0-9a-f]+)$/.exec(route);
    const mine = about && joins.get(about[2]);
    if (req.method !== 'GET' || !mine || mine.subject !== me.subject) return send(res, 404, { error: 'no such thing at this door' });
    const { seen } = mine;
    if (about[1] === 'received') return send(res, 200, seen);
    const fewer = seen.received.some((c) => c.name === 'no_adverts' && c.value === true);
    return send(res, 200, { adverts: (config.adverts || []).filter((a) => a.stays || !fewer), left_out: fewer ? (config.adverts || []).filter((a) => !a.stays).length : 0 });
  }

  const [answer] = server.listeners('request');
  server.removeAllListeners('request');
  const [follow] = server.listeners('upgrade');
  server.removeAllListeners('upgrade');
  const prefix = new URL(config.base).pathname;
  const below = (req) => { const pathname = req.url.split('?')[0]; return pathname.startsWith(prefix) ? pathname.slice(prefix.length) : ''; };
  server.on('request', (req, res) => {
    const route = below(req);
    if (route.startsWith('door/')) return door(req, res, route.slice('door/'.length)).catch((e) => send(res, e.status || 500, { error: e.message }));
    if (OFFERED.test(route) || SIGN_IN.test(req.url)) return answer(req, res);
    return send(res, 404, { error: 'this world does not offer that' });
  });
  server.on('upgrade', (req, socket, head) => (below(req) === 'events' ? follow(req, socket, head) : socket.destroy()));
  const gate = guard(server, config);
  return { server, close: async () => { clearInterval(sweeper); await built.closeAll(); fs.rmSync(dir, { recursive: true, force: true }); } };
}

async function main(createServer) {
  const config = settings();
  const world = await createWorld(config, createServer || require(path.join(ROOT, 'runtime', 'world-server', 'src', 'server.js')).createServer);
  await serve(world.server, config.port, config.title, world.close);
}

module.exports = { main };

if (require.main === module) main().catch((error) => { console.error(error); process.exit(1); });
