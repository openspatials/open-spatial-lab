'use strict';

/*
 * The crossing demo: a person, and then an agent, crossing between two worlds.
 *
 *   node tools/crossing-demo/start.js [first port, default 17940]
 *
 * Starts five processes on 127.0.0.1 and prints the page to open: the page (P), world A (P+1), world B (P+2), the errand
 * agent (P+3) and world C (P+4), which nobody enters without adverts. Each world makes its own signing key when it starts.
 * The agent's secrets are made here for this run and passed in memory. Ctrl-C stops all five.
 *
 * CROSSING_PUBLIC, when set, holds the five public addresses in that order, separated by spaces, each ending in "/":
 * the parts then name themselves by those, behind a proxy that forwards each to its port.
 *
 * Each world takes one-time and lasting visits (world.js). Its known visitors and bans end with it, unless CROSSING_RECORDS
 * names a folder for them. CROSSING_CONTACT is whom a banned visitor may write to. CROSSING_MODERATOR is a secret of 32
 * characters or more that opens the moderator's routes.
 *
 * CROSSING_B_RUN_BY, when set, says that another person runs world B (start-world.js, at the third address) and names them
 * on the page. World B is then not started here. CROSSING_B_SECRET holds the agent's secret at that world.
 *
 * CROSSING_B_SIGNING, when set, is world B's list of signature methods, best first, separated by spaces. The default is
 * "ES384 Ed25519"; "ES384" alone turns away a visitor who has only an old key.
 */

const crypto = require('crypto');
const path = require('path');
const { fork } = require('child_process');
const { LIMITS } = require('./limits');

const METHODS = ['ES384', 'Ed25519'];
const secret = () => crypto.randomBytes(24).toString('base64url');
/** The agent's ID at a world, made from its secret there: both sides can work it out, and no two worlds have the same. */
const agentId = (agentSecret) => 'agent-' + crypto.scryptSync(agentSecret, 'the agent\'s ID at this world', 12).toString('hex');

/** What a world's owner may set in the environment: where it keeps its records, its moderator's secret and its contact. */
function ownersChoices(role) {
  const { CROSSING_RECORDS: records, CROSSING_MODERATOR: moderator, CROSSING_CONTACT: contact } = process.env;
  if (moderator && moderator.length < 32) throw new Error('CROSSING_MODERATOR is too short: use 32 characters or more');
  return { records: records ? path.resolve(records, role) : null, moderator: moderator || null, contact: contact || null };
}

/** World B's settings, for this demo's own world B and for one that another person runs. */
function worldB({ port, base, secret: agentSecret, every }) {
  return {
    role: 'b', port, base, title: 'World B', ...every, ...ownersChoices('b'), demo: true,
    visits: { takes: ['one-time', 'lasting'], newcomers: true },
    signing_methods: process.env.CROSSING_B_SIGNING ? process.env.CROSSING_B_SIGNING.split(' ') : METHODS,
    asks: [
      { name: 'avatar', required: true },
      { name: 'preferences', required: true },
      { name: 'display_name', required: false },
    ],
    terms: require('./terms/world-b.json'),
    agents: [{ id: agentId(agentSecret), secret: agentSecret, scopes: ['read'] }],
    things: [
      { label: 'Night market', x: -3.2, z: -2.4, inside: [{ label: 'Silk stall', x: 0, z: 0 }] },
      { label: 'Advert board', x: 0, z: -2.4, properties: { practice: 'adverts' } },
      { label: 'Story stage', x: 3.2, z: -2.4 },
      { label: 'Lantern stall', x: -1.9, z: -0.3 }, { label: 'Price sign', x: 1.9, z: -0.3, properties: { price: 12 } },
      { label: 'Order board', x: 0, z: 1.4 },
    ],
    board: 'Order board',
  };
}

/** World C: adverts are the price of entry. The demo shows its answer; the walk goes on in world B. */
function worldC({ port, base, every }) {
  return {
    role: 'lobby', port, base, title: 'World C', ...every, ...ownersChoices('c'),
    signing_methods: METHODS,
    visits: { takes: ['one-time', 'lasting'], newcomers: true },
    asks: [{ name: 'display_name', required: false }],
    terms: require('./terms/world-c.json'),
    agents: [],
    things: [{ label: 'Big screen', x: 0, z: 0, properties: { practice: 'adverts' } }],
  };
}

/** The settings of the five processes. World B's are null when another person runs it. */
function plan(port) {
  const [page, a, b, agent, c] = process.env.CROSSING_PUBLIC ? process.env.CROSSING_PUBLIC.split(' ').map((u) => new URL(u).href) : [0, 1, 2, 3, 4].map((n) => `http://127.0.0.1:${port + n}/`);
  const every = { pages: [new URL(page).origin], proxied: Boolean(process.env.CROSSING_PUBLIC), limits: LIMITS };
  const runBy = process.env.CROSSING_B_RUN_BY || null;
  if (runBy && !process.env.CROSSING_B_SECRET) throw new Error('CROSSING_B_SECRET is not set: the agent needs its secret at the world B that ' + runBy + ' runs');
  const secrets = { [a]: secret(), [b]: runBy ? process.env.CROSSING_B_SECRET : secret() };
  return {
    a: {
      role: 'a', port: port + 1, base: a, title: 'World A', ...every, ...ownersChoices('a'), demo: true,
      visits: { takes: ['one-time', 'lasting'], newcomers: true },
      signing_methods: METHODS,
      asks: [{ name: 'display_name', required: false }],
      agents: [{ id: agentId(secrets[a]), secret: secrets[a], scopes: ['read', 'enter'] }],
      things: [{ label: 'Fountain', x: -3, z: 0 }, { label: 'Door to World B', x: 3, z: 0.9 }, { label: 'Door to World C', x: 3, z: -1.7 }],
      portals: [{ on: 'Door to World B', to: b, label: 'To World B' }, { on: 'Door to World C', to: c, label: 'To World C' }],
    },
    b: runBy ? null : worldB({ port: port + 2, base: b, secret: secrets[b], every }),
    c: worldC({ port: port + 4, base: c, every }),
    agent: { port: port + 3, ids: Object.fromEntries(Object.entries(secrets).map(([world, s]) => [world, agentId(s)])), ...every, start: a, secrets, board: 'Order board', sign: 'Price sign' },
    page: { port, base: page, ...every, a, agent, reach: [b, c], b_run_by: runBy },
  };
}

function run(script, config) {
  const child = fork(script, [], { env: { ...process.env, CROSSING_MODERATOR: undefined, CROSSING_CONFIG: JSON.stringify(config) }, stdio: ['ignore', 'inherit', 'inherit', 'ipc'] });
  return new Promise((resolve, reject) => {
    child.once('message', (m) => resolve({ child, ...m }));
    child.once('error', reject);
    child.once('exit', (code) => reject(new Error(`${path.basename(script)} stopped before it was ready (${code})`)));
  });
}

async function stopAll(started) {
  await Promise.all(started.map(({ child }) => (child.exitCode !== null || child.signalCode ? null : new Promise((resolve) => { child.once('exit', resolve); child.kill('SIGTERM'); }))));
}

/** Run until a signal, or until one part stops; then stop the rest. */
function until(processes) {
  let stopping = false;
  const stop = () => { stopping = true; stopAll(processes).then(() => process.exit(0)); };
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
  for (const { child, ready } of processes) child.once('exit', () => { if (stopping) return; console.error(`${ready} stopped; stopping the rest.`); stop(); });
}

/** Start each [script, settings] in a process of its own; if one does not start, stop them all. */
async function startAll(parts) {
  const tried = await Promise.allSettled(parts.map(([script, config]) => run(script, config)));
  const started = tried.filter((t) => t.status === 'fulfilled').map((t) => t.value);
  const failed = tried.find((t) => t.status === 'rejected');
  if (failed) { await stopAll(started); throw failed.reason; }
  return { started, close: () => stopAll(started) };
}

/** Start the demo. The check may name another `worldScript`, and `change` the settings first. */
async function start(port, { worldScript = path.join(__dirname, 'world.js'), change = (config) => config } = {}) {
  const config = change(plan(port));
  const { started, close } = await startAll([
    [worldScript, config.a], ...(config.b ? [[worldScript, config.b]] : []),
    [path.join(__dirname, 'agent.js'), config.agent], [path.join(__dirname, 'page.js'), config.page], [worldScript, config.c],
  ]);
  return { page: config.page.base, a: config.a.base, b: config.page.reach[0], c: config.page.reach[1], agent: config.page.agent, agentIds: config.agent.ids, processes: started, close };
}

module.exports = { start, plan, startAll, worldB, run, until, secret };

if (require.main === module) {
  const port = Number(process.argv[2] || 17940);
  start(port).then((demo) => {
    console.log(`Open ${demo.page}\nWorld A ${demo.a}\nWorld B ${demo.b}\nWorld C ${demo.c}\nCtrl-C stops it.`);
    until(demo.processes);
  }).catch((error) => { console.error(error.message); process.exit(1); });
}
