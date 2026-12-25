'use strict';

/*
 * B1 to B3 of check.js, in headless Chrome for Testing (CHROME_FOR_TESTING names the binary; otherwise
 * tools/find-browser.mjs looks for it). B1 is the page as a newcomer uses it, by its buttons only, on a wide and a narrow
 * screen: she reads all three answers, keeps back something World B needs, is told so, ticks it again, changes her mind
 * inside World B and leaves; then she comes back, is known, is banned and clears her key. B2 reads who runs each world. B3
 * is a World B that breaks its word.
 */

const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');
const { pathToFileURL } = require('url');
const { ROOT } = require('../arch-i1/lib');

/** How long a step may take. Long, because a busy machine is not a fault of the page. */
const WAIT = 60000;
/** No smooth scrolling, so that a click lands on the button it was aimed at. */
const STILL = [{ name: 'prefers-reduced-motion', value: 'reduce' }];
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
  page.on('console', (m) => { if (m.type() === 'error' && !([demo.b + 'wow/user', demo.b + 'door/pass', demo.agent + 'errand'].includes(m.location().url) && /403/.test(m.text()))) wrong.push('console: ' + m.text()); });
  await page.setViewport(screen);
  // World B's records come late, so that a next step pressed at once would overlap the look at them.
  await page.setRequestInterception(true);
  page.on('request', (r) => { setTimeout(() => r.continue().catch(() => {}), r.method() === 'GET' && r.url() === demo.b + 'door/agreement' ? 700 : 0); });
  await page.emulateMediaFeatures(STILL);
  await page.goto(demo.page, { waitUntil: 'networkidle0' });
  const press = async (step) => {
    await page.waitForFunction((n) => document.querySelectorAll('#steps .past').length === n - 1 && document.querySelector('.now .go:enabled'), { timeout: WAIT }, step);
    await page.click('.now .go');
  };
  const said = async (step, words) => {
    await page.waitForFunction((n) => document.querySelectorAll('#steps .past').length === n || !document.getElementById('problem').hidden, { timeout: WAIT }, step).catch(() => {});
    const text = await page.$$eval('#steps > li', (cards, n) => (cards.find((c) => c.dataset.step === String(n)) || cards[0]).innerText, step);
    const problem = await page.$eval('#problem', (p) => (p.hidden ? '' : p.textContent));
    if (problem || !words.test(text)) throw new Error(`step ${step} says ${JSON.stringify(problem || text)}`);
  };
  try {
    await shoot('1-start');
    const answers = async () => (await page.$$eval('.now .answers li > span', (all) => all.map((s) => s.textContent))).join(' | ');
    const expectAnswers = async (words) => { const got = await answers(); if (!words.test(got)) wrong.push(`the answers say ${got}, not ${words}`); };
    await expectAnswers(/^Come in, to part of it\. Night market is closed\. \| Not possible\. Adverts pay for all of World C\.$/);
    await page.$eval('.now .answers li:nth-child(1) .ask', (b) => b.click());
    if (!/Why\s+Adverts pay for the Night market\.\s+Not shown to her\s+Advert board\s+Her data\s+Used for this visit only/.test(await page.$eval('.now .answers li:nth-child(1)', (li) => li.innerText))) wrong.push('the question mark does not say why');
    await shoot('2-refuses-adverts');
    await page.click('input[name=refuse-adverts]');
    await expectAnswers(/^Come in\. \| Come in\. This walk goes on in World B\.$/);
    await shoot('3-refuses-nothing');
    await page.reload({ waitUntil: 'networkidle0' });
    await expectAnswers(/^Come in\. \|/);
    await page.click('input[name=refuse-adverts]');
    await press(1); await said(1, /Ada refuses adverts\. She walks through World A/);
    await shoot('4-world-b-asks');
    await page.click('input[name=avatar]');
    await press(2);
    await page.waitForFunction(() => /World B said no. It needs: her avatar/.test(document.getElementById('problem').textContent), { timeout: WAIT });
    await page.click('input[name=avatar]');
    await press(2); await said(2, /in part\. Closed to her: Night market\. Not shown to her: Advert board/);
    const onMap = () => page.$$eval('#map-b text', (all) => all.map((t) => t.textContent));
    const expectMap = async (there, gone) => { const seen = await onMap(); if (!there.every((l) => seen.includes(l)) || gone.some((l) => seen.includes(l))) wrong.push(`World B's map shows ${seen}`); };
    await expectMap(['Story stage'], ['Advert board', 'Night market']);
    await page.$$eval('#steps [data-step="2"] summary', (all) => all[0].click());
    if (!/1.72 m tall, captions on[\s\S]*Never sent\s+her age, her home address/i.test(await page.$eval('#steps [data-step="2"]', (c) => c.innerText))) wrong.push('the page does not show what was never sent');
    await shoot('5-crossed');
    await page.click('input[name=refuse-adverts]');
    await page.click('input[name=refuse-recording]');
    await press(3); await said(3, /World B agreed at once\. Closed to her: Story stage/);
    await expectMap(['Advert board', 'Night market'], ['Story stage']);
    await shoot('6-changed-her-mind');
    await press(4); await said(4, /World B knows whose agent it is/);
    await press(5); await said(5, /One lantern is on the order board/);
    if (await page.$$eval('#map-b .order', (all) => all.length) !== 1) wrong.push('the order is not drawn on the board');
    await press(6); await said(6, /Refused\. World B stopped it/);
    await press(7); await said(7, /next order was refused and its live view closed/);
    if (await page.$('#map-b .agent')) wrong.push('the agent is still drawn in World B');
    await press(8); await said(8, /Ada and World B keep the same 3 records/);
    await shoot('7-end');
    await page.click('.now .go'); // she comes back
    await page.waitForFunction(() => /Let World B know her/.test(document.querySelector('.now h2').textContent), { timeout: WAIT });
    await press(9); await said(9, /World B knew her/);
    const kept = await page.evaluate(() => new Promise((resolve, reject) => {
      const open = indexedDB.open('visit-keys');
      open.onsuccess = () => { const all = open.result.transaction('keys').objectStore('keys').getAll(); all.onsuccess = () => { open.result.close(); resolve(all.result.flatMap((ofWorld) => Object.values(ofWorld)).map((k) => k.privateKey.extractable)); }; };
      open.onerror = () => reject(open.error);
    }));
    if (JSON.stringify(kept) !== '[false]') wrong.push('the browser does not keep one key that cannot be copied: ' + JSON.stringify(kept));
    await shoot('8-known');
    await press(10); await said(10, /Refused, both of them/);
    if (!/recognizes a key, not a person/.test(await page.$eval('.now', (c) => c.innerText))) wrong.push('the page does not say what a ban cannot do');
    await page.$$eval('#steps [data-step="10"] summary', (all) => all[0].click());
    if (!/Reason\s+the ban button of this demo\s+Until/i.test(await page.$eval('#steps [data-step="10"]', (c) => c.innerText))) wrong.push('the page does not show the reason and the end of the ban');
    await shoot('9-banned');
    if (await page.$('#map-b .ada, #map-b .agent')) wrong.push('someone banned is still drawn in World B');
    await press(11); await said(11, /let her in as a new visitor/);
    await shoot('10-end');
    const wide = await page.evaluate(() => document.documentElement.scrollWidth - innerWidth);
    if (wide > 0) wrong.push(`the page is ${wide} px too wide`);
  } catch (error) { wrong.push(error.message); }
  const expected = [demo.page, demo.a, demo.b, demo.c, demo.agent].map((u) => new URL(u).origin).sort();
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
        const context = await browser.createBrowserContext();
        const page = await context.newPage();
        const shoot = async (name) => { if (folder && !faults) await page.screenshot({ path: path.join(folder, `${screen.name}-${name}.png`), fullPage: true }); };
        try { wrong.push(...(await newcomer(page, demo, screen, shoot)).map((w) => `${screen.name}: ${w}`)); } finally { await context.close(); await demo.close(); }
      }
      return { ok: !wrong.length, detail: wrong.join('; ') || `${version}; 11 steps on ${SCREENS.map((s) => s.name).join(' and ')} screens, one refusal and recovery, 5 origins, no visitor name in any address` };
    }, {}, [
      { name: 'B leaves the agent\'s stream open', faults: { server: [['stopWatch = auth.watchStream(granted.verified, (why) => { unsubscribe(); closeStream(1008, why); });', 'stopWatch = () => {};']] }, because: /World B did not stop the agent/ },
      { name: 'B shows what she refused', faults: { door: [['without(placementsView(req, value), goneFor(req.oslAuth && req.oslAuth.subject))', 'placementsView(req, value)']] }, because: /World B's map shows [^;]*Advert board|It shows the Advert board, which was refused/ },
      { name: 'B does not look at its bans when it gives a pass', faults: { door: [['if (banned) return send', 'if (false) return send']] }, because: /did not keep Ada or her agent out/ },
    ].map(({ name, faults, because }) => ({ name, because, impl: { faults } })));
    await run('B2', 'the page says who runs each world: all ours, or world B by the person who started it', async ({ change }) => {
      const wrong = [];
      const said = [];
      for (const [begin, words, name] of [[() => open({}), /^All three worlds are ours\./, 'ours'], [() => openApart({ change }), /^Worlds A and C are ours\. World B is run by Bea\./, 'apart']]) {
        const demo = await begin();
        const context = await browser.createBrowserContext();
        const page = await context.newPage();
        try {
          await page.goto(demo.page, { waitUntil: 'networkidle0' });
          const owners = await page.$eval('#owners', (p) => p.textContent);
          said.push(owners);
          if (!words.test(owners)) wrong.push(`with world B ${name}, the page says: ${owners}`);
          if (folder && !change) await (await page.$('footer')).screenshot({ path: path.join(folder, `who-runs-${name}.png`) });
        } finally { await context.close(); await demo.close(); }
      }
      return { ok: !wrong.length, detail: wrong.join('; ') || said.join(' / ') };
    }, {}, [{ name: 'the page is not told that another person runs world B', impl: { change: (config) => { config.page.b_run_by = null; return config; } }, because: /with world B apart, the page says: All three worlds are ours/ }]);
    await run('B3', 'when World B breaks its word, the page says so and says what it saw', async ({ faults }) => {
      const demo = await open(faults || {});
      const context = await browser.createBrowserContext();
      const page = await context.newPage();
      try {
        await page.setViewport(SCREENS[0]);
        await page.emulateMediaFeatures(STILL);
        await page.goto(demo.page, { waitUntil: 'networkidle0' });
        for (const step of [1, 2]) {
          await page.waitForSelector('.now .go:enabled', { timeout: WAIT });
          await page.click('.now .go');
          await page.waitForFunction((n) => document.querySelectorAll('#steps .past').length === n, { timeout: WAIT }, step);
        }
        await page.waitForFunction(() => !document.getElementById('problem').hidden, { timeout: 15000 }).catch(() => {});
        const said = await page.$eval('#problem', (p) => (p.hidden ? '' : p.textContent));
        if (folder && faults) await page.screenshot({ path: path.join(folder, 'wide-8-broken-word.png'), fullPage: true });
        return { ok: said === 'World B broke its word. It shows the Advert board, which was refused. Ada has the record that World B signed.', detail: said || 'the page says nothing' };
      } finally { await context.close(); await demo.close(); }
    }, { faults: { door: [['add(ids.get(label));', `if (label !== 'Advert board') add(ids.get(label));`]] } }, [{ name: 'World B keeps its word', impl: { faults: null }, because: /the page says nothing/ }]);
  } finally { await browser.close(); }
}

module.exports = { browserCheck, chrome };
