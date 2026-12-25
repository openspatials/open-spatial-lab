'use strict';

/*
 * One world of the crossing demo, in its own process: its own origin, its own signing key (made when it starts, never
 * shared) and its own authorization server. The world itself is the Lab's world server, unchanged
 * (runtime/world-server/src/server.js), with auth "required".
 *
 * The demo adds the world's "door", which the Web of Worlds contract does not define. Nothing else here opens without a
 * pass, and a pass is given only for an ID the visitor proved and this world has not banned.
 *   GET    {base}door/terms             this world's terms (terms/*.json), with its address and key; 404 when it has none
 *   GET    {base}door/                  who this world is, what it asks for, and which visits it takes: one-time, lasting
 *                                       or both, whether it lets newcomers in, and how many days it remembers people
 *   POST   {base}door/pass              { visit, manifest, proof }: a short pass. It names a random guest and lets that
 *                                       guest read, watch and enter. A banned visitor who proves the banned ID hears
 *                                       the reason, the end date and whom to write to. The answer
 *                                       says with `remembered` whether this world will know a lasting visitor again
 *   POST   {base}door/forget            { manifest, proof }: drop this ID from the known visitors. A ban stays
 * With the visitor's own pass:
 *   GET    {base}door/received/{record} what this world asked for in one join, and what reached it
 *   GET    {base}door/agreement         the agreements this world keeps with the visitor, the latest last
 *   POST   {base}door/agreement         a signed record that replaces the agreement in force, or ends it. The end also
 *                                       stops the visitor's agents and closes the visit and the pass
 *   POST   {base}door/agent             the visitor lets one agent act for them: { agent, may }. The answer has a ticket
 *                                       for the note the visitor then signs with the key of their ID here. The world
 *                                       takes a note only with the ticket of a visit that still holds
 *   DELETE {base}door/agent             the visitor withdraws every agent they allowed, and those agents leave
 *   GET    {base}door/log               each request this world decided on in the visitor's name, and who made it
 *   POST   {base}door/ban-me            demo only: the visitor plays the moderator and bans their own ID for an hour
 *   *      {base}door/shop...           a shop for agents, when the settings name one (tools/agent-buys/shop.js). Then
 *                                       {base}door/agent is closed: through it, someone who saw an errand's key could name
 *                                       that key as their own and withdraw it
 * With the moderator's secret, when one is set:
 *   GET    {base}door/visits            the visits of the last 30 days, by the names the log uses
 *   GET    {base}door/bans              the bans that hold
 *   POST   {base}door/bans              { visit or agent, reason, days, by }: ban that visitor or that agent
 *   DELETE {base}door/bans/{number}     lift one
 *
 * The visitor's ID is in no list, log or file, only a mark made from it (known-visitors.js). In the log and in every pass a
 * visitor has the random name of that one visit. A world with terms holds the ID in memory while the pass lasts: it is in the
 * agreement that both sides signed, and goes with it. A world with a shop is the exception: the shop writes down each join,
 * with the ID in it (tools/agent-buys/README.md).
 *
 * What a visitor refused is left out of every answer and event that visitor gets, and so their agent's: the node is not
 * there, under any address.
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
const { createKnownVisitors, LIVES } = require('../../runtime/world-server/src/known-visitors');

const ROOT = path.resolve(__dirname, '..', '..');
const HANDSHAKE = pathToFileURL(path.join(ROOT, 'web', 'wow-handshake.mjs')).href;
/**
 * What this world offers a stranger, below its address. The Lab's other routes are not part of the demo. A node has one
 * address here and no other spelling of it (%31, a slash at the end), so that a closed place cannot be asked for by another.
 */
const OFFERED = /^(door\/.*|wow\/(world|context\.jsonld|user(\/\d+)?|portal\/\d+|spatial\/[^/%]+(\/node\/\d+)?)|osl\/handshake\/record\/[0-9a-f]+|oauth\/token|events|healthz)$/;
const SIGN_IN = /^\/\.well-known\/oauth-/;
const GRAPH = '1';
const FLAT = { form: 'flat' };
const at = (x, y, z) => [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, x, y, z, 1];

/** Replace the Lab's fixture content with this world's own. Returns the ids of the things it made, by label. */
function furnish(runtime, things) {
  const root = runtime.getSpatialDescriptor(GRAPH).rootNodeID;
  for (const child of runtime.getSpatialNode(GRAPH, root, FLAT).children) runtime.deleteSpatialNode(GRAPH, child);
  const ids = new Map();
  const place = (parent, list) => {
    const made = runtime.createSpatialNodes(GRAPH, parent, list.map((t) => ({ label: t.label, localTransform: at(t.x, 0, t.z), ...(t.properties ? { properties: t.properties } : {}) })), FLAT);
    if (!made.ok) throw new Error('the world could not be furnished: ' + made.error);
    made.value.forEach((node, i) => { ids.set(node.label, node.id); if (list[i].inside) place(node.id, list[i].inside); });
  };
  place(root, things);
  return ids;
}

/** A copy of a node, a list of nodes or an event without the nodes in `gone`; null for such a node itself. */
function without(value, gone) {
  if (Array.isArray(value)) return value.filter((v) => !gone.has(v && typeof v === 'object' ? v.id : v)).map((v) => without(v, gone));
  if (!value || typeof value !== 'object') return value;
  return Array.isArray(value.children) ? { ...value, children: without(value.children, gone) } : value;
}

/** Build a world from its settings. `createServer` is the world server's own, or a copy with a planted fault. */
async function createWorld(config, createServer) {
  const { checkVisit } = await import(HANDSHAKE);
  const { limits } = config;
  let shop = null;
  if (config.shop) fs.mkdirSync(config.shop.folder, { recursive: true });
  const book = createKnownVisitors({ dir: config.records });
  const visitors = new Map();
  const agentMark = (id) => book.markOf('agent ' + id);

  /** Whether a name in a token belongs to a visitor or an agent this world has banned. */
  const barred = (name) => (visitors.has(name) ? visitors.get(name).banned : Boolean(book.banOf(agentMark(name))));

  /** The visitor who signed a note for an agent: the ID must be theirs, and the ticket the one they hold now. */
  const signedBy = (claims) => {
    const visitor = [...visitors.values()].find((v) => v.ticket && v.ticket === claims.jti);
    return visitor && visitor.mark === book.markOf(claims.sub) ? visitor.subject : null;
  };

  /** A join is made with the ID its pass was given for. An agent joins with a pass that names it, and an ID of its own. */
  const admits = (id, by) => {
    const visitor = by && !by.actors.length && visitors.get(by.subject);
    return visitor && visitor.mark !== book.markOf(id) ? 'this pass was given for another ID' : null;
  };

  const dir = fs.mkdtempSync(path.join(config.shop ? config.shop.folder : os.tmpdir(), 'crossing-world-'));
  process.env.OSL_WOW_SPATIAL_DIR = dir;
  const built = createServer(config.role, {
    http_port: config.port,
    title: config.title,
    portals: [],
    cors_allowed_origins: config.pages,
    auth: 'required',
    signing_methods: config.signing_methods,
    mirrors: false, // an order may hold an address, and this world must not ask it
    max_body_bytes: limits.body_bytes || 16384,
    event_replay_limit: 0, // an event names who joined, and would be kept after they left
    auth_server: { resource: config.base, token_ttl_s: limits.pass_s, log_size: 10000, log_each: 100, barred, note_subject: signedBy, clients: config.agents.map((a) => ({ client_id: a.id, client_secret: a.secret })), grants: config.agents.flatMap((a) => (a.scopes || []).map((scope) => ({ subject: a.id, scope, resource: 'world' }))) },
    handshake: { base: config.base, label: config.title, claims: config.asks, issues: [], terms: config.terms, admits },
  });
  const { runtime, auth, handshake, server } = built;
  runtime.setRepublishRate(0); // the Lab's own moving object is not part of this world, and its timer would leave its mark here
  const ids = furnish(runtime, config.things);
  const { agreements } = handshake;
  if (agreements) {
    await agreements.served();
    const named = config.terms.wants.flatMap((w) => [...w.shows, ...w.closes]).find((label) => !ids.has(label));
    if (named) throw new Error('the terms name a thing this world does not have: ' + named);
  }

  /** The nodes this visitor is not shown: what they refused, the places closed for it, and all inside those. */
  function goneFor(subject) {
    const gone = new Set();
    const add = (id) => { gone.add(id); for (const child of (runtime.getSpatialNode(GRAPH, id, FLAT) || { children: [] }).children) add(child); };
    if (agreements) for (const label of agreements.withheldFrom(subject)) add(ids.get(label));
    return gone;
  }
  const { placementsView, streamView } = auth;
  auth.placementsView = (req, value) => without(placementsView(req, value), goneFor(req.oslAuth && req.oslAuth.subject));
  auth.streamView = (verified) => {
    const view = streamView(verified);
    return { ...view, event: (evt) => {
      const gone = goneFor(verified.claims.sub);
      const names = (url) => gone.has(Number((/\/node\/(\d+)$/.exec(url) || [])[1]));
      if (!(evt.urls || []).some(names)) return view.event(evt);
      const { type, revision, time, ts } = evt;
      return { type, revision, time, ts, urls: evt.urls.filter((url) => !names(url)) };
    } };
  };
  for (const p of config.portals || []) {
    const added = runtime.addPortal({ node_id: ids.get(p.on), destination: p.to, label: p.label });
    if (!added.ok) throw new Error('the portal could not be placed: ' + added.error);
  }

  const joins = new Map(); // by record, with the visitor it belongs to
  const join = handshake.join;
  handshake.join = async (body, who) => {
    const out = await join(body, who);
    if (shop) shop.joined(body, String(out.answer.user || '').split('/').pop());
    const visitor = who && visitors.get(who.subject);
    if (!visitor) return out; // only a visitor can ask for it, at the door
    for (const [id, seen] of joins) if (seen.subject === who.subject && seen.actor === who.actor) joins.delete(id);
    const claims = (body && body.manifest && body.manifest.claims) || {};
    joins.set(out.answer.record.split('/').pop(), { subject: who.subject, actor: who.actor, seen: {
      asked: handshake.worldFields().claims,
      received: Object.entries(claims).map(([name, c]) => ({ name, value: c && c.value })),
      pilot: (body && body.pilot) || null,
      outcome: out.answer.outcome,
      not_satisfied: out.answer.not_satisfied,
    } });
    return out;
  };

  let people = [];
  const ownUser = auth.ownUser;
  /** A pass is one person, and one agent for them: a new entry ends the one before, and all of them end with the pass. */
  auth.ownUser = (user, subject, actor) => {
    ownUser(user, subject, actor);
    if (shop) shop.owns(String(user), subject);
    const errandEnds = shop && shop.endOf(subject); // an agent on an errand for the shop acts for no visitor
    if (barred(subject) || (actor && barred(actor))) return void handshake.depart(user); // banned while it came in
    const visitor = visitors.get(subject);
    const asItself = config.agents.some((a) => a.id === subject);
    if (visitor ? visitor.ended : !errandEnds && !asItself) return void handshake.depart(user); // the visit ended while it came in
    if (visitor || errandEnds) for (const p of people) if (p.subject === subject && p.actor === actor) handshake.depart(p.user);
    if (actor && !errandEnds && !(visitor && visitor.grants.length)) return void handshake.depart(user); // withdrawn while it came in
    people.push({ user, subject, actor, until: visitor ? visitor.until : errandEnds || Date.now() + limits.pass_s * 1000 });
  };

  let orders = [];
  const sizeOf = (nodes) => nodes.reduce((n, node) => n + 1 + (node && Array.isArray(node.children) ? sizeOf(node.children) : 0), 0);
  const createNodes = runtime.createSpatialNodes;
  /** An order that takes the name of a thing of this world, or calls itself an advert, would make this world look as if it broke its word. */
  const misleads = (nodes) => nodes.some((n) => n && typeof n === 'object' && (ids.has(String(n.label).trim()) || (n.properties && n.properties.practice !== undefined) || (Array.isArray(n.children) && misleads(n.children))));
  runtime.createSpatialNodes = (graph, parent, nodes, options) => {
    if (misleads(nodes)) return { ok: false, status: 422, error: 'an order needs a name of its own, and is not an advert' };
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
    for (const visitor of ended) { withdraw(visitor); visitors.delete(visitor.subject); if (agreements) agreements.forget(visitor.subject); }
    for (const [id, { subject }] of joins) if (!visitors.has(subject)) joins.delete(id);
    const gone = people.filter((p) => p.until < now || !handshake.user(p.user));
    for (const { user } of gone) handshake.depart(user);
    people = people.filter((p) => !gone.includes(p));
    auth.forget(now, gone.map((p) => p.user), ended.map((v) => v.subject));
    handshake.forget(now - limits.pass_s * 1000);
    book.sweep();
    if (shop) shop.sweep(now);
  }
  const sweeper = setInterval(sweep, limits.sweep_s * 1000);
  sweeper.unref();
  const resourceFor = { read: 'world', observe: 'world', enter: 'world', order: 'wow/spatial/' + GRAPH + '/node/' + ids.get(config.board) };

  function withdraw(visitor) {
    const ended = [];
    for (const id of visitor.grants.splice(0)) { auth.grants.withdraw(id); ended.push(id); }
    visitor.ticket = null;
    for (const { user } of people.filter((p) => p.subject === visitor.subject && p.actor)) handshake.depart(user);
    return ended.length;
  }

  /** A visitor's Users leave, and their pass opens nothing any more. */
  function putOut(visitor) {
    for (const { user } of people.filter((p) => p.subject === visitor.subject)) handshake.depart(user);
    for (const id of visitor.own.splice(0)) auth.grants.withdraw(id);
  }

  /** End a visit: the visitor's agents, their Users and what their pass opens. */
  function endVisit(visitor) {
    visitor.ended = true;
    withdraw(visitor);
    putOut(visitor);
  }

  /** A ban ends every visit made with that ID, with its Users, agents, notes and permissions; `barred` stops the passes, also for what comes later. */
  function ban(mark, { reason, by, days }) {
    const made = book.ban({ mark, reason, by, days });
    for (const visitor of [...visitors.values()].filter((v) => v.mark === mark)) {
      visitor.banned = true;
      endVisit(visitor);
      if (agreements) agreements.close(visitor.subject);
    }
    return made;
  }

  function banAgent(id, terms) {
    const made = book.ban({ mark: agentMark(id), ...terms });
    for (const visitor of [...visitors.values()].filter((v) => v.agent === id)) withdraw(visitor);
    if (shop) shop.endAgent(id);
    for (const { user } of people.filter((p) => p.subject === id || p.actor === id)) handshake.depart(user); // also where it is as itself
    return made;
  }

  async function pass(req, res) {
    const caller = gate.callerOf(req);
    const body = await readJson(req);
    const proved = await handshake.verify(body);
    if (!proved.ok) return send(res, 403, { error: 'this world gives no pass: ' + proved.reason });
    const mark = book.markOf(proved.subject);
    const banned = book.banOf(mark);
    if (banned) return send(res, 403, { error: 'this world does not admit you', reason: banned.reason, until: banned.until, ...(config.contact ? { contact: config.contact } : {}) });
    const kind = checkVisit(config.visits, body.visit);
    if (!kind.ok) return send(res, 403, { error: kind.reason });
    const lasting = body.visit === 'lasting';
    const known_since = lasting ? book.knownSince(mark) : null;
    if (!config.visits.newcomers && !known_since) return send(res, 403, { error: 'this world takes no new visitors now' });
    if (lasting && !book.mayBegin(mark, caller)) return send(res, 429, { error: 'too many lasting visits began here today with this ID or from this address; come back tomorrow, or as a one-time visitor' });
    // Counted after the last wait and just before the visitor is added, so passes asked for at the same moment all count.
    if (!gate.room([...visitors.values()], limits.passes, caller)) return send(res, 503, { error: 'this world is full; try again in a few minutes' });
    const subject = 'guest-' + crypto.randomBytes(9).toString('hex');
    const until = Date.now() + limits.pass_s * 1000;
    const expires_at = new Date(until).toISOString();
    const own = ['read', 'observe', 'enter'].map((scope) => auth.grants.add({ subject, scope, resource: 'world', expires_at }).id);
    visitors.set(subject, { subject, mark, caller, until, own, grants: [], agent: null, ticket: null, banned: false, ended: false });
    const remembered = book.began(subject, lasting ? mark : null, caller);
    return send(res, 201, { subject, token: await auth.issueToken(subject), expires_at, visit: body.visit, known_since, remembered, terms: Boolean(agreements) });
  }

  async function forgetMe(req, res) {
    const proved = await handshake.verify(await readJson(req));
    if (!proved.ok) return send(res, 403, { error: 'this world forgets only a visitor who proves the ID: ' + proved.reason });
    const mark = book.markOf(proved.subject);
    const banned = book.banOf(mark);
    return send(res, 200, { was_known: book.forget(mark), banned_until: banned ? banned.until : null });
  }

  const isModerator = (req) => {
    const [given, wanted] = [req.headers.authorization, 'Bearer ' + config.moderator].map((text) => crypto.createHash('sha256').update(String(text)).digest());
    return Boolean(config.moderator) && crypto.timingSafeEqual(given, wanted);
  };

  async function moderate(req, res, route) {
    if (!isModerator(req)) return send(res, 401, { error: 'this needs the moderator\'s secret' });
    if (req.method === 'GET') return send(res, 200, route === 'visits' ? { visits: book.visits() } : { bans: book.bans() });
    const number = /^bans\/(\d+)$/.exec(route);
    if (req.method === 'DELETE' && number) return book.lift(Number(number[1])) ? send(res, 200, { lifted: Number(number[1]) }) : send(res, 404, { error: 'no such ban' });
    if (req.method !== 'POST' || route !== 'bans') return send(res, 405, { error: 'not that way' });
    const { visit, agent, reason, days, by } = await readJson(req);
    if (![reason, by].every((text) => typeof text === 'string' && text.trim() && text.length <= 300) || !(days > 0)) return send(res, 400, { error: 'a ban needs a reason, days, and by: who decided' });
    const terms = { reason, by, days };
    if (config.agents.some((a) => a.id === agent)) return send(res, 201, banAgent(agent, terms));
    const mark = visitors.has(visit) ? visitors.get(visit).mark : book.markOfVisit(visit);
    return mark ? send(res, 201, ban(mark, terms)) : send(res, 404, { error: 'no such visit, or it was one-time and is over' });
  }

  async function tokenOf(req) {
    const m = /^Bearer ([^ ]+)$/.exec(req.headers.authorization || '');
    return m ? auth.verifyToken(m[1]) : { ok: false };
  }

  async function visitorOf(req) {
    const verified = await tokenOf(req);
    if (!verified.ok || verified.actors.length) return null;
    const visitor = visitors.get(verified.claims.sub);
    return visitor && !visitor.banned ? visitor : null;
  }

  async function door(req, res, route) {
    if (shop && /^shop(\/|$)/.test(route)) return shop.route(req, res, route.slice('shop/'.length));
    if (!crossOrigin(req, res, config.pages)) return send(res, 403, { error: 'this page may not use this door' });
    if (req.method === 'OPTIONS') { res.writeHead(204); return res.end(); }
    if (req.method === 'GET' && route === '') return send(res, 200, { ...handshake.worldFields(), visits: { ...config.visits, ...LIVES } });
    if (req.method === 'GET' && route === 'terms') return agreements ? send(res, 200, await agreements.served()) : send(res, 404, { error: 'this world has no terms' });
    if (req.method === 'POST' && route === 'pass') return pass(req, res);
    if (req.method === 'POST' && route === 'forget') return forgetMe(req, res);
    if (/^(visits|bans(\/\d+)?)$/.test(route)) return moderate(req, res, route);
    const me = await visitorOf(req);
    if (!me) return send(res, 401, { error: 'this door needs your own pass' });
    if (req.method === 'GET' && route === 'log') {
      const mine = auth.decisions().filter((d) => d.subject === me.subject);
      return send(res, 200, { visitor: me.subject, entries: mine });
    }
    if (route === 'agreement' && agreements) {
      if (req.method === 'GET') return send(res, 200, { agreements: agreements.records(me.subject) });
      if (req.method !== 'POST') return send(res, 405, { error: 'not that way' });
      const settled = await agreements.settle(await readJson(req), { holder: me.subject, last: true });
      if (!settled.ok) return send(res, 409, { error: settled.reason });
      if (settled.agreement.record.state === 'ended') endVisit(me);
      return send(res, 200, settled.agreement);
    }
    if (route === 'agent' && shop) return send(res, 404, { error: 'agents come to this world with an errand, at its shop' });
    if (route === 'agent' && req.method === 'DELETE') return send(res, 200, { withdrawn: withdraw(me), at: Date.now() });
    if (route === 'agent' && req.method === 'POST') {
      const body = await readJson(req);
      // After the body has come: the visitor may have been banned, or have ended the visit, while it was on its way.
      if (me.banned) return send(res, 403, { error: 'this world does not admit you' });
      if (agreements && !agreements.current(me.subject)) return send(res, 403, { error: 'agree to this world\'s terms first' });
      if (!config.agents.some((a) => a.id === body.agent)) return send(res, 400, { error: 'this world does not know that agent' });
      if (barred(body.agent)) return send(res, 403, { error: 'this world does not admit that agent' });
      const may = Array.isArray(body.may) ? [...new Set(body.may)] : [];
      if (!may.length || !may.every((m) => Object.hasOwn(resourceFor, m))) return send(res, 400, { error: 'may lists some of ' + Object.keys(resourceFor).join(', ') });
      withdraw(me);
      me.agent = body.agent;
      me.ticket = crypto.randomBytes(18).toString('base64url');
      for (const what of may) {
        me.grants.push(auth.grants.add({ subject: body.agent, scope: what === 'order' ? 'write' : what, resource: resourceFor[what], expires_at: new Date(me.until).toISOString(), acting_for: me.subject }).id);
      }
      return send(res, 201, { visitor: me.subject, agent: body.agent, may, ticket: me.ticket });
    }
    if (route === 'ban-me' && req.method === 'POST' && config.demo) return send(res, 201, ban(me.mark, { reason: 'the ban button of this demo', by: 'the visitor, who played the moderator', days: 1 / 24 }));
    const about = /^received\/([0-9a-f]+)$/.exec(route);
    const kept = about && joins.get(about[1]);
    if (req.method !== 'GET' || !kept || kept.subject !== me.subject) return send(res, 404, { error: 'no such thing at this door' });
    return send(res, 200, kept.seen);
  }

  const onBoard = (id) => id === ids.get(config.board) || orders.some((o) => o.ids.includes(id));

  /** Answer from the world itself, except about a node this visitor is not shown. */
  async function world(req, res, route) {
    const node = /^wow\/spatial\/[^/]+\/node\/(\d+)$/.exec(route);
    if (node && agreements && req.method !== 'OPTIONS') {
      const verified = await tokenOf(req);
      if (verified.ok && goneFor(verified.claims.sub).has(Number(node[1]))) {
        crossOrigin(req, res, config.pages);
        return send(res, 404, { error: 'node_not_found' });
      }
      // An agent may leave an order. It may not change or remove the board, or what others left there.
      if (verified.ok && verified.actors.length && ['PUT', 'DELETE'].includes(req.method) && onBoard(Number(node[1]))) {
        crossOrigin(req, res, config.pages);
        return send(res, 403, { error: 'an agent may leave an order here, not change or remove one' });
      }
    }
    return answer(req, res);
  }

  const [answer] = server.listeners('request');
  server.removeAllListeners('request');
  const [follow] = server.listeners('upgrade');
  server.removeAllListeners('upgrade');
  const prefix = new URL(config.base).pathname;
  const below = (req) => { const pathname = req.url.split('?')[0]; return pathname.startsWith(prefix) ? pathname.slice(prefix.length) : ''; };
  server.on('request', (req, res) => {
    const route = below(req);
    if (shop) shop.saw(req);
    if (route.startsWith('door/')) return door(req, res, route.slice('door/'.length)).catch((e) => send(res, e.status || 500, { error: e.message }));
    if (OFFERED.test(route) || SIGN_IN.test(req.url)) return world(req, res, route).catch((e) => send(res, 500, { error: e.message }));
    return send(res, 404, { error: 'this world does not offer that' });
  });
  server.on('upgrade', (req, socket, head) => (below(req) === 'events' ? follow(req, socket, head) : socket.destroy()));
  const gate = guard(server, config);
  if (config.shop) shop = await require('../agent-buys/shop').openShop({ config, auth, barred, resource: config.base, gate: () => gate, depart: (subject) => { for (const { user } of people.filter((p) => p.subject === subject)) handshake.depart(user); } });
  built.door = { kept: () => ({ visitors: [...visitors.values()], joins: [...joins.values()], book: book.kept() }) };
  return { server, close: async () => { clearInterval(sweeper); book.save(); await built.closeAll(); fs.rmSync(dir, { recursive: true, force: true }); } };
}

async function main(createServer) {
  const config = settings();
  const world = await createWorld(config, createServer || require(path.join(ROOT, 'runtime', 'world-server', 'src', 'server.js')).createServer);
  await serve(world.server, config.port, config.title, world.close);
}

module.exports = { main };

if (require.main === module) main().catch((error) => { console.error(error); process.exit(1); });
