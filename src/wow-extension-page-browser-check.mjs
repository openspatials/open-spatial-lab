// Extensions on the real Lab page: web/index.html opened with ?wow= set to the Step 5a test world
// (src/fixtures/extension-host/world/extension-world-5a.json), so web/three-wow-presentation.mjs mounts the extensions,
// adds the header "Extensions" button and attaches pointer input to the scene canvas (mountExtensionUi).
//
// One Chrome for Testing (headless, puppeteer-core), the static server of the mount check
// (fixtures/extension-host/check-server.mjs) on OSL_UE_PAGE_BROWSER_PORT (default 18354), and the test network server
// (fixtures/extension-host/net-server.mjs). The check's server serves one more file: /vendor/extension-host/
// extension-host.mjs is a wrapper that re-exports the real host (served at /__ue-real-host/) and keeps each loaded
// extension in globalThis.__uePageCheck, so the check can read extension.log and extension.events. A second page load
// opens the same world with its extensions taken out. /worlds.json is the list src/serve.js answers. The browser and the servers are always closed.
//
// Lazy start (quiet discovery, Lab packet QD-1): the page shows one glance per extension and starts an extension only
// when its glance is clicked. glance-shown reads the glances at load (and a third load, of the same world with markup
// in one glance, shows it as text); hover-is-silent moves the pointer over the glances and waits thirty seconds with
// every request the page makes recorded. The other cases click the glances first. With OSL_UE_PAGE_SHOT_DIR set, two
// screenshots go there: the glances at load, and the page after one glance is selected.
//
// Panels (Lab packet QD-3A): a fourth load opens the panel test world (extension-world-panel.json). Selecting the
// coffee-stand glance shows its card in the host frame; a mouse click in the card shows its full panel; the question
// mark opens the Extensions panel at that extension; selecting the camera-card glance shows an RP1 creator panel. With
// OSL_UE_PAGE_SHOT_DIR set, the card, the full panel and the RP1 panel are saved there too.
//
// Keyboard and tall panels (Lab packet QD-3A2): before that, Enter on the coffee-stand glance (real keys), Escape,
// Enter again, then Tab and Shift and Tab; the RP1 panel must open at the full size with its last element in view.
// Two more screenshots: the card with focus on Order (ue-qd3a2-kb-ring) and the RP1 panel (ue-qd3a2-rp1-whole).
//
// In the world (Lab packet QD-3B): a fifth load of the panel world. Each glance has a mark in the Scene's extensions
// layer; a real mouse click on the canvas at coffee-stand's mark starts it (Interaction's select) and its card appears
// on a surface in the world; a click on the canvas at the card's Order button sends one click to coffee-stand. Three
// screenshots: the marks (ue-qd3b-glance-marks), the card (ue-qd3b-card) and the card after the click
// (ue-qd3b-card-clicked).
import { mkdirSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { nodeChecks } from "../tools/behavior/node-checks.mjs";
import { missingSandbox, runWith } from "../tools/check-needs.mjs";
import { findBrowser } from "../tools/find-browser.mjs";
import { startNetServer } from "./fixtures/extension-host/net-server.mjs";
import { WORLD_5A_ORIGIN, WORLD_5A_PATH, sleep, startServers, stopBrowser, stopServer } from "./fixtures/extension-host/check-server.mjs";

const { check, finish } = nodeChecks("wow-extension-page-browser");
runWith(await missingSandbox());
const PORT = Number(process.env.OSL_UE_PAGE_BROWSER_PORT) || 18354;
const PLAIN_WORLD_PATH = "/__ue-page-check/world-without-extensions.json";
const MARKUP_WORLD_PATH = "/__ue-page-check/world-markup-glance.json";
const NO_COPY_WORLD_PATH = "/__ue-page-check/world-no-copy.json";
const PANEL_WORLD_PATH = "/fixtures/extension-host/world/extension-world-panel.json";
const MARKUP_GLANCE = { line1: "Pointer <b>listener</b>", line2: "Hi <img src=x onerror=__ueGlanceRan=1>", icon: "music", action: "Try it" };
const WAIT_MS = 60000;
const HOVER_IN_VIEW_MS = 30000;
// A copy run with a planted fault (OSL_PLANTED) saves no screenshot, so the pictures are from the clean run.
const SHOT_DIR = process.env.OSL_PLANTED ? "" : process.env.OSL_UE_PAGE_SHOT_DIR || "";
// How far the world load scrolls the camera towards the things (wheel units, 0.02 m each), so marks and card can be seen.
const WORLD_CLOSER = 600;
// Then the view turns to the marks and goes closer until a mark is WORLD_MARK_WIDTH pixels wide; once the card shows,
// it turns to the card and goes closer until the card is WORLD_CARD_WIDTH pixels wide, so the pictures can be read.
const WORLD_MARK_WIDTH = 110;
const WORLD_CARD_WIDTH = 250;
// The page reads its list of worlds at /worlds.json, as src/serve.js answers it.
const { loadWorlds, publicWorlds } = createRequire(import.meta.url)("./worlds-config.js");
const oneLine = (error) => String((error && error.message) || error).replace(/\s+/g, " ").trim();

const HOST_WRAPPER = `
export * from "/__ue-real-host/extension-host.mjs";
import { loadExtension as load } from "/__ue-real-host/extension-host.mjs";
export async function loadExtension(args) {
  const extension = await load(args);
  const url = String((args && args.declaration && args.declaration.module && args.declaration.module.url) || "");
  (globalThis.__uePageCheck ||= []).push({ label: (url.match(/([a-z-]+)\\.wasm/) || [])[1] || "?", extension });
  return extension;
}
`;

const pageUrl = (world) => `http://127.0.0.1:${PORT}/index.html?role=source&intro=bypass&wow=${encodeURIComponent(world)}`;

// In the page: the extension the host wrapper kept for a label.
const IN_PAGE = `
window.__ueExt = (label) => { const item = (globalThis.__uePageCheck || []).find((entry) => entry.label === label); return item && item.extension; };
window.__ueFetchLines = (label) => { const ext = window.__ueExt(label); return ext ? ext.log.filter((line) => line.startsWith("fetch ")) : []; };
window.__ueGlances = () => [...document.querySelectorAll('[data-testid="ue-glances"] [data-testid="ue-glance"]')].map((button) => {
  const line = (name) => button.querySelector(".ue-glance-" + name);
  return {
    key: button.getAttribute("data-ue-glance"), state: button.getAttribute("data-ue-glance-state"),
    line1: line("line1") ? line("line1").textContent : null, line2: line("line2") ? line("line2").textContent : null,
    elementsInLines: ["line1", "line2"].reduce((sum, name) => sum + (line(name) ? line(name).querySelectorAll("*").length : 0), 0),
  };
});
window.__uePanel = () => {
  const host = document.querySelector('[data-testid="ue-panel-host"]');
  if (!host || host.style.display === "none") return null;
  const frame = host.querySelector('[data-testid="ue-panel-frame"]');
  const rect = frame.getBoundingClientRect();
  const doc = frame.contentDocument;
  return {
    key: host.getAttribute("data-ue-panel"), size: host.getAttribute("data-ue-panel-size"), width: rect.width, height: rect.height,
    label: host.querySelector('[data-testid="ue-panel-label"]').textContent, text: doc ? doc.body.textContent : "",
    images: doc ? [...doc.querySelectorAll("img")].map((image) => String(image.getAttribute("src")).slice(0, 22)) : [],
    lastReachable: doc ? window.__ueReachable(frame, [...doc.body.querySelectorAll("*")].pop() || doc.body) : false,
  };
};
// True when an element of the panel's document lies in the visible frame and inside every ancestor that clips it.
window.__ueReachable = (frame, element) => {
  const doc = frame.contentDocument, area = doc.scrollingElement || doc.documentElement, box = element.getBoundingClientRect();
  const inside = (outer) => box.left >= outer.left - 1 && box.top >= outer.top - 1 && box.right <= outer.right + 1 && box.bottom <= outer.bottom + 1;
  if (!inside({ left: 0, top: 0, right: area.clientWidth, bottom: area.clientHeight })) return false;
  for (let parent = element.parentElement; parent && parent !== doc.body; parent = parent.parentElement) {
    const style = doc.defaultView.getComputedStyle(parent);
    if ((style.overflowX !== "visible" || style.overflowY !== "visible") && !inside(parent.getBoundingClientRect())) return false;
  }
  return true;
};
// What has focus: proxy:<id> (a panel host proxy), glance:<key>, host:<action>, or the element's tag.
window.__ueFocus = () => {
  const active = document.activeElement;
  if (!active || active === document.body) return "body";
  if (active.hasAttribute("data-ue-proxy")) return "proxy:" + active.getAttribute("data-ue-proxy");
  if (active.getAttribute("data-testid") === "ue-glance") return "glance:" + active.getAttribute("data-ue-glance");
  if (active.hasAttribute("data-ue-panel-action")) return "host:" + active.getAttribute("data-ue-panel-action");
  return active.localName;
};
// The host's focus ring and the box of the panel control with this id on the page (the frame may be scaled).
// The world's parts (Lab packet QD-3B): the marks and the card the mount added to the Scene, and where they are drawn.
window.__ueWorld = () => {
  const ext = window.__wowExtensions, world = ext && ext.world;
  if (!world) return null;
  const card = world.card && world.card.shown();
  const canvas = [...document.querySelectorAll("canvas")].sort((a, b) => b.clientWidth * b.clientHeight - a.clientWidth * a.clientHeight)[0];
  const box = canvas ? canvas.getBoundingClientRect() : null;
  const onCanvas = (at) => !!at && !!box && at[0] >= box.left && at[0] <= box.right && at[1] >= box.top && at[1] <= box.bottom;
  const marks = [...world.marks.entries()].map(([key, id]) => ({ key, id, at: ext.screenOf(id, 0.5, 0.5) }));
  return { layer: world.layer, marks: marks.map((mark) => ({ ...mark, onCanvas: onCanvas(mark.at) })), card: card ? { ...card, at: ext.screenOf(card.id, 0.5, 0.5) } : null };
};
// The screen point of the world card's control with this id: its box in the card painter's laid-out document, as a uv.
window.__ueWorldControl = (id) => {
  const world = window.__wowExtensions && window.__wowExtensions.world, card = world && world.card && world.card.shown();
  const frame = document.querySelector('[data-testid="ue-world-card-frame"]');
  const control = frame && frame.contentDocument && frame.contentDocument.getElementById(id);
  if (!card || !control) return null;
  const box = control.getBoundingClientRect();
  return window.__wowExtensions.screenOf(card.id, (box.left + box.width / 2) / 320, (box.top + box.height / 2 + 32) / 232);
};
window.__ueRing = (id) => {
  const host = document.querySelector('[data-testid="ue-panel-host"]');
  const ring = host && host.querySelector('[data-testid="ue-panel-ring"]');
  const frame = host && host.querySelector('[data-testid="ue-panel-frame"]');
  const control = frame && frame.contentDocument.getElementById(id);
  if (!control) return null;
  const rect = frame.getBoundingClientRect(), scale = rect.width / frame.offsetWidth, box = control.getBoundingClientRect();
  const page = [rect.left + box.left * scale, rect.top + box.top * scale, box.width * scale, box.height * scale].map(Math.round);
  if (!ring || getComputedStyle(ring).display === "none") return { ring: null, control: page };
  const mark = ring.getBoundingClientRect();
  return { ring: [mark.left, mark.top, mark.width, mark.height].map(Math.round), control: page, outline: getComputedStyle(ring).outlineStyle };
};
`;

/** Clicks the glance of `label` (a click, as a visitor's). */
const selectGlance = (page, label) => page.evaluate((label) => {
  const button = document.querySelector(`[data-testid="ue-glance"][data-ue-glance^="${label}#"]`);
  if (!button) return false;
  button.click();
  return true;
}, label);
const shot = async (page, name, prefix = "ue-qd1") => { if (SHOT_DIR) await page.screenshot({ path: join(SHOT_DIR, `${prefix}-${name}.png`) }); };
/** Turns the view until the point `pointOf()` gives stands at [x, y], by dragging on empty ground (0.004 rad a
 * pixel; about 858 pixels to the radian at the middle of a 1200 by 800 view). The point is read again after each drag. */
async function turnTo(page, pointOf, x, y) {
  for (let round = 0; round < 2; round += 1) {
    const at = await pointOf();
    if (!at) return;
    const dx = (x - at[0]) / 3.43, dy = (y - at[1]) / 3.43;
    await page.mouse.move(900, 300);
    await page.mouse.down();
    for (let step = 1; step <= 8; step += 1) await page.mouse.move(900 + step * dx / 8, 300 + step * dy / 8);
    await page.mouse.up();
    await sleep(200);
  }
}
/** Goes closer along the view, a wheel step at a time, until `widthOf()` is at least `width` pixels. */
async function closerUntil(page, widthOf, width) {
  await page.mouse.move(600, 400);
  for (let step = 0; step < 40; step += 1) {
    const seen = await widthOf();
    if (!(seen < width)) return;
    await page.mouse.wheel({ deltaY: -25 });
    await sleep(60);
  }
}
/** For the pictures: the marks in the middle of the view and big enough to read. */
async function lookAtMarks(page) {
  const middle = () => page.evaluate(() => {
    const world = window.__ueWorld(), at = world ? world.marks.map((mark) => mark.at).filter(Boolean) : [];
    return at.length ? [at.reduce((sum, p) => sum + p[0], 0) / at.length, at.reduce((sum, p) => sum + p[1], 0) / at.length] : null;
  });
  await turnTo(page, middle, 600, 400);
  await closerUntil(page, () => page.evaluate(() => {
    const ext = window.__wowExtensions, world = ext && ext.world, id = world && [...world.marks.values()][0];
    const left = id && ext.screenOf(id, 0, 0.5), right = id && ext.screenOf(id, 1, 0.5);
    return left && right ? Math.hypot(right[0] - left[0], right[1] - left[1]) : null;
  }), WORLD_MARK_WIDTH);
}
/** For the pictures: the card big enough to read, left of the page panel. */
async function lookAtCard(page) {
  const cardAt = () => page.evaluate(() => { const world = window.__ueWorld(); return world && world.card ? world.card.at : null; });
  await turnTo(page, cardAt, 600, 400);
  await closerUntil(page, () => page.evaluate(() => {
    const ext = window.__wowExtensions, card = ext && ext.world && ext.world.card && ext.world.card.shown();
    const left = card && ext.screenOf(card.id, 0, 0.5), right = card && ext.screenOf(card.id, 1, 0.5);
    return left && right ? Math.hypot(right[0] - left[0], right[1] - left[1]) : null;
  }), WORLD_CARD_WIDTH);
  await turnTo(page, cardAt, 300, 300);
}
/** Waits until the panel host shows `size` for the extension `label`; resolves what it shows, or null. */
const panelShown = (page, label, size) => page.waitForFunction((label, size) => {
  const shown = window.__uePanel();
  return shown && shown.size === size && String(shown.key).startsWith(`${label}#`) && shown.text ? shown : null;
}, { timeout: 15000 }, label, size).then((handle) => handle.jsonValue(), () => null);

/** Answers the QD-4 first-use dialogs as they come: plan[label] is "allow", "not-now", or "escape". Returns labels seen. */
async function answerDialogs(page, plan) {
  return page.evaluate(async (plan, waitMs) => {
    const seen = [];
    const end = performance.now() + waitMs;
    while (performance.now() < end && !Object.keys(plan).every((label) => seen.includes(label))) {
      const dialog = [...document.querySelectorAll('[data-qd-prompt-card="true"], [data-testid="ue-consent-dialog"]')].find((item) => !item.__ueAnswered);
      if (!dialog) { await new Promise((done) => setTimeout(done, 100)); continue; }
      dialog.__ueAnswered = true;
      const label = String(dialog.getAttribute("data-ue-extension") || "").replace(/#\d+$/, "");
      seen.push(label);
      const act = plan[label] || "not-now";
      if (act === "escape") {
        dialog.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
      } else if (act === "allow") {
        const btn = dialog.querySelector('[data-qd-allow="true"]') || dialog.querySelector('[data-ue-action="allow"]');
        if (btn) btn.click();
      } else {
        const btn = dialog.querySelector('[data-qd-not-now="true"]') || dialog.querySelector('[data-ue-action="deny"]');
        if (btn) btn.click();
      }
    }
    return seen;
  }, plan, WAIT_MS);
}

/** Runs both page loads. Resolves { facts, problem }, never rejects. */
async function runPage() {
  const facts = {};
  let servers = [], netServer = null, browser = null, problem = null;
  try {
    netServer = await startNetServer({ allowOrigin: `http://127.0.0.1:${PORT}` });
    const text5a = (await readFile(fileURLToPath(new URL(`./fixtures/extension-host/world/${WORLD_5A_PATH.split("/").pop()}`, import.meta.url)), "utf8")).split(WORLD_5A_ORIGIN).join(netServer.origin);
    facts.world5a = JSON.parse(text5a);
    const marked = JSON.parse(text5a);
    marked.nodes.find((node) => node.label === "pointer-listener").webofworlds_extension.universal_extensions[0].glance = MARKUP_GLANCE;
    const world = JSON.parse(text5a);
    for (const node of world.nodes) delete node.webofworlds_extension;
    const pages = {
      "/vendor/extension-host/extension-host.mjs": { type: ".mjs", body: HOST_WRAPPER },
      [PLAIN_WORLD_PATH]: { type: ".json", body: JSON.stringify(world) },
      [MARKUP_WORLD_PATH]: { type: ".json", body: JSON.stringify(marked) },
      "/worlds.json": { type: ".json", body: JSON.stringify(publicWorlds(loadWorlds())) },
    };
    servers = await startServers({
      port: PORT, netOrigin: netServer.origin,
      pages,
      routes: [["/__ue-real-host/", "runtime/extension-host/"]],
    });
    const makerOrigin = `http://127.0.0.1:${servers[1].address().port}`;
    facts.makerOrigin = makerOrigin;
    pages[NO_COPY_WORLD_PATH] = {
      type: ".json",
      body: JSON.stringify({
        spatialID: "extension-page-no-copy",
        title: "Extension no-copy world",
        root: 0,
        nodes: [
          { id: 0, label: "extension-page-no-copy", children: [1], localTransform: [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1] },
          {
            id: 1, parent: 0, label: "maker-box", children: [],
            localTransform: [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, -2, 1],
            webofworlds_extension: {
              universal_extensions: [{
                module: { url: `${makerOrigin}/fixtures/extension-host/world/box-maker.wasm`, integrity: "sha256-J+MEtqq8G4EwEbY5a6uiiQeUFTAXd9T4aSX6AiMsHqk=", binding: "ue-core/0" },
                interface: "ue:host@0.1.0",
                attach: { kind: "world-node" },
                requests: ["ue.console.log", "ue.scene.nodes"],
                limits: {},
                glance: { line1: "Box maker", line2: "No place copy", icon: "shop", action: "Open" },
              }],
            },
          },
        ],
      }),
    };
    const { default: puppeteer } = await import("puppeteer-core");
    browser = await puppeteer.launch({ executablePath: findBrowser(), headless: true, args: ["--no-first-run", "--no-default-browser-check"] });
    const page = await browser.newPage();
    await page.setViewport({ width: 1200, height: 800 });
    await page.evaluateOnNewDocument(IN_PAGE);
    if (SHOT_DIR) mkdirSync(SHOT_DIR, { recursive: true });
    // Every request the page makes, in order.
    const requests = [];
    page.on("request", (request) => requests.push(request.url()));

    // The 5a world. At load: one glance per extension, nothing started.
    await page.goto(pageUrl(WORLD_5A_PATH), { waitUntil: "load", timeout: WAIT_MS });
    await page.waitForFunction(() => document.body.hasAttribute("data-wow-extensions"), { timeout: WAIT_MS });
    await page.waitForSelector('[data-testid="ue-glances"] [data-testid="ue-glance"]', { timeout: 10000 }).catch(() => {});
    facts.glances = await page.evaluate(() => window.__ueGlances());
    await shot(page, "glances-at-load");

    // Case hover-is-silent: pointer enter, move and leave over each glance, then thirty seconds in view.
    const quietFrom = requests.length;
    for (const glance of facts.glances) {
      const box = await page.$(`[data-testid="ue-glance"][data-ue-glance="${glance.key}"]`).then((handle) => handle && handle.boundingBox());
      if (!box) continue;
      await page.mouse.move(box.x + 4, box.y + box.height / 2);
      await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2, { steps: 5 });
      await page.mouse.move(box.x + box.width - 4, box.y + box.height / 2, { steps: 5 });
    }
    await page.mouse.move(600, 120);
    await sleep(HOVER_IN_VIEW_MS);
    facts.hover = {
      requests: requests.slice(quietFrom),
      started: await page.evaluate(() => (globalThis.__uePageCheck || []).map((item) => item.label)),
      counts: await page.evaluate(() => JSON.parse(document.body.getAttribute("data-wow-extensions") || "{}")),
    };

    // One glance selected: pointer-listener starts cleanly with NO question at start; Who knows count stays Private.
    facts.whoKnows = {
      before: await page.evaluate(() => {
        const el = document.querySelector('[data-testid="ue-who-knows-count"]');
        return el ? el.textContent.trim() : null;
      }),
    };
    facts.dialogs = [];
    facts.selected = await selectGlance(page, "pointer-listener");
    await page.waitForFunction(() => window.__ueGlances().some((item) => /^pointer-listener#/.test(item.key) && item.state === "running"), { timeout: 10000 }).catch(() => {});
    await sleep(500);
    await shot(page, "one-selected");
    // Select fetcher: its first network.fetch opens the QD-4 question; capture screenshots of question + ? detail, then Allow.
    facts.selected = (await selectGlance(page, "fetcher")) && facts.selected;
    const fetcherDialog = await page.waitForSelector('[data-qd-prompt-card="true"][data-ue-extension^="fetcher#"]', { timeout: 10000 }).then(() => true, () => false);
    if (fetcherDialog) {
      facts.dialogs.push("fetcher");
      await sleep(150);
      await shot(page, "question", "ue-qd4");
      await page.click('[data-qd-prompt-card="true"] [data-qd-detail-toggle="true"]');
      await sleep(150);
      await shot(page, "detail", "ue-qd4");
      await page.click('[data-qd-prompt-card="true"] [data-qd-allow="true"]');
    }
    // Select storage-user: its first storage call opens a QD-4 question; press real Escape (= Not now).
    facts.selected = (await selectGlance(page, "storage-user")) && facts.selected;
    const storageDialog = await page.waitForSelector('[data-qd-prompt-card="true"][data-ue-extension^="storage-user#"]', { timeout: 10000 }).then(() => true, () => false);
    if (storageDialog) {
      facts.dialogs.push("storage-user");
      await page.keyboard.press("Escape");
      await sleep(150);
    }

    // Wait for fetcher's first live-data request to succeed -> Who knows count updates to "1 knows".
    facts.fetchOk = await page.waitForFunction(() => {
      const ext = window.__ueExt("fetcher");
      return !!ext && ext.events.some((item) => item.event && item.event.type === "fetch" && item.event.status === 200 && !item.event.error);
    }, { timeout: 10000 }).then(() => true, () => false);
    facts.whoKnows.afterAllow = await page.waitForFunction(() => {
      const el = document.querySelector('[data-testid="ue-who-knows-count"]');
      return el && el.textContent.trim() !== "Private" ? el.textContent.trim() : null;
    }, { timeout: 5000 }).then((h) => h.jsonValue(), () => page.evaluate(() => {
      const el = document.querySelector('[data-testid="ue-who-knows-count"]');
      return el ? el.textContent.trim() : null;
    }));

    // Open the Who knows page from the count button, inspect & screenshot it, and click Withdraw there.
    const wkOpened = await page.evaluate(() => {
      const btn = document.querySelector('[data-testid="ue-who-knows-count"]');
      if (!btn) return false;
      btn.click();
      return true;
    });
    if (wkOpened) {
      await page.waitForSelector('[data-testid="ue-who-knows-panel"]', { timeout: 5000 }).catch(() => {});
      await sleep(200);
      facts.whoKnows.panel = await page.evaluate(() => {
        const panel = document.querySelector('[data-testid="ue-who-knows-panel"]');
        if (!panel) return null;
        return {
          text: panel.textContent,
          rows: [...panel.querySelectorAll('[data-qd-told-extension]')].map((li) => ({
            key: li.getAttribute("data-qd-told-extension"),
            text: li.textContent,
          })),
          hasRecall: !!panel.querySelector('[data-qd-recall-notice="true"]'),
          hasForget: !!panel.querySelector('[data-qd-forget-world="true"]'),
        };
      });
      await shot(page, "who-knows", "ue-qd4");
    }
    facts.fetchBefore = await page.evaluate(() => window.__ueFetchLines("fetcher"));
    facts.withdrawClicked = await page.evaluate(() => {
      const button = document.querySelector('[data-testid="ue-who-knows-panel"] [data-ue-withdraw^="fetcher#"]')
        || document.querySelector('[data-testid="ue-who-knows-panel"] [data-qd-withdraw-one^="fetcher#"]');
      if (!button || button.disabled) return false;
      button.click();
      return true;
    });
    await sleep(2000);
    facts.fetchAfter = (await page.evaluate(() => window.__ueFetchLines("fetcher"))).slice(facts.fetchBefore.length);
    await page.evaluate(() => {
      const closeBtn = document.querySelector('[data-testid="ue-who-knows-panel"] [data-qd-who-knows-close="true"]');
      if (closeBtn) closeBtn.click();
    });

    // Case 1: the header button opens the Extensions panel.
    facts.button = await page.waitForSelector('[data-testid="header-actions"] [data-testid="extensions-toggle"]', { timeout: 5000 }).then(() => true, () => false);
    if (facts.button) {
      await page.evaluate(() => document.querySelector('[data-testid="extensions-toggle"]').click());
      await sleep(300);
      facts.panelRows = await page.evaluate(() => [...document.querySelectorAll('[data-testid="ue-extensions-panel"] [data-ue-extension]')]
        .map((row) => row.getAttribute("data-ue-extension").replace(/#\d+$/, "")));
      await page.evaluate(() => { if (document.querySelector('[data-testid="ue-extensions-panel"]')) document.querySelector('[data-testid="extensions-toggle"]').click(); });
    }

    // Case 3: click the scene canvas at the pointer listener's node -> first-use question -> Allow -> click again reaches it.
    const clickPointerCanvas = async () => page.evaluate(async () => {
      const THREE = await import("three");
      const controls = window.__wowViewControls;
      if (!controls) return { error: "the page has no view controls" };
      const canvas = [...document.querySelectorAll("canvas")].sort((a, b) => b.clientWidth * b.clientHeight - a.clientWidth * a.clientHeight)[0];
      const rect = canvas.getBoundingClientRect();
      const pose = controls.pose();
      const camera = new THREE.PerspectiveCamera(50, rect.width / rect.height, 0.1, 2000);
      camera.position.fromArray(pose.position);
      camera.lookAt(new THREE.Vector3().fromArray(pose.position).add(new THREE.Vector3().fromArray(pose.direction)));
      camera.updateMatrixWorld();
      const ndc = new THREE.Vector3(2, 0.25, 0).project(camera);
      const x = rect.left + ((ndc.x + 1) / 2) * rect.width, y = rect.top + ((1 - ndc.y) / 2) * rect.height;
      const init = { clientX: x, clientY: y, bubbles: true, pointerId: 1, pointerType: "mouse", isPrimary: true, button: 0 };
      canvas.dispatchEvent(new PointerEvent("pointermove", init));
      canvas.dispatchEvent(new PointerEvent("pointerdown", init));
      canvas.dispatchEvent(new PointerEvent("pointerup", init));
      canvas.dispatchEvent(new MouseEvent("click", init));
      await new Promise((done) => setTimeout(done, 400));
      const ext = window.__ueExt("pointer-listener");
      return { at: [Math.round(x), Math.round(y)], events: ext ? ext.events.filter((item) => item.event && item.event.type === "pointer").map((item) => item.event.event) : null };
    });
    await clickPointerCanvas();
    facts.dialogs.push(...await answerDialogs(page, { "pointer-listener": "allow" }));
    facts.click = await clickPointerCanvas();

    // A world without extensions: no button, no glances.
    await page.goto(pageUrl(PLAIN_WORLD_PATH), { waitUntil: "load", timeout: WAIT_MS });
    await page.waitForFunction(() => document.body.hasAttribute("data-wow-assets-loaded"), { timeout: WAIT_MS });
    await sleep(1500);
    facts.plain = await page.evaluate(() => ({
      header: !!document.querySelector('[data-testid="header-actions"]'),
      button: !!document.querySelector('[data-testid="extensions-toggle"]'),
      glances: !!document.querySelector('[data-testid="ue-glances"]'),
    }));

    // The same world with markup in the pointer listener's glance lines.
    await page.goto(pageUrl(MARKUP_WORLD_PATH), { waitUntil: "load", timeout: WAIT_MS });
    await page.waitForFunction(() => document.body.hasAttribute("data-wow-extensions"), { timeout: WAIT_MS });
    await page.waitForSelector('[data-testid="ue-glances"] [data-testid="ue-glance"]', { timeout: 10000 }).catch(() => {});
    await sleep(500);
    facts.markup = await page.evaluate(() => ({
      glance: window.__ueGlances().find((item) => /^pointer-listener#/.test(item.key)) || null,
      markupElements: document.querySelectorAll('[data-testid="ue-glances"] b, [data-testid="ue-glances"] img').length,
      ran: globalThis.__ueGlanceRan,
    }));

    // The panel world: the card after selection, the full panel after a click in the card, the question mark, an RP1 panel.
    await page.goto(pageUrl(PANEL_WORLD_PATH), { waitUntil: "load", timeout: WAIT_MS });
    await page.waitForFunction(() => document.body.hasAttribute("data-wow-extensions"), { timeout: WAIT_MS });
    await page.waitForSelector('[data-testid="ue-glances"] [data-testid="ue-glance"]', { timeout: 10000 }).catch(() => {});
    facts.panel = { before: await page.evaluate(() => window.__uePanel()) };
    // Keyboard (Lab packet QD-3A2): Enter on the coffee-stand glance, Escape, Enter again, then Tab and Shift and Tab.
    facts.kb = {};
    facts.kb.glanceFocused = await page.evaluate(() => {
      const button = document.querySelector('[data-testid="ue-glance"][data-ue-glance^="coffee-stand#"]');
      if (!button) return false;
      button.focus();
      return document.activeElement === button;
    });
    await page.keyboard.press("Enter");
    facts.kb.card = await panelShown(page, "coffee-stand", "card");
    await sleep(300);
    facts.kb.openFocus = await page.evaluate(() => window.__ueFocus());
    await page.keyboard.press("Escape");
    await sleep(300);
    facts.kb.afterEscape = await page.evaluate(() => ({ panel: window.__uePanel(), focus: window.__ueFocus() }));
    await page.keyboard.press("Enter");
    await panelShown(page, "coffee-stand", "card");
    await sleep(300);
    await page.keyboard.press("Tab");
    await page.keyboard.down("Shift");
    await page.keyboard.press("Tab");
    await page.keyboard.up("Shift");
    await sleep(200);
    facts.kb.ringFocus = await page.evaluate(() => window.__ueFocus());
    facts.kb.ring = await page.evaluate(() => window.__ueRing("order"));
    await shot(page, "kb-ring", "ue-qd3a2");
    facts.panel.selected = await selectGlance(page, "coffee-stand");
    facts.panel.card = await panelShown(page, "coffee-stand", "card");
    if (facts.panel.card) {
      await shot(page, "panel-card", "ue-qd3a");
      const at = await page.evaluate(() => {
        const frame = document.querySelector('[data-testid="ue-panel-frame"]');
        const rect = frame.getBoundingClientRect(), title = frame.contentDocument.querySelector(".title").getBoundingClientRect();
        return [rect.left + title.left + title.width / 2, rect.top + title.top + title.height / 2];
      });
      await page.mouse.click(at[0], at[1]);
      facts.panel.full = await panelShown(page, "coffee-stand", "full");
      await sleep(300);
      await shot(page, "panel-full", "ue-qd3a");
      await page.click('[data-testid="ue-panel-host"] [data-ue-panel-action="help"]');
      await sleep(300);
      facts.panel.help = await page.evaluate(() => {
        const row = document.querySelector('[data-testid="ue-extensions-panel"] [data-ue-focused]');
        return row ? row.getAttribute("data-ue-extension") : null;
      });
      await page.evaluate(() => { if (document.querySelector('[data-testid="ue-extensions-panel"]')) document.querySelector('[data-testid="extensions-toggle"]').click(); });
    }
    await selectGlance(page, "camera-card");
    facts.panel.rp1 = await panelShown(page, "camera-card", "card");
    await sleep(300);
    if (facts.panel.rp1) await shot(page, "panel-rp1", "ue-qd3a");
    if (facts.panel.rp1) await shot(page, "rp1-whole", "ue-qd3a2");

    // The world (Lab packet QD-3B): the panel world again, fresh; marks, a click on a mark, a click on the card.
    await page.goto(pageUrl(PANEL_WORLD_PATH), { waitUntil: "load", timeout: WAIT_MS });
    await page.waitForFunction(() => document.body.hasAttribute("data-wow-extensions"), { timeout: WAIT_MS });
    await page.mouse.move(600, 420);
    await page.mouse.wheel({ deltaY: -WORLD_CLOSER });
    await sleep(300);
    await page.waitForFunction(() => { const world = window.__ueWorld(); return world && world.marks.length && world.marks.every((mark) => mark.at); }, { timeout: 10000 }).catch(() => {});
    await lookAtMarks(page);
    facts.world = { marks: await page.waitForFunction(() => { const world = window.__ueWorld(); return world && world.marks.length && world.marks.every((mark) => mark.at) ? world : null; }, { timeout: 10000 }).then((handle) => handle.jsonValue(), () => page.evaluate(() => window.__ueWorld())) };
    await sleep(500);
    await shot(page, "glance-marks", "ue-qd3b");
    const mark = facts.world.marks && facts.world.marks.marks.find((item) => /^coffee-stand#/.test(item.key));
    if (mark && mark.at) {
      await page.mouse.click(mark.at[0], mark.at[1]);
      facts.world.card = await page.waitForFunction(() => { const world = window.__ueWorld(); return world && world.card && world.card.at ? world.card : null; }, { timeout: 15000 }).then((handle) => handle.jsonValue(), () => null);
      facts.world.panel = await page.evaluate(() => window.__uePanel());
      if (facts.world.card) await lookAtCard(page);
      await sleep(500);
      await shot(page, "card", "ue-qd3b");
      const order = facts.world.card ? await page.evaluate(() => window.__ueWorldControl("order")) : null;
      facts.world.orderAt = order;
      if (order) {
        const before = await page.evaluate(() => { const ext = window.__ueExt("panel-maker"); return ext ? ext.events.length : 0; });
        await page.mouse.click(order[0], order[1]);
        await sleep(1000);
        facts.world.clicks = await page.evaluate((before) => {
          const ext = window.__ueExt("panel-maker");
          return ext ? ext.events.slice(before).filter((item) => item.event && item.event.type === "panel").map((item) => item.event) : null;
        }, before);
        await shot(page, "card-clicked", "ue-qd3b");
      }
    }

    // No-copy world (QD-4 check 7: maker-code-asks-first): mark on glance, selecting asks first, Not now fetches & starts nothing.
    const noCopyFrom = requests.length;
    await page.goto(pageUrl(NO_COPY_WORLD_PATH), { waitUntil: "load", timeout: WAIT_MS });
    await page.waitForFunction(() => document.body.hasAttribute("data-wow-extensions"), { timeout: WAIT_MS });
    await page.waitForSelector('[data-testid="ue-glance"][data-ue-glance^="maker-box#"]', { timeout: 10000 }).catch(() => {});
    await sleep(300);
    const noCopyMark = await page.evaluate(() => {
      const btn = document.querySelector('[data-testid="ue-glance"][data-ue-glance^="maker-box#"]');
      return btn ? {
        attr: btn.getAttribute("data-ue-tells-maker"),
        markText: (btn.querySelector('[data-ue-tells-maker-mark="true"]') || {}).textContent || "",
      } : null;
    });
    const beforeMakerSelect = requests.length;
    await selectGlance(page, "maker-box");
    const makerDialog = await page.waitForSelector('[data-qd-prompt-card="true"][data-ue-extension^="maker-box#"]', { timeout: 4000 }).then(() => true, () => false);
    const makerReqsWhileOpen = requests.slice(beforeMakerSelect).filter((url) => url.startsWith(makerOrigin));
    const makerDialogInfo = makerDialog ? await page.evaluate(() => {
      const d = document.querySelector('[data-qd-prompt-card="true"]');
      const res = {
        question: (d.querySelector('[data-qd-question="true"]') || {}).textContent || "",
        hasNotice: !!d.querySelector('[data-qd-maker-notice="true"]'),
      };
      const notNow = d.querySelector('[data-qd-not-now="true"]');
      if (notNow) notNow.click();
      return res;
    }) : null;
    await sleep(800);
    facts.noCopy = {
      mark: noCopyMark,
      dialogShown: makerDialog,
      dialogInfo: makerDialogInfo,
      makerReqsWhileOpen,
      makerReqsAfterNotNow: requests.slice(noCopyFrom).filter((url) => url.startsWith(makerOrigin)),
      counts: await page.evaluate(() => JSON.parse(document.body.getAttribute("data-wow-extensions") || "{}")),
      glanceState: await page.evaluate(() => {
        const g = window.__ueGlances().find((item) => /^maker-box#/.test(item.key));
        return g ? g.state : null;
      }),
      whoKnows: await page.evaluate(() => {
        const el = document.querySelector('[data-testid="ue-who-knows-count"]');
        return el ? el.textContent.trim() : null;
      }),
    };
  } catch (error) {
    problem = oneLine(error);
  } finally {
    await stopBrowser(browser);
    for (const server of servers) await stopServer(server);
    if (netServer) await netServer.close();
  }
  return { facts, problem };
}

const { facts, problem } = await runPage();
const must = (value, message) => { if (!value) throw new Error(`${message}${problem ? ` (${problem})` : ""}`); };

// The glance each 5a extension shows: its own, or the host's (node label, then "Extension").
const expectedGlances = () => (facts.world5a ? facts.world5a.nodes : []).filter((node) => node.webofworlds_extension).map((node) => {
  const glance = node.webofworlds_extension.universal_extensions[0].glance;
  return { label: node.label, line1: glance ? glance.line1 : node.label, line2: glance ? glance.line2 : "Extension" };
});
const glanceOfLabel = (list, label) => (list || []).find((item) => String(item.key).startsWith(`${label}#`));

await check("glance-shown", "The test world shows one glance per extension with its two lines as plain text, the host's for one without; markup in a line shows as text", () => {
  const shown = facts.glances || [];
  const expected = expectedGlances();
  must(expected.length === 3 && shown.length === expected.length, `the page shows ${shown.length} glance(s) for ${expected.length} extensions: ${JSON.stringify(shown.map((item) => item.key))}`);
  for (const want of expected) {
    const seen = glanceOfLabel(shown, want.label);
    must(seen && seen.line1 === want.line1 && seen.line2 === want.line2, `the glance of ${want.label} shows ${JSON.stringify(seen && [seen.line1, seen.line2])}, not ${JSON.stringify([want.line1, want.line2])}`);
    must(seen.state === "not started", `the glance of ${want.label} is ${seen.state} at load`);
  }
  must(facts.plain && facts.plain.glances === false, "a world without extensions shows glances");
  const marked = facts.markup && facts.markup.glance;
  must(marked, `the markup world shows no glance for the pointer listener (${JSON.stringify(facts.markup)})`);
  must(marked.line1 === MARKUP_GLANCE.line1 && marked.line2 === MARKUP_GLANCE.line2, `a glance line with markup shows as ${JSON.stringify([marked.line1, marked.line2])}, not as its text`);
  must(marked.elementsInLines === 0 && facts.markup.markupElements === 0 && facts.markup.ran === undefined,
    `the markup in a glance line made ${marked.elementsInLines} element(s) in the lines (ran: ${facts.markup.ran})`);
});

await check("hover-is-silent", "Pointer enter, move and leave over every glance, then thirty seconds in view: no request and no start", () => {
  must(facts.hover, "the hover step did not run");
  must((facts.glances || []).length === 3, `there were ${(facts.glances || []).length} glances to hover`);
  must(facts.hover.requests.length === 0, `hovering and waiting made ${facts.hover.requests.length} request(s): ${JSON.stringify(facts.hover.requests.slice(0, 5).map((url) => url.slice(0, 120)))}`);
  must(facts.hover.started.length === 0, `hovering started ${JSON.stringify(facts.hover.started)}`);
  must(facts.hover.counts.not_started === 3 && facts.hover.counts.mounted === 0, `after hovering the page counts ${JSON.stringify(facts.hover.counts)}`);
});

await check("page-extensions-button", "The world header shows the Extensions button; a click opens the panel listing the fetcher, the storage user and the pointer listener; a world without extensions shows no button", () => {
  must(facts.button, "no Extensions button in the world header");
  const rows = facts.panelRows || [];
  must(["fetcher", "storage-user", "pointer-listener"].every((label) => rows.includes(label)), `the panel lists ${JSON.stringify(rows)}`);
  must(facts.plain && facts.plain.header, "the world without extensions has no header actions");
  must(!facts.plain.button, "a world without extensions shows the Extensions button");
});

await check("page-withdraw", "After Allow the fetcher's fetch succeeds; Withdraw for the fetcher in the panel makes its next fetch return -2", () => {
  must(facts.fetchOk, `after Allow the fetcher's fetch did not succeed: ${JSON.stringify(facts.fetchBefore)}`);
  must(facts.withdrawClicked, "the panel has no enabled Withdraw button for the fetcher");
  const after = facts.fetchAfter || [];
  must(after.length > 0 && after.every((line) => line === "fetch -2"), `after Withdraw the fetches returned ${JSON.stringify(after)}`);
});

await check("page-pointer-click", "After its glance is selected and ue.input.pointer allowed, a click on the canvas at the pointer listener's node reaches it as a click event", () => {
  must(facts.dialogs && facts.dialogs.includes("pointer-listener"), `no consent dialog for the pointer listener: ${JSON.stringify(facts.dialogs)}`);
  must(facts.click && !facts.click.error, `the click did not run: ${facts.click && facts.click.error}`);
  must(Array.isArray(facts.click.events) && facts.click.events.includes("click"), `no click reached the pointer listener at ${JSON.stringify(facts.click.at)}: ${JSON.stringify(facts.click.events)}`);
});

await check("page-panel-shown", "On the Lab page: selecting coffee-stand shows its card (320 by 200) in the host frame with its label; a click in the card shows its full panel (640 by 480); the question mark opens the Extensions panel at it; camera-card shows an RP1 panel with the camera placeholder", () => {
  const panel = facts.panel || {};
  must(facts.panel, "the panel world did not load");
  must(panel.before === null, `a panel shows before any selection: ${JSON.stringify(panel.before)}`);
  const card = panel.card;
  must(card, "no card showed after selecting coffee-stand");
  must(card.width === 320 && card.height === 200 && card.label === "Coffee stand" && /Two cups in the queue/.test(card.text), `the card: ${JSON.stringify(card)}`);
  const full = panel.full;
  must(full && full.width === 640 && full.height === 480 && /Order now/.test(full.text), `after a click in the card: ${JSON.stringify(full)}`);
  must(/^coffee-stand#/.test(String(panel.help)), `the question mark opened the Extensions panel at ${JSON.stringify(panel.help)}`);
  const rp1 = panel.rp1;
  must(rp1 && rp1.label === "Camera card" && /Live capture from camera/.test(rp1.text) && rp1.images.length === 1 && rp1.images[0].startsWith("data:image/png;base64"), `the RP1 panel: ${JSON.stringify(rp1)}`);
});

await check("page-world-glance-marks", "In the world: each glance of the panel world has a mark in the Scene's extensions layer, drawn on the canvas", () => {
  const marks = facts.world && facts.world.marks;
  must(marks && marks.layer === "extensions", `the world has no extensions layer: ${JSON.stringify(marks)}`);
  must(marks.marks.length === 2 && marks.marks.every((mark) => mark.onCanvas), `the marks: ${JSON.stringify(marks.marks)}`);
});

await check("page-world-card", "In the world: a mouse click on coffee-stand's mark starts it, and its card shows on a surface in the world and in the page panel", () => {
  must(facts.world && facts.world.card && /^coffee-stand#/.test(facts.world.card.key), `no card in the world after a click on coffee-stand's mark: ${JSON.stringify(facts.world)}`);
  must(facts.world.panel && /^coffee-stand#/.test(String(facts.world.panel.key)), `the page panel shows ${JSON.stringify(facts.world.panel)}`);
});

await check("page-world-card-click", "In the world: a mouse click at the card's Order button sends one click event to coffee-stand", () => {
  const clicks = (facts.world && facts.world.clicks) || [];
  must(facts.world && facts.world.orderAt, `the card's Order button has no place on the screen: ${JSON.stringify(facts.world)}`);
  must(clicks.length === 1 && clicks[0].id === "order" && clicks[0].event === "click" && clicks[0].size === "card", `the click on the card's Order button sent ${JSON.stringify(clicks)}`);
});

await check("page-panel-keyboard", "On the Lab page: Enter on the coffee-stand glance opens its card with focus on Order; Escape closes it and focus is back on that glance; after Tab and Shift and Tab the host's ring covers Order; the RP1 camera card opens at 640 by 480 with its last element in view", () => {
  const kb = facts.kb || {};
  must(facts.kb, "the panel world did not load");
  must(kb.glanceFocused && kb.card, `Enter on the coffee-stand glance did not open its card: ${JSON.stringify(kb)}`);
  must(kb.openFocus === "proxy:order", `focus after Enter on the glance is ${JSON.stringify(kb.openFocus)}, not the Order control`);
  must(kb.afterEscape && kb.afterEscape.panel === null, `the panel still shows after Escape: ${JSON.stringify(kb.afterEscape)}`);
  must(/^glance:coffee-stand#/.test(String(kb.afterEscape.focus)), `focus after Escape is ${JSON.stringify(kb.afterEscape.focus)}, not the coffee-stand glance`);
  const ring = kb.ring;
  must(kb.ringFocus === "proxy:order" && ring && ring.ring && ring.ring.every((value, at) => Math.abs(value - ring.control[at]) <= 2), `the ring on Order: focus ${JSON.stringify(kb.ringFocus)}, ${JSON.stringify(ring)}`);
  const rp1 = facts.panel && facts.panel.rp1;
  must(rp1 && rp1.width === 640 && rp1.height === 480 && rp1.lastReachable, `the RP1 camera card: ${JSON.stringify(rp1 && { width: rp1.width, height: rp1.height, lastReachable: rp1.lastReachable })}`);
});

await check("maker-code-asks-first", "In a world with no place copy, the glance carries the tells-the-maker mark, selecting asks first, and Not now sends no request to the maker and starts nothing", () => {
  const nc = facts.noCopy;
  must(nc, "the no-copy world did not load");
  must(nc.mark && nc.mark.attr === "true" && nc.mark.markText, `the glance does not carry the tells-the-maker mark: ${JSON.stringify(nc.mark)}`);
  must(nc.dialogShown && nc.dialogInfo && nc.dialogInfo.hasNotice, `selecting maker-box did not ask first: ${JSON.stringify(nc.dialogInfo)}`);
  must(nc.makerReqsWhileOpen.length === 0, `code was fetched before the answer: ${JSON.stringify(nc.makerReqsWhileOpen)}`);
  must(nc.makerReqsAfterNotNow.length === 0, `after Not now a request reached the maker: ${JSON.stringify(nc.makerReqsAfterNotNow)}`);
  must(nc.counts && nc.counts.mounted === 0 && nc.glanceState === "not started", `after Not now maker-box started: counts ${JSON.stringify(nc.counts)}, state ${JSON.stringify(nc.glanceState)}`);
  must(nc.whoKnows === "Private", `after Not now Who knows reads ${JSON.stringify(nc.whoKnows)}, not "Private"`);
});

await check("who-knows", "The count beside the glance list reads Private before any Allow and 1 knows after; the Who knows page lists that extension; Withdraw refuses the next fetch", () => {
  const wk = facts.whoKnows;
  must(wk, "the Who knows check did not run");
  must(wk.before === "Private", `before Allow the count reads ${JSON.stringify(wk.before)}, not "Private"`);
  must(wk.afterAllow === "1 knows", `after Allow the count reads ${JSON.stringify(wk.afterAllow)}, not "1 knows"`);
  must(wk.panel && wk.panel.rows.some((r) => /^fetcher#/.test(r.key) && /Fetcher/.test(r.text)), `the Who knows page does not list Fetcher: ${JSON.stringify(wk.panel)}`);
  must(wk.panel.hasRecall && wk.panel.hasForget, `the Who knows page is missing recall notice or Forget control: ${JSON.stringify(wk.panel)}`);
  must(facts.withdrawClicked, "no enabled Withdraw button on the Who knows page for Fetcher");
  const after = facts.fetchAfter || [];
  must(after.length > 0 && after.every((line) => line === "fetch -2"), `after Withdraw on Who knows the fetches returned ${JSON.stringify(after)}`);
});

const PAGE_FILE = "web/three-wow-presentation.mjs";
const GLANCE_FILE = "web/wow-extension-glance.mjs";
const MOUNT_FILE = "web/wow-extension-mount.mjs";
await finish({ checkFile: "src/wow-extension-page-browser-check.mjs", faults: [
  { statement: "glance-shown", name: "markup in a glance line is inserted as HTML", expect: /a glance line with markup shows as|the markup in a glance line made [1-9]/,
    edits: [{ file: GLANCE_FILE, find: "el(doc, \"span\", { style: \"font-weight:600;overflow-wrap:anywhere;\", text: glance.line1, attrs: { class: \"ue-glance-line1\" } }),",
      replace: "(() => { const span = el(doc, \"span\", { attrs: { class: \"ue-glance-line1\" } }); span.innerHTML = glance.line1; return span; })()," }] },
  { statement: "hover-is-silent", name: "hover prefetches the module", expect: /hovering and waiting made [1-9]\d* request/,
    edits: [{ file: GLANCE_FILE, find: "    button.addEventListener(\"click\", () => { void mounted.select(record); });\n",
      replace: "    button.addEventListener(\"click\", () => { void mounted.select(record); });\n    button.addEventListener(\"pointerenter\", () => { void fetch(new URL(record.validation.effective.module.url, doc.baseURI)).catch(() => {}); });\n" }] },
  { statement: "page-extensions-button", name: "mountExtensionUi does not add the button", expect: /no Extensions button in the world header/,
    edits: [{ file: PAGE_FILE, find: "      actions.prepend(button);\n", replace: "" }] },
  { statement: "page-withdraw", name: "the mount withdraw does nothing", expect: /after Withdraw the fetches returned/,
    edits: [{ file: MOUNT_FILE, find: "    void applyGrant(record, [...record.host_grant]);\n", replace: "" }] },
  { statement: "page-pointer-click", name: "mountExtensionUi does not attach the select of the extensions' layer", expect: /no click reached the pointer listener|no consent dialog for the pointer listener/,
    edits: [{ file: PAGE_FILE, find: "      if (mounted.world && engine) {\n", replace: "      if (false) {\n" }] },
  { statement: "page-world-glance-marks", name: "the viewer gives the mount no Scene", expect: /the world has no extensions layer/,
    edits: [{ file: PAGE_FILE, find: "      scene: worldScene,\n", replace: "" }] },
  { statement: "page-world-card", name: "mountExtensionUi does not attach the select of the extensions' layer", expect: /no card in the world after a click/,
    edits: [{ file: PAGE_FILE, find: "      if (mounted.world && engine) {\n", replace: "      if (false) {\n" }] },
  { statement: "page-world-card-click", name: "the card in the world finds no control under a click", expect: /the click on the card's Order button sent \[\]/,
    edits: [{ file: "web/wow-extension-world-panel.mjs", find: "      const control = painter.controlAt(point.x, point.y);", replace: "      const control = null;" }] },
  { statement: "page-panel-keyboard", name: "the glance does not say it opened the panel", expect: /focus after Enter on the glance is/,
    edits: [{ file: GLANCE_FILE, find: "      if (View && typeof View.CustomEvent === \"function\") button.dispatchEvent(", replace: "      if (false) button.dispatchEvent(" }] },
  { statement: "page-panel-shown", name: "mountExtensionUi does not draw the panel host", expect: /no card showed after selecting coffee-stand/,
    edits: [{ file: PAGE_FILE, find: "      document.body.append(panelHost.element);\n", replace: "" }] },
  { statement: "maker-code-asks-first", name: "the code is fetched before the answer", expect: /code was fetched before the answer|after Not now a request reached the maker|did not ask first/,
    edits: [{ file: MOUNT_FILE, find: "      if (isExternalCode && consent) {", replace: "      if (false) {" }] },
  { statement: "who-knows", name: "the count stays Private", expect: /after Allow the count reads "Private", not "1 knows"/,
    edits: [{ file: MOUNT_FILE, find: "    whoKnowsCount() { return toldMakers.size; },", replace: "    whoKnowsCount() { return 0; }," }] },
] });
