'use strict';

/*
 * B1 of check.js, in headless Chrome for Testing (CHROME_FOR_TESTING names the binary; otherwise tools/find-browser.mjs
 * looks for it). A newcomer uses the page by its buttons only: buys, tries the five ways to cheat, then sends an agent and
 * stops it. The page must talk to its own side only: never to the shop's world.
 *
 * B2: an agent that lies about a purchase, one that never answers again, and a stop that comes just too late. The page must
 * say what the bank says.
 */

const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');
const { pathToFileURL } = require('url');
const { ROOT, editedSource } = require('../arch-i1/lib');

const SCREENS = [{ name: 'wide', width: 1280, height: 900 }, { name: 'narrow', width: 390, height: 844 }];
const CHEATS = [/The bank refused\. The price is over the limit/, /The shop refused\. The time is over/, /The bank refused\. This order has already bought its one thing/, /The shop refused\. This order was given to another agent/, /The shop refused\. The person stopped this order/];

async function newcomer(page, demo, screen, shoot) {
  const wrong = [];
  const origins = new Set();
  page.on('request', (r) => { if (/^(http|ws)/.test(r.url())) origins.add(new URL(r.url()).origin); });
  page.on('pageerror', (e) => wrong.push('page error: ' + e.message));
  page.on('console', (m) => { if (m.type() === 'error') wrong.push('console: ' + m.text()); });
  await page.setViewport(screen);
  await page.goto(demo.page, { waitUntil: 'networkidle0' });
  const press = async (words) => {
    await page.waitForFunction((w) => [...document.querySelectorAll('#errand button')].some((b) => b.textContent === w && !b.disabled), { timeout: 30000 }, words);
    await page.evaluate((w) => [...document.querySelectorAll('#errand button')].find((b) => b.textContent === w).click(), words);
  };
  const says = async (where, words, wait = 45000) => {
    await page.waitForFunction((w, source) => new RegExp(source).test(document.querySelector(w).innerText) || !document.getElementById('problem').hidden, { timeout: wait }, where, words.source).catch(() => {});
    const text = await page.$eval(where, (n) => n.innerText);
    const problem = await page.$eval('#problem', (p) => (p.hidden ? '' : p.textContent));
    if (problem || !words.test(text)) throw new Error(`${where} says ${JSON.stringify(problem || text)}`);
    return text;
  };
  try {
    await says('#errand', /Buy one lantern for 15 coins or less, within 2 minutes/);
    const choices = await page.$$eval('main button, main select', (all) => all.filter((n) => n.checkVisibility()).map((n) => n.textContent));
    if (choices.join() !== 'Send your agent') wrong.push('the first view offers more than one thing to press: ' + choices);
    const below = await page.$eval('#errand .press', (b) => b.getBoundingClientRect().bottom - innerHeight);
    if (below > 0) wrong.push(`the button is ${below} px below the first view`);
    await page.$eval('.limits summary', (s) => s.click());
    await page.$eval('[aria-label="One coin more"]', (b) => b.click());
    await says('#errand', /16 coins or less/);
    await shoot('1b-limits');
    await page.$eval('[aria-label="One coin less"]', (b) => b.click());
    await page.$eval('.limits summary', (s) => s.click());
    await shoot('1-start');
    await press('Send your agent');
    await says('#errand', /The lantern costs 12/);
    await shoot('2-paying');
    await says('#errand', /You bought a lantern for 12 coins\.[\s\S]*You have 28 coins\.[\s\S]*See the shop’s signed receipt/);
    await says('#saw', /The shop learned[\s\S]*Someone allowed it[\s\S]*The bank does not say who[\s\S]*12 coins were paid/);
    const unseen = await page.$$eval('#unseen li.clear', (all) => all.map((li) => li.innerText.replace(/\n/g, ' ')));
    const found = await page.$$eval('#unseen li.found', (all) => all.map((li) => li.innerText.replace(/\n/g, ' ')));
    if (unseen.length !== 3 || found.length) wrong.push(`the page's own search of the shop's lines: ${unseen.length} clear, found: ${found.join(', ') || 'none'}`);
    await shoot('3-bought');
    await page.$eval('#record summary', (s) => s.click());
    await shoot('3b-record');
    await page.$eval('#record summary', (s) => s.click());
    await page.$eval('#cheat summary', (s) => s.click());
    for (let i = 0; i < CHEATS.length; i++) {
      await page.evaluate((n) => document.querySelectorAll('#tricks button')[n].click(), i);
      await page.waitForFunction((n) => /held|broke/.test(document.querySelectorAll('#tricks .result')[n].className), { timeout: 60000 }, i);
      const text = await page.$$eval('#tricks .result', (all, n) => all[n].textContent, i);
      if (!CHEATS[i].test(text)) wrong.push(`cheat ${i + 1} says: ${text}`);
    }
    await shoot('4-cheats');
    await page.$eval('#cheat summary', (s) => s.click());
    await press('Send it again');
    await press('Send your agent');
    await press('Stop');
    await says('#errand', /Stopped\. Nothing was bought\.[\s\S]*You have 28 coins/);
    await shoot('5-stopped');
    const wide = await page.evaluate(() => document.documentElement.scrollWidth - innerWidth);
    if (wide > 0) wrong.push(`the page is ${wide} px too wide`);
  } catch (error) { wrong.push(error.message); }
  const own = [demo.page, demo.a, demo.agent, demo.bank].map((u) => new URL(u).origin).sort();
  if (JSON.stringify([...origins].sort()) !== JSON.stringify(own)) wrong.push('the page talked to ' + [...origins]);
  return wrong;
}

/** Agents that the page must not believe, and what it must say. `act` runs after the press. */
const BOUGHT = "    mark(errand, 'bought');\n";
const LIARS = [
  { name: 'an agent that buys and says it did not', buyer: [[BOUGHT, "    errand.bought = null;\n    return mark(errand, 'refused', { error: 'The shop was shut.' });\n"]], says: /You bought a lantern for 12 coins\.[\s\S]*no receipt[\s\S]*You have 28 coins/ },
  { name: 'an agent that says it bought and did not', buyer: [["    const answer = await pay(errand, required);\n", "    return mark(errand, 'bought');\n"]], says: /Nothing was bought\.[\s\S]*You have 40 coins/ },
  { name: 'a stop just after the coins moved', buyer: [[BOUGHT, "    await sleep(4000);\n    mark(errand, 'bought');\n"]], late: true, says: /You bought a lantern for 12 coins\.[\s\S]*before you pressed Stop\. You have 28 coins/ },
];

/** The page with exact edits of its script, for planted faults. */
async function editPage(page, edits) {
  const text = editedSource('tools/agent-buys/page/page.mjs', edits);
  await page.setRequestInterception(true);
  page.on('request', (r) => (r.url().endsWith('/page/page.mjs') ? r.respond({ contentType: 'text/javascript; charset=utf-8', body: text }) : r.continue()));
}

async function browserCheck({ open, run, folder }) {
  const file = process.env.CHROME_FOR_TESTING || (await import(pathToFileURL(path.join(ROOT, 'tools', 'find-browser.mjs')).href)).findBrowser();
  const version = spawnSync(file, ['--version'], { encoding: 'utf8' }).stdout.trim();
  if (!version.startsWith('Google Chrome for Testing')) throw new Error(file + ' is not Chrome for Testing: ' + version);
  const browser = await require('puppeteer-core').launch({ executablePath: file, headless: true, args: ['--no-sandbox'] });
  if (folder) fs.mkdirSync(folder, { recursive: true });
  try {
    await run('B1', 'a newcomer buys, tries the five ways to cheat and stops an agent, on a wide and a narrow screen', async ({ faults }) => {
      const wrong = [];
      for (const screen of faults ? SCREENS.slice(0, 1) : SCREENS) {
        const demo = await open(faults, (config) => { config.agent.pace_ms = 700; config.bank.coins = 40; return config; });
        const page = await browser.newPage();
        const shoot = async (name) => { if (folder && !faults) await page.screenshot({ path: path.join(folder, `${screen.name}-${name}.png`), fullPage: true }); };
        try { wrong.push(...(await newcomer(page, demo, screen, shoot)).map((w) => `${screen.name}: ${w}`)); } finally { await page.close(); await demo.close(); }
      }
      return { ok: !wrong.length, detail: wrong.join('; ') || `${version}; bought, five refusals, one stop, on ${SCREENS.map((s) => s.name).join(' and ')} screens; the page never contacted the shop's world` };
    }, {}, [
      { name: 'the bank tells the shop who the person is', faults: { bank: [["state === 'open' ? { known: true,", "state === 'open' ? { known: true, holder: errand.account.holder,"], ['{ isValid: true, ...payer }', '{ isValid: true, holder: errand.account.holder, ...payer }']] }, because: /own search of the shop's lines: 2 clear, found: Your name/ },
      { name: 'the bank does not look at the limit', faults: { bank: [["    if (Number(authorization.value) > errand.limit) return 'errand_over_limit';\n", '']] }, because: /cheat 1 says: Not refused/ },
    ].map(({ name, faults, because }) => ({ name, because, impl: { faults } })));

    await run('B2', 'the page believes the bank, not the agent, about what was bought', async ({ edits }) => {
      const wrong = [];
      for (const { name, buyer, late, says } of LIARS) {
        const demo = await open({ buyer }, (config) => { config.agent.pace_ms = 300; config.bank.coins = 40; return config; });
        const page = await browser.newPage();
        try {
          if (edits) await editPage(page, edits);
          await page.goto(demo.page, { waitUntil: 'networkidle0' });
          await page.waitForSelector('#errand .press:not(:disabled)', { timeout: 30000 });
          await page.$eval('#errand .press', (b) => b.click());
          if (late) {
            for (let i = 0; i < 300 && !demo.book().length; i++) await new Promise((resolve) => setTimeout(resolve, 50));
            await page.$eval('#errand .stop', (b) => b.click());
          }
          await page.waitForFunction(() => /bought|did not start/.test(document.querySelector('#errand').innerText), { timeout: 45000 });
          const text = await page.$eval('#errand', (n) => n.innerText);
          if (!says.test(text)) wrong.push(`${name}: the page says ${JSON.stringify(text)}`);
        } finally { await page.close(); await demo.close(); }
      }
      return { ok: !wrong.length, detail: wrong.join('; ') || LIARS.map((l) => l.name).join('; ') + ': the page said what the bank said' };
    }, {}, [
      { name: 'the page takes the agent\'s word', impl: { edits: [['  let sale = await statement();\n', '  let sale = end.state === "bought" ? await statement() : null;\n'], ['await errand.stop(); sale = await statement(); }', 'await errand.stop(); await statement(); }']] }, because: /says it did not: the page says "Nothing was bought/ },
      { name: 'the page believes that a stop always comes in time', impl: { edits: [['(state.told && state.told.was !== "spent")', 'state.told'], ['  let sale = await statement();\n', '  let sale = state.told ? null : await statement();\n']] }, because: /just after the coins moved: the page says "Nothing was bought/ },
    ]);
  } finally { await browser.close(); }
}

module.exports = { browserCheck };
