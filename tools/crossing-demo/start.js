'use strict';

/*
 * The crossing demo: a person, and then an agent, crossing between two worlds.
 *
 *   node tools/crossing-demo/start.js [first port, default 17940]
 *
 * Starts four processes on 127.0.0.1 and prints the page to open: the page (P), world A (P+1), world B (P+2) and the
 * errand agent (P+3). Each world makes its own signing key when it starts. The agent's secrets are made here for this
 * run and passed in memory. Ctrl-C stops all four.
 *
 * CROSSING_PUBLIC, when set, holds the four public addresses in that order, separated by spaces, each ending in "/":
 * the parts then name themselves by those, behind a proxy that forwards each to its port.
 *
 * CROSSING_B_RUN_BY, when set, says that another person runs world B (start-world.js, at the third address) and names them
 * on the page. World B is then not started here. CROSSING_B_SECRET holds the agent's secret at that world.
 */

const crypto = require('crypto');
const path = require('path');
const { fork } = require('child_process');
const { LIMITS } = require('./limits');

const AGENT = 'errand-agent';
const secret = () => crypto.randomBytes(24).toString('base64url');

/** World B's settings, for this demo's own world B and for one that another person runs. */
function worldB({ port, base, secret: agentSecret, every }) {
  return {
    role: 'b', port, base, title: 'World B', ...every,
    asks: [
      { name: 'avatar', required: true },
      { name: 'preferences', required: true },
      { name: 'display_name', required: false },
      { name: 'no_adverts', required: false, terms: 'one sponsor sign stays at the gate; the market adverts are left out.' },
    ],
    agents: [{ id: AGENT, secret: agentSecret, scopes: ['read'] }],
    things: [{ label: 'Lantern stall', x: -2.5, z: -1 }, { label: 'Order board', x: 0, z: 1.5 }, { label: 'Price sign', x: 2.5, z: -1, properties: { price: 12 } }],
    board: 'Order board',
    adverts: [{ label: 'Sponsor sign at the gate', stays: true }, { label: 'Lamp oil advert' }, { label: 'Night tour advert' }],
  };
}

/** The settings of the four processes. World B's are null when another person runs it. */
function plan(port) {
  const [page, a, b, agent] = process.env.CROSSING_PUBLIC ? process.env.CROSSING_PUBLIC.split(' ').map((u) => new URL(u).href) : [0, 1, 2, 3].map((n) => `http://127.0.0.1:${port + n}/`);
  const every = { pages: [new URL(page).origin], proxied: Boolean(process.env.CROSSING_PUBLIC), limits: LIMITS };
  const runBy = process.env.CROSSING_B_RUN_BY || null;
  if (runBy && !process.env.CROSSING_B_SECRET) throw new Error('CROSSING_B_SECRET is not set: the agent needs its secret at the world B that ' + runBy + ' runs');
  const secrets = { [a]: secret(), [b]: runBy ? process.env.CROSSING_B_SECRET : secret() };
  return {
    a: {
      role: 'a', port: port + 1, base: a, title: 'World A', ...every,
      asks: [{ name: 'display_name', required: false }],
      agents: [{ id: AGENT, secret: secrets[a], scopes: ['read', 'enter'] }],
      things: [{ label: 'Fountain', x: -3, z: 0 }, { label: 'Doorway', x: 3, z: 0 }],
      portals: [{ on: 'Doorway', to: b, label: 'To World B' }],
    },
    b: runBy ? null : worldB({ port: port + 2, base: b, secret: secrets[b], every }),
    agent: { port: port + 3, id: AGENT, ...every, start: a, secrets, board: 'Order board', sign: 'Price sign' },
    page: { port, base: page, ...every, a, agent, reach: [b], b_run_by: runBy },
  };
}

function run(script, config) {
  const child = fork(script, [], { env: { ...process.env, CROSSING_CONFIG: JSON.stringify(config) }, stdio: ['ignore', 'inherit', 'inherit', 'ipc'] });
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

/** Start the demo. The check may name another `worldScript`, and `change` the settings first. */
async function start(port, { worldScript = path.join(__dirname, 'world.js'), change = (config) => config } = {}) {
  const config = change(plan(port));
  const tried = await Promise.allSettled([
    run(worldScript, config.a), ...(config.b ? [run(worldScript, config.b)] : []),
    run(path.join(__dirname, 'agent.js'), config.agent), run(path.join(__dirname, 'page.js'), config.page),
  ]);
  const started = tried.filter((t) => t.status === 'fulfilled').map((t) => t.value);
  const failed = tried.find((t) => t.status === 'rejected');
  if (failed) { await stopAll(started); throw failed.reason; }
  return { page: config.page.base, a: config.a.base, b: config.page.reach[0], agent: config.page.agent, processes: started, close: () => stopAll(started) };
}

module.exports = { start, worldB, run, until, AGENT };

if (require.main === module) {
  const port = Number(process.argv[2] || 17940);
  start(port).then((demo) => {
    console.log(`Open ${demo.page}\nWorld A ${demo.a}\nWorld B ${demo.b}\nCtrl-C stops it.`);
    until(demo.processes);
  }).catch((error) => { console.error(error.message); process.exit(1); });
}
