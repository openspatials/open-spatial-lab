'use strict';

/*
 * The place directory with three hosts, on this machine.
 *
 *   node tools/places/start.js [first port] [run folder]
 *
 *   first port       the directory: open this one
 *   the next three   North host, South host and Ocean host, each a process of its own
 *   first port + 4   a page of switches that stop a host, close a place or move one, to see what the list says
 *   first port + 5   the way from South host to the directory, which one switch disturbs
 *
 * Ctrl-C stops everything.
 */

const { fork } = require('child_process');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');

const FIRST = Number(process.argv[2]) || 27960;
const RUN = path.resolve(process.argv[3] || path.join(os.tmpdir(), `osl-places-${FIRST}`));
const NAMES = ['north', 'south', 'ocean'];
const url = (index) => `http://127.0.0.1:${FIRST + index}/`;
const SWITCHES_PORT = FIRST + NAMES.length + 1;
const WAY_PORT = SWITCHES_PORT + 1;
const today = () => new Date().toISOString();

/** Each switch: what it is called when it is off and on, and what it changes in which host. `null` stops the host. */
const SWITCHES = [
  { id: 'stop', off: 'Stop South host', on: 'Start South host', host: 'south', change: null },
  { id: 'close', off: 'Close Trevi Fountain', on: 'Open Trevi Fountain again', host: 'south', change: () => ({ 'trevi-fountain': { withdrawn: { on: today(), why: 'This is a test of the list.' } } }) },
  { id: 'alter', off: 'Change the record of the Louvre on the way', on: 'Stop changing the record', way: true },
  { id: 'move', off: 'Move Stanley Park to North host', on: 'Move Stanley Park back', host: 'ocean', change: () => ({ 'stanley-park': { moved: { on: today(), to: url(1) } } }), also: { host: 'north', change: () => ({ 'stanley-park': { listed: true } }) } },
];

const children = new Map();
const changes = Object.fromEntries(NAMES.map((name) => [name, {}]));
const on = new Set();
let stopping = false;

const changesFile = (name) => path.join(RUN, `${name}-changes.json`);
const writeChanges = (name) => fs.writeFileSync(changesFile(name), JSON.stringify(changes[name]));

function start(name, file, args) {
  const log = fs.openSync(path.join(RUN, `${name}.log`), 'a');
  const child = fork(path.join(__dirname, file), args, { stdio: ['ignore', log, log, 'ipc'], env: { ...process.env, OSL_WOW_SPATIAL_DIR: path.join(RUN, name) } });
  children.set(name, child);
  return new Promise((resolve, reject) => {
    child.once('message', resolve);
    child.once('exit', (code) => {
      if (children.get(name) === child) children.delete(name);
      reject(new Error(`${name} stopped (${code}); see ${path.join(RUN, `${name}.log`)}`));
    });
  });
}
const startHost = (name) => start(name, 'host.js', [path.join(__dirname, 'hosts', `${name}.json`), String(FIRST + 1 + NAMES.indexOf(name)), changesFile(name), path.join(RUN, `${name}-key`)]);
const stop = (name) => new Promise((resolve) => {
  const child = children.get(name);
  if (!child) return resolve();
  child.once('exit', resolve);
  child.kill('SIGTERM');
  setTimeout(() => child.kill('SIGKILL'), 5000).unref();
});

async function change(name, next) {
  changes[name] = next;
  writeChanges(name);
  const child = children.get(name);
  if (!child) return;
  await new Promise((resolve) => { child.once('message', resolve); child.once('exit', resolve); child.send('changed'); });
}

async function flip(id) {
  const chosen = SWITCHES.find((s) => s.id === id);
  if (!chosen) return false;
  const turnOn = !on.has(id);
  if (chosen.way) { /* serveWay() reads `on` */ }
  else if (chosen.change === null) await (turnOn ? stop(chosen.host) : startHost(chosen.host));
  else for (const part of [chosen.also, chosen].filter(Boolean)) await change(part.host, turnOn ? part.change() : {});
  if (turnOn) on.add(id); else on.delete(id);
  return true;
}

function switchesPage() {
  const buttons = SWITCHES.map((s) => `<button name="flip" value="${s.id}">${on.has(s.id) ? s.on : s.off}</button>`).join('\n');
  return `<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>Switches</title><link rel="icon" href="data:,">
<style>body{font:1.05rem/1.5 -apple-system,system-ui,sans-serif;margin:10vh auto;max-width:30rem;padding:0 1.5rem;color:#16242b;background:#dbe5e0}form{display:grid;gap:.7rem;margin:1.5rem 0}
button{min-height:3rem;font:inherit;font-weight:600;color:#fff;background:#0a5d6c;border:0;border-radius:1.5rem;cursor:pointer}button:focus-visible{outline:3px solid #16242b;outline-offset:2px}a{color:#0a5d6c}</style>
<h1>Switches</h1><p>Press one and look at <a href="${url(0)}" target="places">the list</a>. It follows in a few seconds.</p>
<form method="post">${buttons}</form></html>`;
}

/**
 * The way between South host and the directory. It passes the list on as it is. While its switch is on, it gives the Louvre
 * the address of another world of the same host, as a thief on the way could. Only the signature shows that.
 */
function serveWay() {
  const server = http.createServer(async (request, response) => {
    try {
      const answer = await fetch(new URL('places.json', url(2)), { signal: AbortSignal.timeout(10000) });
      let body = await answer.text();
      if (on.has('alter')) {
        const list = JSON.parse(body);
        const [louvre, other] = ['Louvre', 'Eiffel Tower'].map((name) => list.places.find((p) => p.name === name));
        Object.assign(louvre, { world: other.world, enter: other.enter });
        body = JSON.stringify(list);
      }
      response.writeHead(answer.status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
      response.end(body);
    } catch { response.destroy(); }
  });
  return new Promise((resolve, reject) => server.once('error', reject).listen(WAY_PORT, '127.0.0.1', () => resolve(server)));
}

function serveSwitches() {
  let turn = Promise.resolve();
  const own = `http://127.0.0.1:${SWITCHES_PORT}`;
  const server = http.createServer((request, response) => {
    const page = (status, headers, body = '') => { response.writeHead(status, { 'Cache-Control': 'no-store', ...headers }); response.end(body); };
    if (request.method !== 'POST') return page(200, { 'Content-Type': 'text/html; charset=utf-8' }, switchesPage());
    // Only this page presses these switches, never another site open in the same browser.
    if (request.headers.origin !== own || request.headers.host !== new URL(own).host) return page(403, { 'Content-Type': 'text/plain' }, 'Only the switches page may do this.');
    let body = '';
    request.on('data', (chunk) => { body += chunk; if (body.length > 1000) request.destroy(); });
    request.on('end', () => {
      turn = turn.then(() => flip(new URLSearchParams(body).get('flip'))).then(() => page(303, { Location: '/' }), (error) => page(500, { 'Content-Type': 'text/plain' }, error.message));
    });
  });
  return new Promise((resolve, reject) => server.once('error', reject).listen(SWITCHES_PORT, '127.0.0.1', () => resolve(server)));
}

async function main() {
  fs.mkdirSync(RUN, { recursive: true });
  NAMES.forEach(writeChanges);
  const hosts = NAMES.map((name, index) => ({ name: JSON.parse(fs.readFileSync(path.join(__dirname, 'hosts', `${name}.json`), 'utf8')).host.name, url: url(index + 1) }));
  const hostsFile = path.join(RUN, 'hosts.json');
  const end = async (code) => {
    if (stopping) return;
    stopping = true;
    await Promise.all([...children.keys()].map(stop));
    process.exit(code);
  };
  process.once('SIGINT', () => end(0));
  process.once('SIGTERM', () => end(0));
  try {
    const ready = await Promise.all(NAMES.map(startHost));
    ready.forEach(({ key }, index) => { hosts[index].key = key; });
    hosts[NAMES.indexOf('south')].list_url = `http://127.0.0.1:${WAY_PORT}/`;
    fs.writeFileSync(hostsFile, JSON.stringify({ hosts }, null, 2));
    await serveWay();
    await start('directory', 'directory.js', [hostsFile, String(FIRST), path.join(RUN, 'memory.json')]);
    await serveSwitches();
  } catch (error) {
    console.error(error.message);
    return end(1);
  }
  console.log(`Open ${url(0)}\nSwitches: http://127.0.0.1:${SWITCHES_PORT}/`);
}

main();
