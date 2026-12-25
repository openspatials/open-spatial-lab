'use strict';

/*
 * One host of the place directory: a small Lab site of its own, with a hall and one world for each place it runs.
 *
 *   node tools/places/host.js <host file> <port> [changes file] [key file]
 *
 *   GET {origin}/places.json   the places this host runs, or no longer runs, for the directory to read
 *   {origin}/w/{key}/          a world: its page, and its resources below wow/
 *   {origin}/w/hall/           the hall: one ring for each place
 *
 * The Lab's own frontend (src/serve.js) and world servers (runtime/world-server) answer; this file adds the list and
 * sends each request for a world to that world, inside this process, so a host needs one port and no more.
 *
 * The list and each record in it are signed with the host's key (web/places/signed-list.mjs). The key file is made at the
 * first start, readable by its owner only. The host tells its parent the public half.
 *
 * The changes file says what the host has changed since it started: { "<key>": { withdrawn: { on, why } } }, or
 * { moved: { on, to } }, or { listed: true }. The parent process sends the message "changed" after it writes the file.
 */

const fs = require('fs');
const path = require('path');

const [hostFile, portText, changesFile, keyFile] = process.argv.slice(2);
const PORT = Number(portText);
const ORIGIN = `http://127.0.0.1:${PORT}`;
// Before the Lab is loaded: each world then says that it lives at {origin}/w/{key}, as on a public Lab.
process.env.OSL_PUBLIC_ORIGIN = ORIGIN;
delete process.env.OSL_BIND_HOST;

const { createFrontendServer } = require('../../src/serve.js');
const { createLineKeeper } = require('../../src/line-keeper.js');
const { worldConfig } = require('../../src/orchestrator.js');
const { createServer } = require('../../runtime/world-server/src/server.js');
const { multiplyMatrices, translationMatrix, rotationYMatrix } = require('../../runtime/world-server/src/spatial-graph.js');
const { KITS } = require('./kits.js');

const HALL = 'hall';
const STAND_OFF_M = 1.05; // where a visitor who comes out of a ring stands (portal-standard.js)
const APPROACH_M = 2.6; // where a visitor who chose the place in the directory stands, facing its ring
const WAKE_M = 3.2;
const FLAT = { form: 'flat' };
const RING_COUNT = 8;
/** Where ring `index` stands in the hall: x, z and its heading. They stand in an arc and all face the middle. */
function hallRing(index) {
  const turn = ((index - (RING_COUNT - 1) / 2) * 34.3 * Math.PI) / 180;
  return [5.3 * Math.sin(turn), -5.3 * Math.cos(turn), -turn];
}
const HALL_THINGS = [{
  object_id: 'hall-lamp', label: 'Hall lamp', shape: 'sphere', size_m: 0.4, position: [0, 0.2, 5], state: 'on',
  states: { on: { name: 'On', color: '#ffe28a', action: { name: 'Turn off', to: 'off' } }, off: { name: 'Off', color: '#5a5f6b', action: { name: 'Turn on', to: 'on' } } },
}];

const host = JSON.parse(fs.readFileSync(hostFile, 'utf8'));
const readChanges = () => {
  try { return JSON.parse(fs.readFileSync(changesFile, 'utf8')); } catch { return {}; }
};
let changes = readChanges();
const baseOf = (key) => `${ORIGIN}/w/${key}/`;

/** The place as it is now: its file, and what the host changed. */
const now = (place) => ({ listed: true, ...place, ...changes[place.key] });
const isOpen = (place) => { const p = now(place); return p.listed && !p.withdrawn && !p.moved; };

function listed(world) {
  return {
    key: world.key, name: world.name, port: PORT, address: baseOf(world.key), template: null, location_id: `location-${world.key}`,
    room: host.room, preview_radius_m: 10, portal_ring: null, anchor: world.anchor, objects: world.objects,
  };
}

function buildWorld(world) {
  const entry = listed(world);
  const config = worldConfig(entry, {});
  return {
    entry,
    ...createServer('b', { ...config, handshake: { base: baseOf(world.key), label: world.name, claims: world.asks || [], issues: [] } }),
  };
}

/** Add a node at (x, z) on the floor, its front turned to `yaw`. Returns its id. */
function addNode(runtime, label, x, z, yaw) {
  const localTransform = multiplyMatrices(translationMatrix([x, 0, z]), rotationYMatrix(yaw));
  const made = runtime.createSpatialNodes('1', runtime.getSpatialDescriptor('1').rootNodeID, [{ label, localTransform }], FLAT);
  if (!made.ok) throw new Error(`${label}: ${made.error}`);
  return made.value[0].id;
}

/** The nodes of one ring: the ring, where a visitor comes out of it, and where a visitor stands who will walk in. */
function addRing(runtime, label, [x, z, yaw]) {
  const ahead = (metres) => [x + Math.sin(yaw) * metres, z + Math.cos(yaw) * metres];
  return {
    ring: addNode(runtime, label, x, z, yaw),
    out: addNode(runtime, `Out of ${label}`, ...ahead(STAND_OFF_M), yaw),
    before: addNode(runtime, `Before ${label}`, ...ahead(APPROACH_M), yaw + Math.PI),
  };
}

function addPortal(runtime, spec) {
  const made = runtime.addPortal(spec);
  if (!made.ok) throw new Error(`${spec.label}: ${made.error}`);
  return made.id;
}

async function ownKey({ newKey, keyFrom }) {
  if (keyFile && fs.existsSync(keyFile)) return keyFrom(fs.readFileSync(keyFile, 'utf8').trim());
  const key = await newKey();
  if (keyFile) fs.writeFileSync(keyFile, key.secret, { mode: 0o600 });
  return key;
}

async function main() {
  const signing = await import('../../web/places/signed-list.mjs');
  const key = await ownKey(signing);
  const signAs = { url: `${ORIGIN}/`, key };
  if (host.places.length > RING_COUNT) throw new Error(`the hall has ${RING_COUNT} rings, and this host runs ${host.places.length} places`);
  const worlds = new Map();
  const anchor = host.places[0].anchor.geoPose.position;
  worlds.set(HALL, buildWorld({ key: HALL, name: `${host.host.name}, hall`, anchor, objects: HALL_THINGS }));
  const hall = worlds.get(HALL).runtime;
  const rings = new Map();
  const places = new Map(host.places.map((place) => [place.key, place]));
  host.places.forEach((place, index) => {
    const world = buildWorld({ key: place.key, name: place.name, anchor: place.anchor.geoPose.position, objects: KITS[place.kit], asks: place.asks });
    worlds.set(place.key, world);
    const inHall = addRing(hall, place.name, hallRing(index));
    const back = addRing(world.runtime, `the ring to ${host.host.name}`, [0, 4.6, Math.PI]);
    const destination = `${baseOf(place.key)}#join=node.${back.out}`;
    addPortal(world.runtime, { node_id: back.ring, destination: `${baseOf(HALL)}#join=node.${inHall.out}`, label: `${host.host.name}, hall`, active_radius_m: WAKE_M });
    const portal = addPortal(hall, { node_id: inHall.ring, destination, label: place.name, active_radius_m: WAKE_M });
    rings.set(place.key, { portal, destination, enter: `w/${HALL}/#join=node.${inHall.before}` });
  });

  /** A ring leads somewhere only while its place is open here. */
  function setRings() {
    for (const place of host.places) {
      const { portal, destination } = rings.get(place.key);
      hall.updatePortal(portal, { destination: isOpen(place) ? destination : null, label: isOpen(place) ? place.name : `${place.name}: closed` });
    }
  }
  setRings();
  const inside = new Map(); // open connections, by the world they are in
  /** The records as they are now, signed. The list around them is signed at each request, with the time. */
  let records = null;
  const signRecords = () => { records = Promise.all(host.places.filter((p) => now(p).listed).map((p) => signing.signRecord(record(p), signAs))); };
  signRecords();
  process.on('message', (message) => {
    if (message !== 'changed') return;
    changes = readChanges();
    setRings();
    signRecords();
    // Whoever is inside a place that closes leaves it.
    for (const [socket, key] of inside) if (places.has(key) && !isOpen(places.get(key))) socket.destroy();
    if (process.send) process.send('done');
  });

  function record(place) {
    const { name, locality, anchor: where, licence, withdrawn, moved } = now(place);
    const about = { name, locality, anchor: where, licence };
    if (withdrawn) return { ...about, withdrawn };
    if (moved) return { ...about, moved };
    return { ...about, world: `w/${place.key}/`, enter: rings.get(place.key).enter };
  }

  const server = await createFrontendServer(PORT, { worlds: { frontend: { port: PORT }, worlds: [...worlds.values()].map((w) => w.entry), x3d_portals: [], scene_worlds: [], problems: [] } });
  const [page] = server.listeners('request');
  server.removeAllListeners('request');
  server.removeAllListeners('upgrade');

  const send = (response, status, value) => {
    response.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Access-Control-Allow-Origin': '*', 'Cache-Control': 'no-store' });
    response.end(JSON.stringify(value, null, 2));
  };
  /** The world a request is for and the path below its base, or null: /w/{key}/... and the Lab's own /api/{key}/... */
  const routeOf = (url) => {
    const match = /^\/(w|api)\/([a-z0-9-]+)(\/[^?]*)?(\?.*)?$/.exec(url);
    return match && worlds.has(match[2]) ? { kind: match[1], key: match[2], below: match[3] || '/', query: match[4] || '' } : null;
  };
  /** The address as the Lab's page server will read it, or null. Judged in any other form, it could mean another world. */
  const plainUrl = (url) => {
    if (!URL.canParse(url, ORIGIN) || !url.startsWith('/')) return null;
    const { origin, pathname, search } = new URL(url, ORIGIN);
    return origin === ORIGIN && !pathname.includes('//') ? pathname + search : null;
  };
  server.on('request', (request, response) => {
    const url = plainUrl(request.url);
    if (!url) return send(response, 400, { ok: false, error: 'bad_request_target' });
    request.url = url;
    if (url === '/healthz') return send(response, 200, { ok: true });
    if (url === '/places.json') return records.then((signed) => signing.signList({ host: host.host, places: signed }, signAs)).then((list) => send(response, 200, list), () => send(response, 500, { ok: false, error: 'not_signed' }));
    const route = routeOf(url);
    // The Lab's page server sends these on to a world's port. Here that is this same port, so it would call itself for ever.
    if (!route && /^\/(wow|placement|api)(\/|\?|$)/.test(url)) return send(response, 404, { ok: false, error: 'no_such_world' });
    if (!route) return page(request, response);
    const place = places.get(route.key);
    if (place && !isOpen(place)) {
      const { withdrawn, moved } = now(place);
      return send(response, withdrawn || moved ? 410 : 404, { ok: false, error: withdrawn ? 'withdrawn' : moved ? 'moved' : 'not_here', ...(withdrawn || moved || {}) });
    }
    if (route.kind === 'api' || /^\/(wow(\/|$)|placement$)/.test(route.below)) {
      request.url = route.below + route.query;
      return worlds.get(route.key).server.emit('request', request, response);
    }
    return page(request, response);
  });
  // The worlds answer on this same port, so the page server's own keeper never sees these lines. This one has the same limits.
  const keeper = createLineKeeper();
  server.on('upgrade', (request, socket, head) => {
    const url = plainUrl(request.url);
    const route = url && routeOf(url);
    if (!route || (places.has(route.key) && !isOpen(places.get(route.key)))) return socket.destroy();
    socket.on('error', () => socket.destroy());
    const line = keeper.open(request, socket);
    if (!line) { socket.write('HTTP/1.1 503 Service Unavailable\r\nConnection: close\r\nContent-Length: 0\r\n\r\n'); return socket.destroySoon(); }
    socket.on('data', () => line.heard());
    inside.set(socket, route.key);
    socket.once('close', () => inside.delete(socket));
    request.url = route.below + route.query;
    return worlds.get(route.key).server.emit('upgrade', request, socket, head);
  });

  const stop = () => {
    keeper.stop();
    server.closeAllConnections();
    server.close();
    Promise.allSettled([...worlds.values()].map((w) => w.closeAll())).then(() => process.exit(0));
  };
  process.once('SIGTERM', stop);
  process.once('SIGINT', stop);
  process.once('disconnect', stop);
  console.log(`${host.host.name} ready at ${ORIGIN}/ with ${host.places.length} places`);
  if (process.send) process.send({ ready: true, key: key.did });
}

main().catch((error) => { console.error(error); process.exit(1); });
