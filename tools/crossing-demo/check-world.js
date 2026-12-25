'use strict';

/*
 * A demo world for check.js, in its own process like the real one. CROSSING_FAULTS, when set, holds exact edits of the
 * world server and the door. Asked over the process channel, it reports all this world received (requests, bodies, stream
 * messages) and all it kept or printed; asked with { touch }, it changes one node.
 */

const path = require('path');
const { loadMutant } = require('../arch-i1/lib');
const { serverModule } = require('../arch-i6/lab');

const faults = JSON.parse(process.env.CROSSING_FAULTS || '{}');
delete process.env.CROSSING_FAULTS;
const DEMO = path.join('tools', 'crossing-demo');
const BOOK = path.join('runtime', 'world-server', 'src', 'known-visitors.js');
const altered = {
  ...(faults.limits ? { './common': loadMutant(path.join(DEMO, 'common.js'), [], { './limits': loadMutant(path.join(DEMO, 'limits.js'), faults.limits) }) } : {}),
  ...(faults.book ? { '../../runtime/world-server/src/known-visitors': loadMutant(BOOK, faults.book) } : {}),
  ...(faults.shop ? { '../agent-buys/shop': loadMutant(path.join('tools', 'agent-buys', 'shop.js'), faults.shop) } : {}),
};
const { main } = faults.door || faults.limits || faults.book || faults.shop ? loadMutant(path.join(DEMO, 'world.js'), faults.door || [], altered) : require('./world');

const received = [];
const printed = [];
for (const name of ['log', 'warn', 'error']) {
  const real = console[name];
  console[name] = (...args) => { printed.push(args.map(String).join(' ')); real.apply(console, args); };
}

/** The text messages in the bytes of a client's stream (RFC 6455 §5.2, masked, short ones only). */
function streamText(bytes) {
  const out = [];
  for (let at = 0; at + 6 <= bytes.length;) {
    const short = bytes[at + 1] & 0x7f;
    const head = short === 126 ? 4 : 2;
    const size = short === 126 ? bytes.readUInt16BE(at + 2) : short;
    const mask = bytes.subarray(at + head, at + head + 4);
    out.push(Buffer.from(bytes.subarray(at + head + 4, at + head + 4 + size)).map((b, i) => b ^ mask[i % 4]).toString('utf8'));
    at += head + 4 + size;
  }
  return out;
}

/** Change a node, so that the world sends an event about it. */
function touch(runtime, label) {
  const flat = { form: 'flat' };
  const ids = runtime.getSpatialNode('1', runtime.getSpatialDescriptor('1').rootNodeID, flat).children;
  const node = ids.map((id) => runtime.getSpatialNode('1', id, flat)).find((n) => n.label === label);
  return { ok: runtime.updateSpatialNode('1', node.id, { label, localTransform: node.localTransform, properties: { ...node.properties, touched: Date.now() } }, flat).ok, id: node.id };
}

function createServer(role, config) {
  const built = serverModule(faults).createServer(role, config);
  const { emit } = built.server;
  built.server.emit = function record(type, req, socket) {
    if (type === 'request' || type === 'upgrade') {
      const entry = { method: req.method, url: req.url, headers: { ...req.headers }, chunks: [] };
      received.push(entry);
      if (type === 'upgrade') socket.on('data', (chunk) => entry.chunks.push(chunk));
      else {
        const { push } = req;
        req.push = function kept(chunk, encoding) { if (chunk) entry.chunks.push(Buffer.from(chunk)); return push.call(this, chunk, encoding); };
      }
    }
    return emit.apply(this, arguments);
  };
  process.on('message', (m) => {
    if (m && m.touch) return process.send(touch(built.runtime, m.touch));
    if (m !== 'report') return;
    process.send({
      received: received.map(({ chunks, ...entry }) => { const all = Buffer.concat(chunks); return { ...entry, body: entry.headers.upgrade ? streamText(all) : all.toString('utf8') }; }),
      kept: { decisions: built.auth.decisions(), grants: built.auth.grants.records(), trust: built.auth.trust.list(), joins: built.handshake.records(), agreements: built.handshake.agreements ? built.handshake.agreements.count() : 0, present: built.runtime.getWowWorld().users.active_user_count, events: built.runtime.eventsSince(0).events, world: built.runtime.getDebugState(), door: built.door.kept() },
      printed,
    });
  });
  return built;
}

main(createServer).catch((error) => { console.error(error); process.exit(1); });
