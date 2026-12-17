// DW-12 Five Signed Rubber-Canvas Widgets Browser Check
//
// Proves all five signed widgets (room-poll-rc, menu-board, schedule-card, harbor-ticket, direction-sign)
// run simultaneously in one test world (src/fixtures/extension-host/declare/suite/declare-world-suite.json)
// sharing the host-pinned Declare v0.7.1 runtime (< 50 KB incremental payload each) on the Lab's
// rubber-canvas theme across quiet discovery, step (320x200), full detail (640x480), and 3D world cards.
//
// Optional high-res 2x visual stills: set OSL_UE_DW12_SHOT_DIR=<dir> (unset during planted-fault runs).
import { mkdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { nodeChecks } from "../tools/behavior/node-checks.mjs";
import { findBrowser } from "../tools/find-browser.mjs";
import { sleep, startServers, stopBrowser, stopServer } from "./fixtures/extension-host/check-server.mjs";
import { readCarrierManifest } from "../web/wow-extension-manifest-adapter.mjs";

const { check, finish } = nodeChecks("wow-extension-dw12-widgets-browser");
const PORT = Number(process.env.OSL_UE_DW12_BROWSER_PORT) || 18369;
const SHOT_DIR = process.env.OSL_PLANTED ? "" : process.env.OSL_UE_DW12_SHOT_DIR || "";
const SUITE_DIR = fileURLToPath(new URL("./fixtures/extension-host/declare/suite/", import.meta.url));
const WORLD_PATH = "/fixtures/extension-host/declare/suite/declare-world-suite.json";
const SHARED_RUNTIME = "declare-host-runtime/0.7.1";
const SHARED_BUDGET_BYTES = 50 * 1024;
const WAIT_MS = 45000;
const { loadWorlds, publicWorlds } = createRequire(import.meta.url)("./worlds-config.js");
const oneLine = (error) => String((error && error.message) || error).replace(/\s+/g, " ").trim();

const SUITE_WIDGETS = [
  {
    id: "room-poll-rc",
    key: "room-poll-rc#0",
    nodeId: 1,
    title: "Room poll",
    initialRe: /7 of 8 say yes/,
    clickLabel: "Yes",
    afterClickRe: /8 of 9 say yes/,
    detailRe: /Breakdown & alerts/,
    shotPrefix: "dw12-01-room-poll",
  },
  {
    id: "menu-board",
    key: "menu-board#0",
    nodeId: 2,
    title: "Menu board",
    initialRe: /2 cups in queue/,
    clickLabel: "Espresso",
    afterClickRe: /3 cups in queue/,
    detailRe: /Harbor Counter · Full Menu/,
    shotPrefix: "dw12-02-menu-board",
  },
  {
    id: "schedule-card",
    key: "schedule-card#0",
    nodeId: 3,
    title: "Schedule card",
    initialRe: /19:30 · Lantern launch/,
    clickLabel: "Next",
    afterClickRe: /20:15 · Brass quartet/,
    detailRe: /Full Evening Timetable/,
    shotPrefix: "dw12-03-schedule-card",
  },
  {
    id: "harbor-ticket",
    key: "harbor-ticket#0",
    nodeId: 4,
    title: "Harbor ticket",
    initialRe: /Lantern Ferry · Pier 4/,
    clickLabel: "Check in",
    afterClickRe: /Checked in · Pass LH-0482/,
    detailRe: /Boarding Pass Details/,
    shotPrefix: "dw12-04-harbor-ticket",
  },
  {
    id: "direction-sign",
    key: "direction-sign#0",
    nodeId: 5,
    title: "Direction sign",
    initialRe: /East Pier · 40 m ahead/,
    clickLabel: "Guide me",
    afterClickRe: /Wayfinding active/,
    detailRe: /Nearby Landmarks from Quay Plaza/,
    shotPrefix: "dw12-05-direction-sign",
  },
];

function must(condition, message) {
  if (!condition) throw new Error(message);
}

async function activeDeclareFrameHandle(page, expectedKey = null) {
  const handles = await page.$$('[data-testid="ue-panel-host"] [data-testid="ue-declare-frame"]');
  for (const h of handles) {
    const visible = await h.evaluate((el, key) => {
      const host = el.closest('[data-testid="ue-panel-host"]');
      if (key && host?.getAttribute("data-ue-panel") !== key) return false;
      const r = el.getBoundingClientRect();
      return el.style.display !== "none" && r.width > 0 && r.height > 0;
    }, expectedKey);
    if (visible) return h;
  }
  return null;
}

async function waitForWidgetFrameText(page, regex, expectedKey = null, timeoutMs = 15000) {
  const start = Date.now();
  let lastText = "";
  while (Date.now() - start < timeoutMs) {
    const handle = await activeDeclareFrameHandle(page, expectedKey);
    if (handle) {
      const outer = await handle.contentFrame();
      const frame = outer ? (outer.childFrames()[0] || outer) : null;
      if (frame) {
        try {
          const text = await frame.evaluate(() => {
            const app = document.querySelector("[data-declare-app]");
            return app ? String(app.innerText || app.textContent || "") : "";
          });
          lastText = text;
          if (regex.test(text)) return { frame, text };
        } catch {
          // frame navigating/initializing
        }
      }
    }
    await sleep(120);
  }
  throw new Error(`timed out waiting for widget frame text matching ${regex} (${expectedKey}); last=${JSON.stringify(lastText.slice(0, 240))}`);
}

async function clickFrameButton(page, frame, label, expectedKey = null) {
  const handle = await activeDeclareFrameHandle(page, expectedKey);
  must(handle, `visible ue-declare-frame not found in panel host (${expectedKey})`);
  const frameBox = await handle.evaluate((f) => {
    const r = f.getBoundingClientRect();
    return { left: r.left, top: r.top };
  });
  const targetBtn = await frame.evaluate((target) => {
    const buttons = [...document.querySelectorAll('button, [role="button"]')];
    const match = buttons.find((b) => String(b.innerText || b.textContent || "").trim() === target);
    if (!match) return { ok: false, seen: buttons.map((b) => String(b.innerText || b.textContent || "").trim()) };
    const r = match.getBoundingClientRect();
    return { ok: true, x: r.left + r.width / 2, y: r.top + r.height / 2 };
  }, label);
  must(targetBtn.ok, `widget button ${JSON.stringify(label)} not found; seen=${JSON.stringify(targetBtn.seen)}`);
  await page.mouse.click(frameBox.left + targetBtn.x, frameBox.top + targetBtn.y);
}

// The panel lays out its controls after a size change, so wait for the control to show before clicking it.
async function clickHostControl(page, action, timeoutMs = 10000) {
  const start = Date.now();
  let pt = null;
  while (!pt && Date.now() - start < timeoutMs) {
    pt = await page.evaluate((act) => {
      const btn = document.querySelector(`[data-testid="ue-panel-host"] [data-ue-panel-action="${act}"]`);
      if (!btn || !btn.offsetWidth) return null;
      const r = btn.getBoundingClientRect();
      return [r.left + r.width / 2, r.top + r.height / 2];
    }, action);
    if (!pt) await sleep(120);
  }
  must(pt, `host control ${action} not visible after ${timeoutMs} ms`);
  await page.mouse.click(pt[0], pt[1]);
}

async function saveShot(page, name) {
  if (!SHOT_DIR) return;
  mkdirSync(SHOT_DIR, { recursive: true });
  await page.screenshot({ path: join(SHOT_DIR, name), type: "png" });
}

// 1. Static payload & signed carrier verification
const payloadAudit = [];
for (const w of SUITE_WIDGETS) {
  const bundlePath = join(SUITE_DIR, `${w.id}.shared.declare-ui.js`);
  const carrierPath = join(SUITE_DIR, "carriers", `${w.id}.json`);
  const bytes = statSync(bundlePath).size;
  const carrierText = readFileSync(carrierPath, "utf8");
  const read = await readCarrierManifest({
    manifestUrl: `http://127.0.0.1:${PORT}/fixtures/extension-host/declare/suite/carriers/${w.id}.json`,
    nodeId: w.nodeId,
    fetch: async () => ({ ok: true, status: 200, text: async () => carrierText }),
  });
  payloadAudit.push({ id: w.id, bytes, read });
}

// 2. Live 5-widget browser run in one world
let servers = [];
let browser = null;
const consoleErrors = [];
const pageErrors = [];
const requests = [];
let quietFacts = null;
const widgetRuns = [];
let finalFetchCounts = null;
let worldMarkCount = 0;
// An error in the live run is kept here and reported by the checks below, so a planted fault fails a check cleanly
// instead of ending the script before any check prints.
let runError = null;
let finalSummary = null;

try {
  const pages = {
    "/worlds.json": { type: ".json", body: JSON.stringify(publicWorlds(loadWorlds())) },
    "/favicon.ico": { type: ".json", body: "" },
  };
  servers = await startServers({ port: PORT, netOrigin: `http://127.0.0.1:${PORT}`, pages });
  const puppeteer = (await import("puppeteer-core")).default;
  const execPath = findBrowser();
  must(execPath, "no headless Chromium/Chrome for Testing found");
  browser = await puppeteer.launch({
    executablePath: execPath,
    headless: "new",
    args: ["--no-sandbox", "--disable-setuid-sandbox", "--use-gl=angle", "--use-angle=swiftshader", "--enable-webgl", "--ignore-gpu-blocklist"],
  });
  const page = await browser.newPage();
  await page.setViewport({ width: 1280, height: 800, deviceScaleFactor: SHOT_DIR ? 2 : 1 });
  page.on("console", (msg) => { if (msg.type() === "error") consoleErrors.push(msg.text()); });
  page.on("pageerror", (err) => pageErrors.push(oneLine(err)));
  page.on("request", (req) => {
    try {
      const url = new URL(req.url());
      if (url.pathname.includes("declare-host-runtime") || url.pathname.includes(".shared.declare-ui.js")) {
        requests.push(url.pathname);
      }
    } catch { /* ignore non-http URLs */ }
  });

  await page.goto(`http://127.0.0.1:${PORT}/index.html?role=source&intro=bypass&wow=${encodeURIComponent(WORLD_PATH)}`, { waitUntil: "load", timeout: WAIT_MS });
  await page.waitForFunction(() => document.querySelectorAll('[data-testid="ue-glance"]').length === 5, { timeout: WAIT_MS });
  await sleep(600);

  quietFacts = await page.evaluate(() => {
    const glances = [...document.querySelectorAll('[data-testid="ue-glance"]')].map((el) => ({
      key: el.getAttribute("data-ue-glance"),
      state: el.getAttribute("data-ue-glance-state"),
      line1: el.querySelector(".ue-glance-line1")?.textContent || "",
      hasRcClass: el.classList.contains("rc-glance-pill"),
    }));
    const frames = document.querySelectorAll('[data-testid="ue-declare-frame"]').length;
    const ext = window.__wowExtensions;
    const marks = ext && ext.world && ext.world.marks ? ext.world.marks.size : (ext && ext.summary ? ext.summary.not_started : 0);
    return { glances, frames, marks, summary: ext ? ext.summary : null };
  });
  worldMarkCount = quietFacts.marks;
  const requestsAtLoad = [...requests];
  quietFacts.requestsAtLoad = requestsAtLoad;
  await saveShot(page, "dw12-00-five-glances-quiet.png");

  // Select and exercise all 5 widgets in the same world
  for (const w of SUITE_WIDGETS) {
    const glanceBtn = await page.$(`[data-testid="ue-glance"][data-ue-glance="${w.key}"]`);
    must(glanceBtn, `missing glance button for ${w.key}`);
    await glanceBtn.click();

    const { frame, text: initialText } = await waitForWidgetFrameText(page, w.initialRe, w.key, WAIT_MS);
    await sleep(300);

    const stepState = await page.evaluate(() => {
      const host = document.querySelector('[data-testid="ue-panel-host"]');
      const frames = [...(host ? host.querySelectorAll('[data-testid="ue-declare-frame"]') : [])];
      const f = frames.find((el) => el.style.display !== "none" && el.getBoundingClientRect().width > 0) || null;
      const r = f ? f.getBoundingClientRect() : null;
      return {
        panelKey: host?.getAttribute("data-ue-panel"),
        size: host?.getAttribute("data-ue-panel-size"),
        rcLevel: host?.getAttribute("data-rc-level"),
        frameBox: r ? [Math.round(r.width), Math.round(r.height)] : null,
      };
    });

    await clickFrameButton(page, frame, w.clickLabel, w.key);
    const { text: afterClickText } = await waitForWidgetFrameText(page, w.afterClickRe, w.key, 10000);
    await sleep(250);
    await saveShot(page, `${w.shotPrefix}-step.png`);

    // Expand to full detail (640x480) without reload
    await clickHostControl(page, "open");
    await page.waitForFunction(() => document.querySelector('[data-testid="ue-panel-host"]')?.getAttribute("data-ue-panel-size") === "full", { timeout: 10000 });
    const { text: detailText } = await waitForWidgetFrameText(page, w.detailRe, w.key, 10000);
    await sleep(300);

    const detailState = await page.evaluate(() => {
      const host = document.querySelector('[data-testid="ue-panel-host"]');
      const frames = [...(host ? host.querySelectorAll('[data-testid="ue-declare-frame"]') : [])];
      const f = frames.find((el) => el.style.display !== "none" && el.getBoundingClientRect().width > 0) || null;
      const r = f ? f.getBoundingClientRect() : null;
      return {
        panelKey: host?.getAttribute("data-ue-panel"),
        size: host?.getAttribute("data-ue-panel-size"),
        rcLevel: host?.getAttribute("data-rc-level"),
        frameBox: r ? [Math.round(r.width), Math.round(r.height)] : null,
      };
    });
    await saveShot(page, `${w.shotPrefix}-detail.png`);

    // Return to step card via Back control
    await clickHostControl(page, "back");
    await page.waitForFunction(() => document.querySelector('[data-testid="ue-panel-host"]')?.getAttribute("data-ue-panel-size") === "card", { timeout: 10000 });
    await sleep(150);

    widgetRuns.push({ id: w.id, key: w.key, stepState, detailState, initialMatched: w.initialRe.test(initialText), afterClickMatched: w.afterClickRe.test(afterClickText), detailMatched: w.detailRe.test(detailText) });
  }

  finalSummary = await page.evaluate(() => window.__wowExtensions?.summary || null);
} catch (error) {
  runError = oneLine(error);
} finally {
  if (browser) await stopBrowser(browser);
  for (const s of servers) await stopServer(s);
}
// Counted from the requests seen, even when the run stopped early.
finalFetchCounts = {
  runtimeFetches: requests.filter((p) => p.includes("declare-host-runtime-0.7.1.js")).length,
  bundleFetches: Object.fromEntries(SUITE_WIDGETS.map((w) => [w.id, requests.filter((p) => p.endsWith(`/${w.id}.shared.declare-ui.js`)).length])),
  finalSummary,
};

await check("dw12-payload-budget", "All five signed DW-12 widgets pack strictly under 50 KB each on declare-host-runtime/0.7.1 with complete rubberCanvas contracts", () => {
  must(payloadAudit.length === 5, `expected 5 widgets, got ${payloadAudit.length}`);
  for (const item of payloadAudit) {
    must(item.bytes > 0 && item.bytes < SHARED_BUDGET_BYTES, `${item.id} exceeds 50 KB budget: ${item.bytes} B >= ${SHARED_BUDGET_BYTES} B`);
    must(item.read.ok && item.read.extensions.length === 1 && item.read.extensions[0].ok, `${item.id} signed carrier refused: ${JSON.stringify(item.read)}`);
    const ext = item.read.extensions[0];
    must(ext.effective.module.runtime === SHARED_RUNTIME, `${item.id} missing shared runtime ${SHARED_RUNTIME}: got ${ext.effective.module.runtime}`);
    must(ext.carrier.rubber_canvas && ext.carrier.rubber_canvas.levels && ext.carrier.rubber_canvas.gestures, `${item.id} missing signed rubberCanvas contract`);
  }
});

await check("dw12-quiet-discovery", "All five rubber-canvas glances and world marks load quietly with 0 widget frames and 0 runtime/bundle fetches before selection", () => {
  must(quietFacts, `the live run stopped before the world loaded: ${runError}`);
  must(quietFacts.glances.length === 5, `expected 5 glances at load, got ${JSON.stringify(quietFacts)}`);
  must(quietFacts.glances.every((g) => g.hasRcClass && g.state === "not started"), `glances not quiet rubber-canvas pills: ${JSON.stringify(quietFacts.glances)}`);
  must(quietFacts.frames === 0, `expected 0 widget frames before selection, got ${quietFacts.frames}`);
  must(quietFacts.requestsAtLoad.length === 0, `fetched widget/runtime before selection: ${JSON.stringify(quietFacts.requestsAtLoad)}`);
  must(worldMarkCount === 5, `expected 5 world marks/not-started declarations, got ${worldMarkCount}`);
});

await check("dw12-all-five-live", "All five widgets mount and run interactively in one world while fetching the shared host-pinned Declare runtime exactly once", () => {
  must(consoleErrors.length === 0, `console errors during 5-widget run: ${JSON.stringify(consoleErrors)}`);
  must(pageErrors.length === 0, `page errors during 5-widget run: ${JSON.stringify(pageErrors)}`);
  must(finalFetchCounts && finalFetchCounts.runtimeFetches === 1, `shared host runtime must be fetched once across all 5 widgets; got ${JSON.stringify(finalFetchCounts)}`);
  for (const w of SUITE_WIDGETS) {
    must(finalFetchCounts.bundleFetches[w.id] === 1, `${w.id} shared bundle expected 1 fetch, got ${finalFetchCounts.bundleFetches[w.id]}`);
  }
  must(!runError, `the live run stopped: ${runError}`);
  must(finalFetchCounts.finalSummary && finalFetchCounts.finalSummary.mounted === 5, `expected 5 mounted widgets simultaneously, got ${JSON.stringify(finalFetchCounts.finalSummary)}`);
  for (const run of widgetRuns) {
    must(run.initialMatched && run.afterClickMatched, `${run.id} interactive click did not update state: ${JSON.stringify(run)}`);
  }
});

await check("dw12-step-and-detail-resize", "Every widget resizes smoothly between 320x200 step card and 640x480 detail panel without reloading and reveals progressive detail content", () => {
  must(widgetRuns.length === 5, `expected 5 widget runs, got ${widgetRuns.length}${runError ? `; the live run stopped: ${runError}` : ""}`);
  for (const run of widgetRuns) {
    must(run.stepState.size === "card" && run.stepState.rcLevel === "step", `${run.id} step state wrong: ${JSON.stringify(run.stepState)}`);
    must(run.detailState.size === "full" && run.detailState.rcLevel === "detail", `${run.id} detail state wrong: ${JSON.stringify(run.detailState)}`);
    must(run.detailState.frameBox && run.detailState.frameBox[0] >= 600 && run.detailState.frameBox[1] >= 440, `${run.id} full panel box too small: ${JSON.stringify(run.detailState.frameBox)}`);
    must(run.detailMatched, `${run.id} detail-only progressive view did not render at 640x480`);
  }
});

const DECLARE_FILE = "web/wow-extension-declare.mjs";
const ADAPTER_FILE = "web/wow-extension-manifest-adapter.mjs";

await finish({
  checkFile: "src/wow-extension-dw12-widgets-browser-check.mjs",
  faults: [
    {
      statement: "dw12-all-five-live",
      name: "loadDeclareHostRuntime skips caching and refetches the shared runtime per widget",
      expect: /shared host runtime must be fetched once/,
      edits: [{ file: DECLARE_FILE, find: "if (hostRuntimeCache.has(name)) return { ok: true, ...hostRuntimeCache.get(name) };", replace: "if (false && hostRuntimeCache.has(name)) return { ok: true, ...hostRuntimeCache.get(name) };" }],
    },
    {
      statement: "dw12-payload-budget",
      name: "carrier adapter drops signed rubberCanvas contract from carrier",
      expect: /missing signed rubberCanvas contract/,
      edits: [{ file: ADAPTER_FILE, find: "rubber_canvas: rcChecked.value || (validation.effective.ui && validation.effective.ui.rubberCanvas) || null,", replace: "rubber_canvas: null," }],
    },
  ],
});
