#!/usr/bin/env node
// tools/ue-declare-showing.mjs
//
// Runs the Declare widget on the real Lab page in headless Chrome for Testing and saves a still of each mount:
//   01-glance-and-mark   the world loaded: the page glance and the glance mark in the world (nothing started yet)
//   02-panel-and-card    the mark clicked in the world: the widget runs; the page panel and the card in the world show it
//   03-after-page-click  a real mouse click on Yes in the page panel
//   04-after-world-click a real mouse click on Yes on the card in the world (the host hands the point to the widget)
// and writes facts.json beside them. The page is web/index.html?wow=<the Declare test world>, served by the extension
// checks' own static server (src/fixtures/extension-host/check-server.mjs) on 127.0.0.1.
//
//   node tools/ue-declare-showing.mjs <still-dir> [port] [--engine=chrome|webkit|firefox|phone]
//
// --engine: chrome (the default) is headless Chrome for Testing through puppeteer-core,
// as on Thursday. webkit and firefox are the same steps in Playwright's headless WebKit or Firefox at 1200 x 800.
// phone is Playwright WebKit with its "iPhone 15" device descriptor (393 x 659, touch, isMobile, scale 3): the world is
// turned and zoomed with the mouse (setting the camera only), and the three acts of the showing (the mark, Yes on the
// page panel, Yes on the card) are taps. That is an emulation in desktop WebKit, not iOS Safari. The non-chrome engines
// need OSL_PLAYWRIGHT_MODULE (the folder of a playwright package) and its browser cache in PLAYWRIGHT_BROWSERS_PATH.
import { mkdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { createRequire } from "node:module";
import { findBrowser } from "./find-browser.mjs";
import { sleep, startServers, stopBrowser, stopServer } from "../src/fixtures/extension-host/check-server.mjs";

const require = createRequire(import.meta.url);
const { loadWorlds, publicWorlds } = require("../src/worlds-config.js");
const positional = process.argv.slice(2).filter((arg) => !arg.startsWith("--"));
const ENGINE = (process.argv.find((arg) => arg.startsWith("--engine=")) || "--engine=chrome").slice("--engine=".length);
const DIR = positional[0];
const PORT = Number(positional[1]) || 18391;
if (!DIR) { console.error("usage: node tools/ue-declare-showing.mjs <still-dir> [port] [--engine=chrome|webkit|firefox|phone]"); process.exit(2); }
if (!["chrome", "webkit", "firefox", "phone"].includes(ENGINE)) { console.error(`unknown engine ${ENGINE}`); process.exit(2); }
if (ENGINE !== "chrome" && !process.env.OSL_PLAYWRIGHT_MODULE) { console.error("OSL_PLAYWRIGHT_MODULE must name the folder of a playwright package"); process.exit(2); }
if (PORT === 8742) { console.error("port 8742 is reserved"); process.exit(2); }
mkdirSync(DIR, { recursive: true });
const WORLD = "/fixtures/extension-host/declare/declare-world.json";
const pageUrl = `http://127.0.0.1:${PORT}/index.html?role=source&intro=bypass&wow=${encodeURIComponent(WORLD)}`;
const YES = [36, 130];   // the middle of the Yes button in the widget's own pixels (Yes is 40 high: y 108-148 in Firefox 146, 112-152 in WebKit 26; 150 missed it in Firefox, DW-13)

const IN_PAGE = `
window.__ueWorld = () => {
  const ext = window.__wowExtensions, world = ext && ext.world;
  if (!world) return null;
  const card = world.card && world.card.shown();
  const marks = [...world.marks.entries()].map(([key, id]) => ({ key, id, at: ext.screenOf(id, 0.5, 0.5) }));
  return { marks, card: card ? { ...card, image: undefined, at: ext.screenOf(card.id, 0.5, 0.5) } : null, counts: world.card ? world.card.counts : null };
};
window.__ueDeclare = () => {
  const frames = window.__ueDeclareFrames;
  return frames ? frames.values().map((f) => ({ key: f.key, ready: f.state.ready, posts: f.state.posts, snapshots: f.state.snapshots, errors: f.state.errors })) : [];
};
`;
const shot = (page, name) => page.screenshot({ path: join(DIR, `${name}.png`) });
// The engine's own calls where puppeteer and Playwright differ; set once the browser is up.
let VIEW = { width: 1200, height: 800 };
const spot = (fx, fy) => [Math.round(VIEW.width * fx), Math.round(VIEW.height * fy)];
let wheel = null, waitFor = null, act = null;
async function turnTo(page, pointOf, x, y) {
  for (let round = 0; round < 2; round += 1) {
    const at = await pointOf();
    if (!at) return;
    const dx = (x - at[0]) / 3.43, dy = (y - at[1]) / 3.43;
    const [sx, sy] = spot(0.75, 0.375);
    await page.mouse.move(sx, sy);
    await page.mouse.down();
    for (let step = 1; step <= 8; step += 1) await page.mouse.move(sx + step * dx / 8, sy + step * dy / 8);
    await page.mouse.up();
    await sleep(200);
  }
}
async function closerUntil(page, widthOf, width) {
  await page.mouse.move(...spot(0.5, 0.5));
  for (let step = 0; step < 40; step += 1) {
    const seen = await widthOf();
    if (!(seen < width)) return;
    await wheel(page, -25, spot(0.5, 0.5));
    await sleep(60);
  }
}
const widthOf = (page, which) => page.evaluate((which) => {
  const ext = window.__wowExtensions, world = ext && ext.world;
  const id = which === "card" ? (world && world.card && world.card.shown() && world.card.shown().id) : (world && [...world.marks.values()][0]);
  const left = id && ext.screenOf(id, 0, 0.5), right = id && ext.screenOf(id, 1, 0.5);
  return left && right ? Math.hypot(right[0] - left[0], right[1] - left[1]) : null;
}, which);

const facts = { page: pageUrl, engine: ENGINE, console: [], steps: {} };
let servers = [], browser = null;
try {
  servers = await startServers({ port: PORT, netOrigin: `http://127.0.0.1:${PORT}`, pages: { "/worlds.json": { type: ".json", body: JSON.stringify(publicWorlds(loadWorlds())) } } });
  let page;
  if (ENGINE === "chrome") {
    const { default: puppeteer } = await import("puppeteer-core");
    browser = await puppeteer.launch({ executablePath: findBrowser(), headless: true, args: ["--no-first-run", "--no-default-browser-check"] });
    facts.browser = await browser.version();
    page = await browser.newPage();
    await page.setViewport(VIEW);
    await page.evaluateOnNewDocument(IN_PAGE);
    wheel = (p, deltaY) => p.mouse.wheel({ deltaY });
    waitFor = (p, fn, options) => p.waitForFunction(fn, options);
    act = (p, x, y) => p.mouse.click(x, y);
  } else {
    const playwright = require(resolve(process.env.OSL_PLAYWRIGHT_MODULE));
    browser = await playwright[ENGINE === "phone" ? "webkit" : ENGINE].launch({ headless: true });
    facts.browser = `${ENGINE === "firefox" ? "Firefox" : "WebKit"}/${browser.version()}`;
    const options = ENGINE === "phone" ? { ...playwright.devices["iPhone 15"] } : { viewport: VIEW };
    VIEW = options.viewport;
    facts.viewport = { ...VIEW, touch: !!options.hasTouch, mobile: !!options.isMobile, scale: options.deviceScaleFactor || 1 };
    const context = await browser.newContext(options);
    await context.addInitScript(IN_PAGE);
    page = await context.newPage();
    // Playwright's mobile WebKit has no mouse wheel; at phone size the zoom (camera only) is a WheelEvent sent to the
    // element at that point, as a trackpad would. The showing's three acts stay real taps.
    wheel = ENGINE === "phone"
      ? (p, deltaY, [x, y]) => p.evaluate(([x, y, deltaY]) => { const el = document.elementFromPoint(x, y); if (el) el.dispatchEvent(new WheelEvent("wheel", { deltaY, clientX: x, clientY: y, bubbles: true, cancelable: true })); }, [x, y, deltaY])
      : (p, deltaY) => p.mouse.wheel(0, deltaY);
    waitFor = (p, fn, options) => p.waitForFunction(fn, null, options);
    act = ENGINE === "phone" ? (p, x, y) => p.touchscreen.tap(x, y) : (p, x, y) => p.mouse.click(x, y);
  }
  page.on("console", (msg) => { if (["error", "warning"].includes(msg.type())) facts.console.push(`${msg.type()}: ${msg.text()}`.slice(0, 300)); });
  page.on("response", (response) => { if (response.status() >= 400) facts.console.push(`http ${response.status()}: ${response.url()}`.slice(0, 300)); });
  page.on("pageerror", (error) => facts.console.push(`pageerror: ${String(error.message || error)}`.slice(0, 300)));
  await page.goto(pageUrl, { waitUntil: "load", timeout: 60000 });
  await waitFor(page, () => document.body.hasAttribute("data-wow-extensions"), { timeout: 60000 });
  facts.steps.loaded = await page.evaluate(() => JSON.parse(document.body.getAttribute("data-wow-extensions")));
  facts.steps.glances = await page.evaluate(() => [...document.querySelectorAll('[data-testid="ue-glance"]')].map((b) => ({ key: b.getAttribute("data-ue-glance"), text: b.textContent.replace(/\s+/g, " ").trim() })));
  await page.mouse.move(...spot(0.5, 0.525));
  await wheel(page, -600, spot(0.5, 0.525));
  await sleep(300);
  await waitFor(page, () => { const w = window.__ueWorld(); return w && w.marks.length && w.marks.every((m) => m.at); }, { timeout: 15000 }).catch(() => {});
  await turnTo(page, () => page.evaluate(() => { const w = window.__ueWorld(); return w && w.marks[0] ? w.marks[0].at : null; }), ...spot(0.5, 0.5));
  await closerUntil(page, () => widthOf(page, "mark"), 110);
  await sleep(500);
  facts.steps.marks = await page.evaluate(() => window.__ueWorld());
  facts.steps.framesBeforeSelect = await page.evaluate(() => window.__ueDeclare().length);
  await shot(page, "01-glance-and-mark");

  // Select by clicking the mark in the world (the same act as the page glance).
  const mark = facts.steps.marks && facts.steps.marks.marks[0];
  if (mark && mark.at) await act(page, mark.at[0], mark.at[1]);
  else await page.evaluate(() => document.querySelector('[data-testid="ue-glance"]').click());
  facts.steps.selectedBy = mark && mark.at ? "world mark" : "page glance";
  facts.steps.ready = await waitFor(page, () => { const d = window.__ueDeclare(); return d.length && d[0].ready ? d[0] : null; }, { timeout: 20000 }).then((h) => h.jsonValue(), () => null);
  facts.steps.card = await waitFor(page, () => { const w = window.__ueWorld(); return w && w.card && w.card.at && w.counts.declarePaints > 0 ? w : null; }, { timeout: 20000 }).then((h) => h.jsonValue(), () => null);
  if (facts.steps.card) {
    const cardAt = () => page.evaluate(() => { const w = window.__ueWorld(); return w && w.card ? w.card.at : null; });
    await turnTo(page, cardAt, ...spot(0.5, 0.5));
    await closerUntil(page, () => widthOf(page, "card"), 250);
    await turnTo(page, cardAt, ...spot(0.25, 0.375));
  }
  await sleep(1200);
  facts.steps.panelHost = await page.evaluate(() => { const h = document.querySelector('[data-testid="ue-panel-host"]'); return h ? { shown: h.style.display !== "none", kind: h.getAttribute("data-ue-panel-kind"), key: h.getAttribute("data-ue-panel"), label: h.querySelector('[data-testid="ue-panel-label"]').textContent } : null; });
  await shot(page, "02-panel-and-card");

  // A real mouse click on Yes in the page panel.
  const frameBox = await page.evaluate(() => { const f = document.querySelector('[data-testid="ue-declare-frame"]'); if (!f) return null; const r = f.getBoundingClientRect(); return { x: r.left, y: r.top, w: r.width, h: r.height }; });
  facts.steps.frameBox = frameBox;
  if (frameBox) {
    const before = (await page.evaluate(() => window.__ueDeclare()))[0].posts;
    await act(page, frameBox.x + YES[0], frameBox.y + YES[1]);
    await sleep(900);
    const after = (await page.evaluate(() => window.__ueDeclare()))[0].posts;
    facts.steps.pageClick = { before, after, posted: after > before };
  }
  await shot(page, "03-after-page-click");

  // A real mouse click on Yes on the card in the world: the screen point of the card's uv for that pixel.
  const worldYes = await page.evaluate(([x, y]) => { const ext = window.__wowExtensions, card = ext.world.card.shown(); return card ? ext.screenOf(card.id, x / 320, (y + 32) / 232) : null; }, YES);
  facts.steps.worldYesAt = worldYes;
  if (worldYes) {
    const before = (await page.evaluate(() => window.__ueDeclare()))[0].posts;
    await act(page, worldYes[0], worldYes[1]);
    await sleep(1200);
    const after = (await page.evaluate(() => window.__ueDeclare()))[0].posts;
    facts.steps.worldClick = { before, after, posted: after > before };
  }
  facts.steps.final = await page.evaluate(() => ({ declare: window.__ueDeclare(), world: window.__ueWorld() }));
  await shot(page, "04-after-world-click");

  // The question mark on the page panel: the Extensions panel at this extension (who signed it, what it may do).
  await page.evaluate(() => { const b = document.querySelector('[data-testid="ue-panel-host"] [data-ue-panel-action="help"]'); if (b) b.click(); });
  await sleep(800);
  facts.steps.extensionsPanel = await page.evaluate(() => {
    const dialogs = [...document.querySelectorAll('[role="dialog"], [data-testid*="extensions"]')].filter((el) => el.offsetParent !== null);
    return dialogs.map((el) => el.textContent.replace(/\s+/g, " ").trim().slice(0, 600));
  });
  await shot(page, "05-extensions-panel");
} catch (error) {
  facts.error = String((error && error.stack) || error).slice(0, 2000);
} finally {
  if (ENGINE === "chrome") await stopBrowser(browser);
  else if (browser) await Promise.race([browser.close().catch(() => {}), sleep(15000)]);
  for (const server of servers) await stopServer(server);
}
writeFileSync(join(DIR, "facts.json"), JSON.stringify(facts, null, 2));
console.log(JSON.stringify({ error: facts.error || null, loaded: facts.steps.loaded, glances: facts.steps.glances, selectedBy: facts.steps.selectedBy, ready: facts.steps.ready,
  engine: ENGINE, browser: facts.browser, viewport: facts.viewport, panelHost: facts.steps.panelHost, pageClick: facts.steps.pageClick, worldClick: facts.steps.worldClick, console: facts.console.slice(0, 12) }, null, 2));
