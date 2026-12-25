'use strict';

/*
 * World B of the crossing demo on its own, for a person who runs it on their own machine (RUN-WORLD-B.md).
 *
 *   node tools/crossing-demo/start-world.js [port, default 17942]
 *
 * In the environment:
 *   CROSSING_WORLD    this world's public address, ending in "/"
 *   CROSSING_PAGE     the demo page's address; no other page may use this world
 *   CROSSING_SECRET   the agent's secret at this world, 32 characters or more, agreed with whoever runs the page
 *   CROSSING_RECORDS, CROSSING_MODERATOR and CROSSING_CONTACT   optional; see start.js
 *   CROSSING_B_SIGNING  (optional) the signature methods this world accepts; see start.js
 */

const path = require('path');
const { worldB, run, until } = require('./start');
const { LIMITS } = require('./limits');

function config(port) {
  const { CROSSING_WORLD: world, CROSSING_PAGE: page, CROSSING_SECRET: secret } = process.env;
  if (!world || !page || !secret) throw new Error('Set CROSSING_WORLD, CROSSING_PAGE and CROSSING_SECRET first; see tools/crossing-demo/RUN-WORLD-B.md');
  if (secret.length < 32) throw new Error('CROSSING_SECRET is too short: use 32 characters or more');
  const base = new URL(world);
  if (!base.pathname.endsWith('/')) throw new Error('CROSSING_WORLD must end in "/"');
  delete process.env.CROSSING_SECRET;
  return worldB({ port, base: base.href, secret, every: { pages: [new URL(page).origin], proxied: base.protocol === 'https:', limits: LIMITS } });
}

const main = async () => {
  const settings = config(Number(process.argv[2] || 17942));
  const world = await run(path.join(__dirname, 'world.js'), settings);
  console.log(`World B ${settings.base} on port ${settings.port}, for the page at ${settings.pages[0]}\nCtrl-C stops it.`);
  until([world]);
};

main().catch((error) => { console.error(error.message); process.exit(1); });
