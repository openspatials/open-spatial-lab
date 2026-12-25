'use strict';

/*
 * The place directory: the page that lists real places, and the same list as data.
 *
 *   node tools/places/directory.js <hosts file> <port> [memory file]
 *
 *   GET /              the page (web/places/)
 *   GET /places.json   the list, for the page and for agents
 *
 * The hosts file names each host's public key. A list or a record that did not arrive as its host signed it is not believed
 * (web/places/signed-list.mjs).
 *
 * It asks each host for its places when somebody asks for the list, and at most once in FRESH_MS. A host that does not
 * answer keeps its places in the list, marked offline, from what it said last (the memory file outlives a restart). A host
 * that is only slow counts as offline the second time in a row that it takes longer than TIMEOUT_MS.
 */

const fs = require('fs');
const http = require('http');
const path = require('path');

const WEB = path.resolve(__dirname, '..', '..', 'web');
const VENDOR = path.resolve(__dirname, '..', '..', 'runtime', 'um-core', 'public');
const FRESH_MS = 2000;
/** A host that never answered before gets three times as long. */
const TIMEOUT_MS = 4000;
/** Once there is a list, nobody waits longer than this for a slow host; they get the last list. */
const PATIENCE_MS = 1000;
const MOST_BYTES = 2_000_000;
const TYPES = { '.html': 'text/html', '.mjs': 'text/javascript', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml', '.json': 'application/json' };
const KNOWN = JSON.parse(fs.readFileSync(path.join(__dirname, 'known-ids.json'), 'utf8'));

async function readJson(url, timeoutMs) {
  const response = await fetch(url, { signal: AbortSignal.timeout(timeoutMs), redirect: 'error' });
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  const chunks = [];
  let size = 0;
  for await (const chunk of response.body) {
    size += chunk.length;
    if (size > MOST_BYTES) throw new Error('the answer is too long');
    chunks.push(chunk);
  }
  return JSON.parse(Buffer.concat(chunks).toString('utf8'));
}

async function createDirectory({ hosts, memoryFile = null, timeoutMs = TIMEOUT_MS, freshMs = FRESH_MS, patienceMs = PATIENCE_MS }) {
  const { readHost, asOffline, asDoubtful, changedEntries, recall, dropped, placeList } = await import('../../web/places/place-list.mjs');
  const { readSigned } = await import('../../web/places/signed-list.mjs');
  let memory = {};
  try { memory = JSON.parse(fs.readFileSync(memoryFile, 'utf8')); } catch { /* nothing remembered yet */ }
  const slow = new Set();
  let reading = null;
  let readAt = -Infinity;
  let list = null;

  /** `list_url` is where the list is read, when that is not {url}places.json. */
  async function readOne({ list_url, ...host }) {
    const before = memory[host.url] ?? { last_seen: null, entries: [] };
    const on = new Date().toISOString();
    try {
      const answer = await readSigned(await readJson(list_url ?? new URL('places.json', host.url), before.last_seen ? timeoutMs : 3 * timeoutMs), host, { after: before.as_of });
      slow.delete(host.url);
      if (!answer.ok) return { host: { ...host, state: 'unconfirmed', why: answer.why, last_seen: before.last_seen }, entries: asDoubtful(before.entries, answer.why) };
      const now = { ...host, last_seen: on };
      const entries = recall(before.entries, [...readHost(answer, now, KNOWN), ...changedEntries(answer.changed, now, KNOWN)]);
      memory[host.url] = { last_seen: on, as_of: answer.as_of, entries: [...entries, ...dropped(before.entries, entries, on)] };
      return { host: { ...host, state: 'online', last_seen: on }, entries: memory[host.url].entries };
    } catch (error) {
      if (error.name === 'TimeoutError' && before.last_seen && !slow.has(host.url)) {
        slow.add(host.url);
        return { host: { ...host, state: 'online', last_seen: before.last_seen }, entries: before.entries };
      }
      return { host: { ...host, state: 'offline', last_seen: before.last_seen }, entries: asOffline(before.entries) };
    }
  }

  async function read() {
    const answers = await Promise.all(hosts.map(readOne));
    if (memoryFile) fs.writeFileSync(memoryFile, JSON.stringify(memory));
    list = {
      about: 'Real places, and the hosts that run a world for each. Every claim is the host\'s own: no host has shown that a place belongs to it. `record` is the claim as its host signed it; the host\'s key is in `hosts`.',
      how: 'For a place with state "open": read `contents` for what is in its world and `claims` at `asks` for what it asks a visitor for. `enter` is where a visitor starts.',
      place_data: { source: 'Overture Maps Foundation', release: KNOWN.release, licence: KNOWN.licence },
      hosts: answers.map(({ host }) => host),
      places: placeList(answers.flatMap(({ entries }) => entries), hosts),
    };
    readAt = Date.now();
    return list;
  }

  /** The list, read again when it is older than FRESH_MS. Requests at the same time share one reading. */
  function current() {
    if (list && Date.now() - readAt < freshMs) return Promise.resolve(list);
    reading ??= read().finally(() => { reading = null; });
    if (!list) return reading;
    let timer;
    return Promise.race([reading, new Promise((resolve) => { timer = setTimeout(resolve, patienceMs, list); })]).finally(() => clearTimeout(timer));
  }

  const server = http.createServer(async (request, response) => {
    const end = (status, type, body) => {
      response.writeHead(status, { 'Content-Type': `${type}; charset=utf-8`, 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' });
      response.end(request.method === 'HEAD' ? undefined : body);
    };
    try {
      if (!['GET', 'HEAD'].includes(request.method)) return end(405, 'text/plain', 'This list is read only.');
      const { pathname } = new URL(request.url, 'http://directory');
      if (pathname === '/places.json') {
        response.setHeader('Access-Control-Allow-Origin', '*');
        return end(200, 'application/json', JSON.stringify(await current()));
      }
      const [root, below] = pathname.startsWith('/vendor/universal-manifest/') ? [VENDOR, pathname.slice('/vendor/universal-manifest'.length)] : [WEB, pathname === '/' ? '/places/index.html' : pathname];
      const file = path.join(root, path.normalize(decodeURIComponent(below)));
      const type = TYPES[path.extname(file)];
      if (!type || !file.startsWith(root + path.sep) || !fs.existsSync(file)) return end(404, 'text/plain', 'Not found');
      return end(200, type, fs.readFileSync(file));
    } catch (error) {
      return end(400, 'text/plain', 'This request could not be read.');
    }
  });
  return { server, current };
}

module.exports = { createDirectory };

if (require.main === module) {
  const [hostsFile, port, memoryFile] = process.argv.slice(2);
  const { hosts } = JSON.parse(fs.readFileSync(hostsFile, 'utf8'));
  createDirectory({ hosts, memoryFile }).then(({ server }) => server.listen(Number(port), '127.0.0.1', () => {
    console.log(`Place directory ready at http://127.0.0.1:${port}/`);
    if (process.send) process.send('ready');
  }));
  process.once('disconnect', () => process.exit(0));
}
