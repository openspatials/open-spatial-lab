'use strict';

/*
 * The open lines (WebSockets) of the page's server: how many there may be, how much may wait on them, and when one is dead.
 *
 * A page has three lines in the world it is in: runtime-state, events and, with ?presence=live, presence. While it walks
 * from one world to the next it can have a fourth for a moment. 200 visitors are 600 lines, or 800 at the most.
 *
 * Settings (environment):
 *   OSL_MAX_LINES              lines in all, 1200 when unset
 *   OSL_MAX_LINES_PER_ADDRESS  lines from one address, 800 when unset: a whole office of 200 visitors behind one address
 *                              gets in, and one address alone can never take every line
 *   OSL_TRUSTED_PROXIES        addresses or ranges ("10.0.0.5, 172.16.0.0/12") of the proxies in front of this server.
 *                              Only a request that comes from one of them is counted by its X-Forwarded-For; from anybody
 *                              else that header is what a caller says about itself, and it is not read. None when unset.
 *
 * Life: a page that only listens sends nothing by itself, so its silence says nothing. The world server asks every line for
 * a sign (a WebSocket ping, server.js), which a browser answers without the page. The answer passes through here. A line
 * from which nothing at all came for `idleMs`, three pings long, has nobody at its end.
 */
const net = require('net');

const DEFAULTS = Object.freeze({ lines: 1200, linesPerAddress: 800, waitingBytes: 48e6, idleMs: 75000, sweepMs: 5000, trustedProxies: '' });

function wholeNumber(name, text, fallback) {
  if (text === undefined || String(text).trim() === '') return fallback;
  const value = Number(text);
  if (!Number.isInteger(value) || value < 1) throw new Error(`${name} must be a whole number of 1 or more, not "${text}"`);
  return value;
}

function settingsFrom(env) {
  return {
    lines: wholeNumber('OSL_MAX_LINES', env.OSL_MAX_LINES, DEFAULTS.lines),
    linesPerAddress: wholeNumber('OSL_MAX_LINES_PER_ADDRESS', env.OSL_MAX_LINES_PER_ADDRESS, DEFAULTS.linesPerAddress),
    trustedProxies: env.OSL_TRUSTED_PROXIES || DEFAULTS.trustedProxies,
  };
}

/** An IPv4 address that arrives on an IPv6 socket is written ::ffff:1.2.3.4: the same machine, so the same address. */
const plain = (address) => String(address || '').trim().replace(/^::ffff:(?=\d+\.)/i, '');
/** An address as a proxy writes it: some add the port, 1.2.3.4:5678 or [2001:db8::1]:5678. */
const withoutPort = (text) => text.trim().replace(/^\[([^\]]+)\](?::\d+)?$/, '$1').replace(/^(\d+\.\d+\.\d+\.\d+):\d+$/, '$1');
const familyOf = (address) => (net.isIPv6(address) ? 'ipv6' : 'ipv4');

function proxyList(text) {
  const list = new net.BlockList();
  for (const entry of String(text).split(',').map((part) => part.trim()).filter(Boolean)) {
    const [address, bits, more] = entry.split('/'), most = net.isIPv6(address) ? 128 : 32;
    if (!net.isIP(address) || more !== undefined || (bits !== undefined && !(/^\d+$/.test(bits) && Number(bits) <= most))) {
      throw new Error(`OSL_TRUSTED_PROXIES: "${entry}" is not an address or a range`);
    }
    if (bits === undefined) list.addAddress(address, familyOf(address));
    else list.addSubnet(address, Number(bits), familyOf(address));
  }
  return list;
}

/** What one visitor's machine is counted by. An IPv6 machine has a whole /64 network of addresses to itself. */
function countedAs(address) {
  if (!net.isIPv6(address)) return address;
  const [front, back] = address.split('%')[0].split('::'), left = front ? front.split(':') : [], right = back ? back.split(':') : [];
  const groups = back === undefined ? left : [...left, ...Array(Math.max(0, 8 - left.length - right.length)).fill('0'), ...right];
  return `${groups.slice(0, 4).map((group) => parseInt(group, 16).toString(16)).join(':')}::/64`;
}

function createLineKeeper(options = {}, env = process.env) {
  const limits = { ...DEFAULTS, ...settingsFrom(env), ...options };
  const trusted = proxyList(limits.trustedProxies);
  const isTrusted = (address) => net.isIP(address) !== 0 && trusted.check(address, familyOf(address));
  const lines = new Set(), perAddress = new Map();
  let waiting = 0;

  /** The visitor's address: the nearest one, from this server outward, that is not a trusted proxy. */
  function addressOf(request) {
    let address = plain(request.socket.remoteAddress);
    const named = String(request.headers['x-forwarded-for'] || '').split(',');
    while (named.length && isTrusted(address)) {
      const before = plain(withoutPort(named.pop()));
      if (!net.isIP(before)) break;
      address = before;
    }
    return countedAs(address);
  }

  function drop(line) {
    if (!lines.delete(line)) return;
    waiting -= line.waiting;
    const left = perAddress.get(line.address) - 1;
    if (left) perAddress.set(line.address, left); else perAddress.delete(line.address);
  }
  const letGo = (line) => { drop(line); line.page.destroy(); };

  function measure(line) {
    let now = 0;
    for (const socket of [line.page, line.world]) if (socket) now += socket.writableLength + socket.readableLength;
    waiting += now - line.waiting;
    if (now === 0) line.behindSince = null; else line.behindSince ??= performance.now();
    line.waiting = now;
  }
  /** Over the limit for all lines together, the reader who has been behind the longest goes first. One who reads catches up. */
  function keepWithinBytes() {
    if (waiting <= limits.waitingBytes) return;
    for (const line of lines) measure(line);
    for (const line of [...lines].filter((one) => one.waiting).sort((a, b) => a.behindSince - b.behindSince)) {
      if (waiting <= limits.waitingBytes) return;
      letGo(line);
    }
  }

  const sweep = setInterval(() => {
    const now = performance.now();
    for (const line of lines) if (now - line.heardAt > limits.idleMs) letGo(line); else measure(line);
    keepWithinBytes();
  }, limits.sweepMs);
  sweep.unref();

  return {
    limits,
    /** A line for this request, or null when there is no room for one more. */
    open(request, page) {
      const address = addressOf(request), held = perAddress.get(address) || 0;
      if (lines.size >= limits.lines || held >= limits.linesPerAddress) return null;
      const line = {
        address, page, world: null, waiting: 0, behindSince: null, heardAt: performance.now(),
        /** Something came from the page. */
        heard() { line.heardAt = performance.now(); },
        /** Something was passed on, or a side has caught up. */
        passed() { if (lines.has(line)) { measure(line); keepWithinBytes(); } },
      };
      lines.add(line);
      perAddress.set(address, held + 1);
      page.once('close', () => drop(line));
      return line;
    },
    stop() { clearInterval(sweep); },
  };
}

module.exports = { createLineKeeper };
