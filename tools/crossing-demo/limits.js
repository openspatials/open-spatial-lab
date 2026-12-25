'use strict';

/*
 * What strangers may use up: requests and open streams, per address and for everyone, and the sizes and lives of what a
 * world keeps (world.js reads those). Behind a proxy the address is the last one in X-Forwarded-For, the one our proxy
 * wrote; what a caller put before it is not believed. Addresses are held in memory for the count and written nowhere.
 *
 * All visitors' agents share the agent's one address, so `streams.each` leaves room for `errands.all`. An errand costs that
 * address about five requests at world A, so what one caller may ask of the agent (`agent`) is less than `requests`.
 */

const LIMITS = Object.freeze({
  requests: { per_s: 20, burst: 400 },
  everyone: { per_s: 200, burst: 2000 },
  agent: { per_s: 2, burst: 60 },
  streams: { each: 420, all: 1000 },
  passes: { each: 150, all: 1000 },
  errands: { each: 100, all: 400 },
  orders: 60,
  order_s: 900,
  pass_s: 900,
  sweep_s: 5,
});
const ADDRESSES = 10000;

/** One caller's address; an IPv6 caller is its /64 network, which one person usually holds whole. */
function network(address) {
  const plain = String(address || '').trim().replace(/^::ffff:(?=\d+\.)/, '');
  if (!plain.includes(':')) return plain;
  const [head, tail] = plain.split('::');
  const first = head.split(':');
  const missing = tail === undefined ? 0 : 8 - first.length - tail.split(':').length;
  return [...first, ...Array(Math.max(0, missing)).fill('0'), ...(tail || '').split(':')].slice(0, 4).map((part) => part || '0').join(':');
}

function bucket({ per_s, burst }, now) {
  let left = burst;
  let at = now();
  return () => {
    left = Math.min(burst, left + ((now() - at) / 1000) * per_s);
    at = now();
    if (left < 1) return false;
    left -= 1;
    return true;
  };
}

function createLimits(settings, { proxied = false, now = Date.now } = {}) {
  const everyone = bucket(settings.everyone, now);
  const callers = new Map();
  const askers = new Map();
  const streams = new Map();
  let open = 0;

  const callerOf = (req) => network((proxied && String(req.headers['x-forwarded-for'] || '').split(',').pop().trim()) || req.socket.remoteAddress);

  function takes(known, rate, req) {
    const caller = callerOf(req);
    const take = known.get(caller) || bucket(rate, now);
    known.delete(caller);
    known.set(caller, take);
    if (known.size > ADDRESSES) known.delete(known.keys().next().value);
    return take();
  }
  const request = (req) => takes(callers, settings.requests, req) && everyone();
  /** Whether a caller may ask the agent for one more thing. */
  const work = (req) => takes(askers, settings.agent || settings.requests, req);

  function stream(req, socket) {
    const caller = callerOf(req);
    const held = streams.get(caller) || 0;
    if (open >= settings.streams.all || held >= settings.streams.each) return false;
    open += 1;
    streams.set(caller, held + 1);
    socket.once('close', () => {
      open -= 1;
      if (streams.get(caller) > 1) streams.set(caller, streams.get(caller) - 1); else streams.delete(caller);
    });
    return true;
  }

  /** Whether a caller may hold one more of `held`, a list of things that each name their `caller`. */
  const room = (held, { each, all }, caller) => held.length < all && held.filter((one) => one.caller === caller).length < each;

  return { request, work, stream, callerOf, room };
}

module.exports = { LIMITS, createLimits, network };
