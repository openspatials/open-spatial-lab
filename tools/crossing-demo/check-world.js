'use strict';

/*
 * A demo world for check.js, in its own process like the real one. CROSSING_FAULTS, when set, holds exact edits of the
 * world server and the door. Asked over the process channel, it reports all this world received (requests, bodies, stream
 * messages) and all it kept or printed.
 */

const path = require('path');
const { loadMutant } = require('../arch-i1/lib');
const { serverModule } = require('../arch-i6/lab');

const faults = JSON.parse(process.env.CROSSING_FAULTS || '{}');
delete process.env.CROSSING_FAULTS;
const DEMO = path.join('tools', 'crossing-demo');
const common = faults.limits ? { './common': loadMutant(path.join(DEMO, 'common.js'), [], { './limits': loadMutant(path.join(DEMO, 'limits.js'), faults.limits) }) } : {};
const { main } = faults.door || faults.limits ? loadMutant(path.join(DEMO, 'world.js'), faults.door || [], common) : require('./world');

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
    if (m !== 'report') return;
    process.send({
      received: received.map(({ chunks, ...entry }) => { const all = Buffer.concat(chunks); return { ...entry, body: entry.headers.upgrade ? streamText(all) : all.toString('utf8') }; }),
      kept: { decisions: built.auth.decisions(), grants: built.auth.grants.records(), trust: built.auth.trust.list(), joins: built.handshake.records(), present: built.runtime.getWowWorld().users.active_user_count, events: built.runtime.eventsSince(0).events, world: built.runtime.getDebugState() },
      printed,
    });
  });
  return built;
}

main(createServer).catch((error) => { console.error(error); process.exit(1); });
