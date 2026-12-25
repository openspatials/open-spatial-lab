'use strict';

/*
 * B1 and B2 of check.js, in headless Chrome for Testing (CHROME_FOR_TESTING names the binary; otherwise
 * tools/find-browser.mjs looks for it). B1 is the page as a newcomer uses it, by its buttons only, on a wide and a narrow
 * screen: Ada first keeps back something World B needs, is told so, ticks it again and goes on to the end. B2 reads who
 * runs each world.
 */

const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');
const { pathToFileURL } = require('url');
const { ROOT } = require('../arch-i1/lib');

const SCREENS = [{ name: 'wide', width: 1280, height: 900 }, { name: 'narrow', width: 390, height: 844 }];

async function chrome() {
  const file = process.env.CHROME_FOR_TESTING || (await import(pathToFileURL(path.join(ROOT, 'tools', 'find-browser.mjs')).href)).findBrowser();
  const version = spawnSync(file, ['--version'], { encoding: 'utf8' }).stdout.trim();
  if (!version.startsWith('Google Chrome for Testing')) throw new Error(file + ' is not Chrome for Testing: ' + version);
  return { file, version };
}

async function newcomer(page, demo, screen, shoot) {
  const wrong = [];
  const origins = new Set();
  page.on('request', (r) => { if (/^(http|ws)/.test(r.url())) origins.add(new URL(r.url()).origin); if (/access_token|did:key|guest-/.test(r.url())) wrong.push('an address names the visitor: ' + r.url()); });
  page.on('pageerror', (e) => wrong.push('page error: ' + e.message));
  page.on('console', (m) => { if (m.type() === 'error' && !(m.location().url === demo.b + 'wow/user' && /403/.test(m.text()))) wrong.push('console: ' + m.text()); });
  await page.setViewport(screen);
  await page.goto(demo.page, { waitUntil: 'networkidle0' });
  const press = async (step) => {
    await page.waitForFunction((n) => document.querySelectorAll('#steps .past').length === n - 1 && document.querySelector('.now button:enabled'), { timeout: 8000 }, step);
    await page.click('.now button');
  };
  const said = async (step, words) => {
    await page.waitForFunction((n) => document.querySelectorAll('#steps .past').length === n || !document.getElementById('problem').hidden, { timeout: 12000 }, step).catch(() => {});
    const text = await page.$$eval('#steps > li', (cards, n) => cards[n - 1].innerText, step);
    const problem = await page.$eval('#problem', (p) => (p.hidden ? '' : p.textContent));
    if (problem || !words.test(text)) throw new Error(`step ${step} says ${JSON.stringify(problem || text)}`);
  };
  try {
    await shoot('1-start');
    await press(1); await said(1, /World A got the one thing it asked for/);
    if (!/one sponsor sign stays at the gate/.test(await page.$eval('.now', (c) => c.innerText))) wrong.push('the terms are not shown before the join');
    await shoot('2-asks');
    await page.click('input[name=avatar]');
    await press(2);
    await page.waitForFunction(() => /World B said no. It needs: her avatar/.test(document.getElementById('problem').textContent), { timeout: 8000 });
    await page.click('input[name=avatar]');
    await press(2); await said(2, /in part\. 2 adverts are gone, but the sponsor sign stays/);
    await page.$$eval('#steps .past summary', (all) => all[1].click());
    if (!/1.72 m tall, captions on[\s\S]*Never sent\s+her age, her home address/i.test(await page.$$eval('#steps > li', (c) => c[1].innerText))) wrong.push('the page does not show what was never sent');
    await shoot('3-crossed');
    await press(3); await said(3, /World B knows whose agent it is/);
    await press(4); await said(4, /One lantern is on the order board/);
    if (await page.$$eval('#map-b .order', (all) => all.length) !== 1) wrong.push('the order is not drawn on the board');
    await press(5); await said(5, /Refused\. World B stopped it/);
    await press(6); await said(6, /next order was refused and its live view closed/);
    await shoot('4-end');
    if (await page.$('#map-b .agent')) wrong.push('the agent is still drawn in World B');
    const wide = await page.evaluate(() => document.documentElement.scrollWidth - innerWidth);
    if (wide > 0) wrong.push(`the page is ${wide} px too wide`);
  } catch (error) { wrong.push(error.message); }
  const expected = [demo.page, demo.a, demo.b, demo.agent].map((u) => new URL(u).origin).sort();
  if (!wrong.length && JSON.stringify([...origins].sort()) !== JSON.stringify(expected)) wrong.push('the page talked to ' + [...origins]);
  return wrong;
}

async function browserCheck({ open, openApart, run, folder }) {
  const { file, version } = await chrome();
  const puppeteer = require('puppeteer-core');
  const browser = await puppeteer.launch({ executablePath: file, headless: true, args: ['--no-sandbox', ...(process.env.CROSSING_CERTIFICATE ? ['--ignore-certificate-errors-spki-list=' + process.env.CROSSING_CERTIFICATE] : [])] });
  if (folder) fs.mkdirSync(folder, { recursive: true });
  try {
    await run('B1', 'a newcomer walks the page by its buttons, on a wide and a narrow screen', async ({ faults }) => {
      const wrong = [];
      for (const screen of faults ? SCREENS.slice(0, 1) : SCREENS) {
        const demo = await open(faults || {});
        const page = await browser.newPage();
        const shoot = async (name) => { if (folder && !faults) await page.screenshot({ path: path.join(folder, `${screen.name}-${name}.png`), fullPage: true }); };
        try { wrong.push(...(await newcomer(page, demo, screen, shoot)).map((w) => `${screen.name}: ${w}`)); } finally { await page.close(); await demo.close(); }
      }
      return { ok: !wrong.length, detail: wrong.join('; ') || `${version}; 6 steps on ${SCREENS.map((s) => s.name).join(' and ')} screens, one refusal and recovery, 4 origins, no visitor name in any address` };
    }, {}, [
      { name: 'B leaves the agent\'s stream open', faults: { server: [['stopWatch = auth.watchStream(granted.verified, (why) => { unsubscribe(); closeStream(1008, why); });', 'stopWatch = () => {};']] }, because: /World B did not stop the agent/ },
      { name: 'B calls "no adverts" fully met', faults: { handshake: [["        if (claim.terms && entry.value === true) return { satisfied : false, reason : 'met in part: ' + claim.terms };\n", '']] }, because: /World B met everything she asked/ },
    ].map(({ name, faults, because }) => ({ name, because, impl: { faults } })));
    await run('B2', 'the page says who runs each world: both ours, or world B by the person who started it', async ({ change }) => {
      const wrong = [];
      const said = [];
      for (const [begin, words, name] of [[() => open({}), /^Both worlds are ours\./, 'ours'], [() => openApart({ change }), /^World A is ours\. World B is run by Bea\./, 'apart']]) {
        const demo = await begin();
        const page = await browser.newPage();
        try {
          await page.goto(demo.page, { waitUntil: 'networkidle0' });
          const owners = await page.$eval('#owners', (p) => p.textContent);
          said.push(owners.split('. They')[0]);
          if (!words.test(owners)) wrong.push(`with world B ${name}, the page says: ${owners}`);
          if (folder && !change) await (await page.$('footer')).screenshot({ path: path.join(folder, `who-runs-${name}.png`) });
        } finally { await page.close(); await demo.close(); }
      }
      return { ok: !wrong.length, detail: wrong.join('; ') || said.join(' / ') };
    }, {}, [{ name: 'the page is not told that another person runs world B', impl: { change: (config) => { config.page.b_run_by = null; return config; } }, because: /with world B apart, the page says: Both worlds are ours/ }]);
  } finally { await browser.close(); }
}

module.exports = { browserCheck };
