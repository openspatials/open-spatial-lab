'use strict';

/*
 * An agent buys something in another world: five processes on this computer.
 *
 *   node tools/agent-buys/start.js [first port, default 17950]
 *
 * The page (P), world A (P+1), world B with its shop (P+2), the agent (P+3) and the play bank (P+4). The worlds and the
 * page server are the crossing demo's (tools/crossing-demo/). Every secret is made here for this run and passed in memory.
 * AGENT_BUYS_SHOP_FILES names the folder for the shop's files; by default they go in a new temporary folder. Ctrl-C stops
 * all five.
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const crossing = require('../crossing-demo/start');

const OTHER = 'other-agent';
const here = (file) => path.join(__dirname, file);
const there = (file) => path.join(__dirname, '..', 'crossing-demo', file);
const SCRIPTS = Object.freeze({ a: there('world.js'), b: there('world.js'), agent: here('buyer.js'), bank: here('bank.js'), page: there('page.js') });

/** The settings of the five processes. */
function plan(port) {
  if (process.env.CROSSING_PUBLIC || process.env.CROSSING_B_RUN_BY) throw new Error('this demo runs on one computer only; unset CROSSING_PUBLIC and CROSSING_B_RUN_BY');
  const { a, b, agent, page } = crossing.plan(port);
  const bank = `http://127.0.0.1:${port + 4}/`;
  const every = { pages: a.pages, proxied: a.proxied, limits: a.limits };
  const shop = crossing.secret();
  const other = { id: OTHER, secret: crossing.secret() };
  const folder = process.env.AGENT_BUYS_SHOP_FILES || fs.mkdtempSync(path.join(os.tmpdir(), 'agent-buys-shop-'));
  return {
    a,
    b: {
      ...b,
      terms: undefined, // this demo is about the purchase; its world B asks nobody to agree to anything
      agents: [...b.agents, { id: other.id, secret: other.secret, scopes: ['read'] }],
      things: [{ label: 'Lantern stall', x: 2, z: 0 }, { label: 'Doorway', x: -3, z: 0 }],
      shop: { folder, bank, secret: shop, items: [{ id: 'lantern', label: 'One lantern', price: 12 }] },
    },
    agent: { ...every, port: agent.port, id: agent.ids[b.base], ids: agent.ids, start: a.base, secrets: agent.secrets, other: { id: other.id, ids: { [b.base]: other.id }, secrets: { [b.base]: other.secret } }, pace_ms: 1300 },
    bank: { ...every, port: port + 4, coins: 40, look_s: 60, shops: [{ base: b.base, secret: shop }] },
    page: { ...every, port, base: page.base, a: a.base, agent: page.agent, reach: [bank], folder: 'agent-buys', open: ['/tools/agent-buys/errand.mjs'], tell: { a: a.base, agent: page.agent, bank } },
  };
}

/** Start the demo. The check may name other `scripts`, and `change` the settings first. */
async function start(port, { scripts = {}, change = (config) => config } = {}) {
  const config = change(plan(port));
  const { started, close } = await crossing.startAll(Object.entries(SCRIPTS).map(([name, script]) => [scripts[name] || script, config[name]]));
  return { page: config.page.base, a: config.a.base, b: config.b.base, agent: config.page.agent, bank: config.page.tell.bank, folder: config.b.shop.folder, config, processes: Object.fromEntries(Object.keys(SCRIPTS).map((name, i) => [name, started[i]])), close };
}

module.exports = { start, SCRIPTS, OTHER };

if (require.main === module) {
  start(Number(process.argv[2] || 17950)).then((demo) => {
    console.log(`Open ${demo.page}\nThe shop's files: ${demo.folder}\nCtrl-C stops it.`);
    crossing.until(Object.values(demo.processes));
  }).catch((error) => { console.error(error.message); process.exit(1); });
}
