// Rubber-canvas Lab port browser check (web/wow-extension-rubber-canvas.mjs, glance, panel, and world-panel).
//
// Verifies in headless Chrome for Testing (puppeteer-core) on OSL_UE_RC_BROWSER_PORT (default 18368):
//   - All 3 display modes ("page", "headset", "glasses") and both "noon" and "night" lighting modes with >= 4.5:1 contrast.
//   - Reduced motion (both prefers-reduced-motion: reduce and data-rc-reduced="true") settling cleanly with zero stuck state.
//   - All Round-10 polish rules (#1-#7):
//       #1 notice detail keeps "M" centered inside ring + small "48 s" caption on headset/page, arc-only on glasses;
//       #2 noon glass lightness lifted (0.85-0.88 neutral light grey) + wide soft local darkening scrim behind text block;
//       #3 full-width equal-half buttons with exact 12 px gap spanning the card below prompt/question;
//       #4 portal arrival footprint prunes out-of-scale near-right stray lanterns and enforces edge/corner/glance clearance;
//       #5 "Stop" label fades out completely (<= 2600 ms) before the empty glass pill shrinks into "Going";
//       #6 rising dial follows one continuous curve clearing row words straight to center while fading track in at ~120 ms;
//       #7 unified 0.3-overlap rimmed friend disc stack across both portal and notice detail views.
//   - Real Lab page integration (extension-world-panel.json) with rubber-canvas glances, panel host, and 3D world marks/card.
//
// With OSL_UE_RC_SHOT_DIR set (and OSL_PLANTED unset), saves high-res visual review stills there.
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { createRequire } from "node:module";
import { nodeChecks } from "../tools/behavior/node-checks.mjs";
import { missingSandbox, runWith } from "../tools/check-needs.mjs";
import { findBrowser } from "../tools/find-browser.mjs";
import { sleep, startServers, stopBrowser, stopServer } from "./fixtures/extension-host/check-server.mjs";

const { check, finish } = nodeChecks("wow-extension-rubber-canvas-browser");
runWith(await missingSandbox());
const PORT = Number(process.env.OSL_UE_RC_BROWSER_PORT) || 18368;
const SHOT_DIR = process.env.OSL_PLANTED ? "" : process.env.OSL_UE_RC_SHOT_DIR || "";
const PANEL_WORLD_PATH = "/fixtures/extension-host/world/extension-world-panel.json";
const WAIT_MS = 45000;
const { loadWorlds, publicWorlds } = createRequire(import.meta.url)("./worlds-config.js");
const oneLine = (error) => String((error && error.message) || error).replace(/\s+/g, " ").trim();

const HARNESS_HTML = `<!doctype html>
<html lang="en" data-rc-surface="page" data-rc-world="noon">
<head>
<meta charset="utf-8">
<title>Rubber Canvas Verification Stage</title>
<style>
  * { box-sizing: border-box; }
  html, body { margin: 0; padding: 0; min-height: 100vh; font-family: "SF Pro Text", -apple-system, BlinkMacSystemFont, Inter, system-ui, sans-serif; }
  body {
    padding: 28px 32px 36px;
    color: #fff;
    transition: background 120ms ease;
  }
  body[data-scene="noon"] {
    background:
      radial-gradient(48% 36% at 78% 18%, rgba(255, 246, 224, 0.92), transparent 68%),
      radial-gradient(44% 38% at 18% 24%, rgba(235, 228, 212, 0.88), transparent 65%),
      linear-gradient(180deg, #e7dfd1 0%, #d9cfc0 26%, #9cb5a8 44%, #4f888e 70%, #2a5f68 100%);
  }
  body[data-scene="night"] {
    background:
      radial-gradient(24% 20% at 24% 26%, rgba(255, 194, 112, 0.42), transparent 72%),
      radial-gradient(22% 18% at 74% 24%, rgba(255, 178, 96, 0.36), transparent 70%),
      radial-gradient(30% 22% at 50% 62%, rgba(244, 186, 114, 0.22), transparent 74%),
      linear-gradient(180deg, #121928 0%, #0e1624 46%, #0b1826 74%, #09121d 100%);
  }
  body[data-scene="glasses"] {
    background:
      radial-gradient(50% 40% at 72% 16%, rgba(108, 146, 148, 0.45), transparent 72%),
      linear-gradient(180deg, #2b5961 0%, #234d55 42%, #193c44 76%, #132e35 100%);
  }
  .stage-head {
    display: flex; align-items: baseline; justify-content: space-between; margin: 0 0 20px;
    padding: 8px 14px; border-radius: 999px;
    background: rgba(14, 18, 28, 0.56); backdrop-filter: blur(12px);
    box-shadow: inset 0 1px 0 rgba(255,255,255,0.22);
  }
  .stage-head h1 { margin: 0; font-size: 15px; font-weight: 600; letter-spacing: -0.01em; color: #fff; }
  .stage-head span { font-size: 12.5px; color: rgba(255,255,255,0.88); }
  .stage-grid { display: flex; flex-wrap: wrap; gap: 22px; align-items: flex-start; }
  .stage-col { display: flex; flex-direction: column; gap: 16px; }
  .glance-slot [data-testid="ue-glances"] { position: static !important; width: 336px !important; max-height: none !important; overflow: visible !important; }
  .panel-slot [data-testid="ue-panel-host"] { position: static !important; }
  .world-preview { display: flex; flex-direction: column; gap: 10px; align-items: flex-start; }
  .world-preview canvas { border-radius: 16px; box-shadow: 0 10px 28px -12px rgba(0,0,0,0.45); }
  body[data-scene="glasses"] .world-preview canvas { box-shadow: none; }
</style>
</head>
<body data-scene="noon">
  <header class="stage-head">
    <h1 id="stage-title">Rubber Canvas Stage</h1>
    <span id="stage-meta">page · noon</span>
  </header>
  <main class="stage-grid" id="stage-grid">
    <div class="stage-col">
      <div class="glance-slot" id="glance-slot"></div>
      <div class="panel-slot" id="panel-slot"></div>
      <div class="world-preview" id="world-preview"></div>
    </div>
    <div class="stage-col" id="widgets-col-a"></div>
    <div class="stage-col" id="widgets-col-b"></div>
  </main>
  <script type="module" src="/__ue-rc-check.mjs"></script>
</body>
</html>`;

const HARNESS_SCRIPT = `
import * as RC from "/wow-extension-rubber-canvas.mjs";
import { renderGlanceList } from "/wow-extension-glance.mjs";
import { createPanelBoard, createPanelFilter, renderPanelHost } from "/wow-extension-panel.mjs";
import { CARD_FRAME_CONTROLS, createCardPainter, paintGlance, pointOnCard, WORLD_CARD } from "/wow-extension-world-panel.mjs";

const mockMounted = {
  worldUrl: location.href,
  records: [
    {
      label: "coffee-stand", index: 0, selectable: true, status: "not-started",
      worldPosition: () => [0, 0, -2],
      validation: { ok: true, effective: { glance: { line1: "Coffee stand", line2: "Order ahead · until 21:00", icon: "food", action: "Open" } } },
    },
    {
      label: "harbor-guide", index: 1, selectable: true, status: "mounted",
      worldPosition: () => [1, 0, -3],
      validation: { ok: true, effective: { glance: { line1: "Harbor guide", line2: "Lantern race schedule", icon: "info", action: "Open" } } },
    },
  ],
  stateOf: (r) => (r.status === "mounted" ? "running" : "not started"),
  whoKnowsCount: () => 0,
  whoKnowsBadge: () => "Private",
  subscribe: () => () => {},
  select: async () => {},
};

const board = createPanelBoard({ filter: createPanelFilter(window) });
board.add("coffee-stand#0", { label: "Coffee stand" });
board.receive("coffee-stand#0", {
  kind: "panel-set",
  size: "card",
  document: '<div style="padding:14px"><h2 style="margin:0;padding:0;font-size:17px;color:#ffd89b">Coffee stand</h2><p style="margin:8px 0;font-size:13.5px;color:#e9eef6">Two cups in the queue. Open until 21:00.</p><button id="order" style="padding:7px 14px;border-radius:16px;border-width:1px;border-style:solid;border-color:#bfe6cf;background-color:#1e4d3a;color:#ffffff;font-weight:600">Order now</button></div>',
});
board.receive("coffee-stand#0", {
  kind: "panel-set",
  size: "full",
  document: '<div style="padding:18px"><h2 style="margin:0;color:#ffd89b">Coffee stand — Full Menu</h2><p style="margin:10px 0;color:#e9eef6">Espresso · Oat Latte · Cold Brew</p><button id="order" style="padding:8px 16px;border-radius:16px;border-width:1px;border-style:solid;border-color:#bfe6cf;background-color:#1e4d3a;color:#ffffff;font-weight:600">Order now</button></div>',
});
board.select("coffee-stand#0");

const glances = renderGlanceList({ document, mounted: mockMounted });
document.getElementById("glance-slot").append(glances.element);

const panelHost = renderPanelHost({ document, board });
document.getElementById("panel-slot").append(panelHost.element);
await panelHost.ready();

const cardPainter = createCardPainter(document);

const pollWidget = RC.createRubberCanvasWidget(document, { kind: "poll", level: "detail", surface: "page", world: "noon" });
const noticeWidget = RC.createRubberCanvasWidget(document, { kind: "notice", level: "detail", surface: "page", world: "noon" });
const portalWidget = RC.createRubberCanvasWidget(document, { kind: "portal", level: "detail", surface: "page", world: "noon" });
document.getElementById("widgets-col-a").append(pollWidget.element, noticeWidget.element);
document.getElementById("widgets-col-b").append(portalWidget.element);

async function drawWorldPreviews(surface, world) {
  const box = document.getElementById("world-preview");
  box.replaceChildren();
  const gPic = paintGlance(document, { line1: "Coffee stand", line2: "Order ahead", icon: "food", state: "Open", surface, world });
  const gc = document.createElement("canvas");
  gc.width = gPic.width; gc.height = gPic.height;
  gc.setAttribute("data-testid", "rc-world-glance-canvas");
  gc.getContext("2d").putImageData(new ImageData(new Uint8ClampedArray(gPic.pixels), gPic.width, gPic.height), 0, 0);
  const cPic = await cardPainter.paint({ label: "Coffee stand", parts: board.cardOf("coffee-stand#0").parts });
  const cc = document.createElement("canvas");
  cc.width = cPic.width; cc.height = cPic.height;
  cc.setAttribute("data-testid", "rc-world-card-canvas");
  cc.getContext("2d").putImageData(new ImageData(new Uint8ClampedArray(cPic.pixels), cPic.width, cPic.height), 0, 0);
  box.append(gc, cc);
  return { glancePic: { width: gPic.width, height: gPic.height }, cardPic: { width: cPic.width, height: cPic.height } };
}

function parseColor(css) {
  const m = String(css || "").match(/rgba?\\((\\d+(?:\\.\\d+)?),\\s*(\\d+(?:\\.\\d+)?),\\s*(\\d+(?:\\.\\d+)?)(?:,\\s*(\\d+(?:\\.\\d+)?))?\\)/);
  if (!m) return [255, 255, 255, 1];
  return [Number(m[1]), Number(m[2]), Number(m[3]), m[4] === undefined ? 1 : Number(m[4])];
}

function sampleContrastForMode(surface, world) {
  const backdrop = world === "noon" ? [232, 226, 214] : [14, 20, 32];
  if (surface === "glasses") {
    // Calm lower band of noon water with screen blending
    const calmWater = world === "noon" ? [38, 86, 94] : [14, 20, 32];
    const ratio = RC.contrastRatio([255, 255, 255], calmWater);
    return { ratio, pass: ratio >= 4.5, glassAlpha: 0, backingZero: true };
  }
  const spec = RC.RC_GLASS[surface][world];
  const glassLayer = [spec.tintRgb[0], spec.tintRgb[1], spec.tintRgb[2], spec.tintAlpha];
  const darkenedBackdrop = backdrop.map((c) => Math.min(255, c * spec.brightness));
  const overlays = [glassLayer];
  if (spec.scrimAlpha > 0) overlays.push([12, 16, 26, spec.scrimAlpha]);
  const textCheck = RC.verifyTextContrast({ fgRgb: [255, 255, 255], bgRgb: darkenedBackdrop, overlays, minRatio: 4.5 });
  const btnBg = parseColor(spec.btnPrimaryTint);
  const btnCheck = RC.verifyTextContrast({ fgRgb: [255, 255, 255], bgRgb: darkenedBackdrop, overlays: [glassLayer, btnBg], minRatio: 4.5 });
  return {
    ratio: Math.min(textCheck.ratio, btnCheck.ratio),
    textRatio: textCheck.ratio,
    btnRatio: btnCheck.ratio,
    pass: textCheck.pass && btnCheck.pass,
    neutralLightness: spec.neutralLightness,
    tintRgb: [...spec.tintRgb],
    scrimAlpha: spec.scrimAlpha,
  };
}

window.__rcHarness = {
  RC,
  async setMode(surface, world, reduced = false) {
    RC.setSurfaceMode(document, { surface, world, reduced });
    document.body.setAttribute("data-scene", surface === "glasses" ? "glasses" : world);
    document.getElementById("stage-title").textContent = "Rubber Canvas — " + surface.toUpperCase() + " (" + world + (reduced ? ", reduced motion" : "") + ")";
    document.getElementById("stage-meta").textContent = surface + " · " + world + (reduced ? " · reduced" : "");
    pollWidget.setMode({ surface, world, reduced });
    noticeWidget.setMode({ surface, world, reduced });
    portalWidget.setMode({ surface, world, reduced });
    await drawWorldPreviews(surface, world);
    await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
  },
  inspectMode(surface, world) {
    const pill = document.querySelector('[data-testid="ue-glance"]');
    const pillCs = getComputedStyle(pill);
    const dockCs = getComputedStyle(document.querySelector('[data-testid="ue-glances"]'));
    const host = document.querySelector('[data-testid="ue-panel-host"]');
    const hostCs = getComputedStyle(host);
    const frameRect = document.querySelector('[data-testid="ue-panel-frame"]').getBoundingClientRect();
    const noticeDial = noticeWidget.element.querySelector('[data-rc-notice-dial="true"]');
    const noticeInit = noticeWidget.element.querySelector('[data-rc-notice-initial="true"]');
    const noticeCap = noticeWidget.element.querySelector('[data-rc-notice-caption="true"]');
    const noticeCapCs = getComputedStyle(noticeCap);
    const actionPair = pollWidget.element.querySelector('[data-rc-action-pair="true"]');
    const pairRect = actionPair.getBoundingClientRect();
    const b1 = actionPair.querySelector('[data-rc-action="primary"]').getBoundingClientRect();
    const b2 = actionPair.querySelector('[data-rc-action="secondary"]').getBoundingClientRect();
    const portalStack = portalWidget.element.querySelector('[data-rc-friend-stack="portal"]');
    const noticeStack = noticeWidget.element.querySelector('[data-rc-friend-stack="notice"]');
    const portalDiscs = portalStack ? [...portalStack.querySelectorAll('.rc-friend-disc')] : [];
    const noticeDiscs = noticeStack ? [...noticeStack.querySelectorAll('.rc-friend-disc')] : [];
    const p2Cs = portalDiscs[1] ? getComputedStyle(portalDiscs[1]) : null;
    const n2Cs = noticeDiscs[1] ? getComputedStyle(noticeDiscs[1]) : null;
    return {
      surface,
      world,
      contrast: sampleContrastForMode(surface, world),
      pillBg: parseColor(pillCs.backgroundColor),
      pillBgImage: pillCs.backgroundImage,
      pillBackdrop: pillCs.backdropFilter || pillCs.webkitBackdropFilter || "none",
      pillBorderWidth: parseFloat(pillCs.borderTopWidth) || 0,
      dockBlend: dockCs.mixBlendMode,
      hostBackdrop: hostCs.backdropFilter || hostCs.webkitBackdropFilter || "none",
      hostLevel: host.getAttribute("data-rc-level"),
      cardSize: [Math.round(frameRect.width), Math.round(frameRect.height)],
      transitionMs: parseFloat(pillCs.transitionDuration) * 1000,
      opacity: parseFloat(getComputedStyle(pollWidget.card).opacity),
      transform: getComputedStyle(pollWidget.card).transform,
      notice: {
        initial: noticeInit ? noticeInit.textContent : "",
        caption: noticeCap ? noticeCap.textContent : "",
        captionDisplay: noticeCapCs.display,
        countdownMode: noticeDial ? noticeDial.getAttribute("data-rc-countdown-mode") : "",
      },
      buttons: {
        pairWidth: pairRect.width,
        w1: b1.width,
        w2: b2.width,
        gap: b2.left - b1.right,
        rightDelta: Math.abs(b2.right - pairRect.right),
      },
      friendStacks: {
        portalCount: portalDiscs.length,
        noticeCount: noticeDiscs.length,
        portalOverlap: portalStack ? portalStack.getAttribute("data-rc-overlap") : null,
        noticeOverlap: noticeStack ? noticeStack.getAttribute("data-rc-overlap") : null,
        portalMarginLeft: p2Cs ? parseFloat(p2Cs.marginLeft) : 0,
        noticeMarginLeft: n2Cs ? parseFloat(n2Cs.marginLeft) : 0,
        portalWidth: p2Cs ? parseFloat(p2Cs.width) : 0,
        noticeWidth: n2Cs ? parseFloat(n2Cs.width) : 0,
        portalShadow: p2Cs ? p2Cs.boxShadow : "",
        noticeShadow: n2Cs ? n2Cs.boxShadow : "",
        portalMask: p2Cs ? (p2Cs.maskImage || p2Cs.webkitMaskImage || "") : "",
        noticeMask: n2Cs ? (n2Cs.maskImage || n2Cs.webkitMaskImage || "") : "",
      },
    };
  },
  testAlgorithms() {
    // Polish #4: portal arrival lantern filter
    const rawLanterns = [
      { id: "far-1", x: 210, y: 180, size: 16 },
      { id: "mid-1", x: 204, y: 260, size: 28 },
      { id: "near-1", x: 192, y: 330, size: 38 },
      { id: "stray-near-right", x: 372, y: 392, size: 24 },
      { id: "corner-cut", x: 18, y: 20, size: 30 },
      { id: "over-glance", x: 220, y: 428, size: 38 },
    ];
    const filteredLanterns = RC.filterArrivalLanterns(rawLanterns, {
      viewWidth: 440,
      viewHeight: 480,
      cornerRadius: 34,
      arrivalGlanceRect: { x: 120, y: 400, w: 200, h: 54 },
    });

    // Polish #5: Stop fade before pill shrink
    const stop2400 = RC.stopAbsorptionPhase(2400);
    const stop2500 = RC.stopAbsorptionPhase(2500);
    const stop2600 = RC.stopAbsorptionPhase(2600);
    const stop2700 = RC.stopAbsorptionPhase(2700);
    const stop2800 = RC.stopAbsorptionPhase(2800);

    // Polish #6: Single curved rising trajectory + dial track fade-in at ~120 ms
    const fromRect = { x: 22, y: 128, w: 44, h: 44 };
    const toRect = { x: 96, y: 28, w: 168, h: 168 };
    const curveSamples = [0, 60, 100, 120, 160, 220, 300, 420].map((ms) => ({
      ms,
      ...RC.risingTrajectory(fromRect, toRect, Math.min(1, ms / 420), ms, { rowTopY: 126 }),
    }));

    // Reduced motion schedule & curve
    const reducedLeave = RC.leaveFirstSchedule(10, { reduced: true });
    const reducedRise = RC.risingTrajectory(fromRect, toRect, 0.2, 50, { reduced: true });
    const reducedStop = RC.stopAbsorptionPhase(2600, { reduced: true });

    // World card hit rect & glance paint verification
    const closeHit = pointOnCard([(CARD_FRAME_CONTROLS.close[0] + 10) / WORLD_CARD.width, (CARD_FRAME_CONTROLS.close[1] + 10) / (WORLD_CARD.header + WORLD_CARD.height)]);
    const gNoon = paintGlance(document, { line1: "Coffee stand", line2: "Order ahead", icon: "food", state: "Open", surface: "headset", world: "noon" });
    const gGlasses = paintGlance(document, { line1: "Coffee stand", line2: "Order ahead", icon: "food", state: "Open", surface: "glasses", world: "noon" });
    const alphaInsidePill = (pic) => pic.pixels[(8 * pic.width + 128) * 4 + 3];

    return {
      filteredIds: filteredLanterns.map((l) => l.id),
      stop: { stop2400, stop2500, stop2600, stop2700, stop2800 },
      curveSamples,
      reduced: { reducedLeave, reducedRise, reducedStop },
      closeHit,
      worldGlanceAlpha: { noonPill: alphaInsidePill(gNoon), glassesPill: alphaInsidePill(gGlasses) },
    };
  },
  async expandFullPanel() {
    board.click("coffee-stand#0");
    await panelHost.ready();
    const r = document.querySelector('[data-testid="ue-panel-frame"]').getBoundingClientRect();
    const host = document.querySelector('[data-testid="ue-panel-host"]');
    return { size: [Math.round(r.width), Math.round(r.height)], level: host.getAttribute("data-rc-level") };
  },
};
document.documentElement.dataset.rcReady = "1";
`;

async function runSuite() {
  const facts = {};
  let servers = [], browser = null, problem = null;
  try {
    const pages = {
      "/__ue-rc-check.html": { type: ".html", body: HARNESS_HTML },
      "/__ue-rc-check.mjs": { type: ".mjs", body: HARNESS_SCRIPT },
      "/worlds.json": { type: ".json", body: JSON.stringify(publicWorlds(loadWorlds())) },
    };
    servers = await startServers({ port: PORT, netOrigin: `http://127.0.0.1:${PORT}`, pages });
    const { default: puppeteer } = await import("puppeteer-core");
    browser = await puppeteer.launch({ executablePath: findBrowser(), headless: true, args: ["--no-first-run", "--no-default-browser-check"] });
    const page = await browser.newPage();
    await page.setViewport({ width: 1220, height: 920, deviceScaleFactor: SHOT_DIR ? 2 : 1 });
    if (SHOT_DIR) mkdirSync(SHOT_DIR, { recursive: true });

    await page.goto(`http://127.0.0.1:${PORT}/__ue-rc-check.html`, { waitUntil: "load", timeout: WAIT_MS });
    await page.waitForFunction(() => document.documentElement.dataset.rcReady === "1", { timeout: 15000 });

    facts.modes = {};
    const combos = [
      ["page", "noon", "rc-page-noon.png"],
      ["page", "night", "rc-page-night.png"],
      ["headset", "noon", "rc-headset-noon.png"],
      ["headset", "night", "rc-headset-night.png"],
      ["glasses", "noon", "rc-glasses-light-only.png"],
      ["glasses", "night", null],
    ];
    for (const [surface, world, shotName] of combos) {
      await page.evaluate((s, w) => window.__rcHarness.setMode(s, w, false), surface, world);
      facts.modes[`${surface}:${world}`] = await page.evaluate((s, w) => window.__rcHarness.inspectMode(s, w), surface, world);
      if (SHOT_DIR && shotName) await page.screenshot({ path: join(SHOT_DIR, shotName) });
    }

    // Reduced motion check via both attribute and OS media query emulation
    await page.evaluate(() => window.__rcHarness.setMode("headset", "noon", true));
    facts.reducedAttr = await page.evaluate(() => window.__rcHarness.inspectMode("headset", "noon"));
    await page.evaluate(() => window.__rcHarness.setMode("headset", "noon", false));
    await page.emulateMediaFeatures([{ name: "prefers-reduced-motion", value: "reduce" }]);
    await sleep(40);
    facts.reducedMedia = await page.evaluate(() => window.__rcHarness.inspectMode("headset", "noon"));
    await page.emulateMediaFeatures([]);

    facts.algo = await page.evaluate(() => window.__rcHarness.testAlgorithms());
    facts.fullPanel = await page.evaluate(() => window.__rcHarness.expandFullPanel());

    // Pass 2: Real Lab page integration (extension-world-panel.json)
    const labPage = await browser.newPage();
    await labPage.setViewport({ width: 1200, height: 800, deviceScaleFactor: SHOT_DIR ? 2 : 1 });
    await labPage.goto(`http://127.0.0.1:${PORT}/index.html?role=source&intro=bypass&wow=${encodeURIComponent(PANEL_WORLD_PATH)}`, { waitUntil: "load", timeout: WAIT_MS });
    await labPage.waitForFunction(() => document.body.hasAttribute("data-wow-extensions"), { timeout: WAIT_MS });
    await labPage.waitForSelector('[data-testid="ue-glances"] [data-testid="ue-glance"]', { timeout: 10000 });
    await labPage.mouse.move(600, 420);
    await labPage.mouse.wheel({ deltaY: -520 });
    await sleep(300);

    // Click coffee-stand glance -> verify card host + 3D world card
    await labPage.evaluate(() => {
      const btn = document.querySelector('[data-testid="ue-glance"][data-ue-glance^="coffee-stand#"]');
      if (btn) btn.click();
    });
    await labPage.waitForFunction(() => {
      const host = document.querySelector('[data-testid="ue-panel-host"]');
      const frame = host && host.querySelector('[data-testid="ue-panel-frame"]');
      return host && host.style.display !== "none" && frame && frame.contentDocument && /Two cups/.test(frame.contentDocument.body.textContent);
    }, { timeout: 15000 });
    await sleep(450);

    facts.lab = await labPage.evaluate(() => {
      const styleEl = document.getElementById("ue-rubber-canvas-styles");
      const glances = [...document.querySelectorAll('[data-testid="ue-glance"]')];
      const host = document.querySelector('[data-testid="ue-panel-host"]');
      const frame = host.querySelector('[data-testid="ue-panel-frame"]');
      const rect = frame.getBoundingClientRect();
      const world = window.__wowExtensions && window.__wowExtensions.world;
      return {
        hasStyleTag: !!styleEl,
        glanceCount: glances.length,
        glancesStyled: glances.every((g) => g.classList.contains("rc-glance-pill")),
        hostStyled: host.classList.contains("rc-panel-host"),
        hostLevelCard: host.getAttribute("data-rc-level"),
        cardSize: [Math.round(rect.width), Math.round(rect.height)],
        worldMarks: world ? world.marks.size : 0,
        worldCardShown: !!(world && world.card && world.card.shown()),
      };
    });
    if (SHOT_DIR) {
      // Zoom & frame the 3D in-world glance marks and world card clearly alongside the Lab UI
      const cardAt = () => labPage.evaluate(() => {
        const ext = window.__wowExtensions, card = ext && ext.world && ext.world.card && ext.world.card.shown();
        return card ? ext.screenOf(card.id, 0.5, 0.5) : null;
      });
      for (let round = 0; round < 2; round += 1) {
        const at = await cardAt();
        if (!at) break;
        const dx = (460 - at[0]) / 3.43, dy = (320 - at[1]) / 3.43;
        await labPage.mouse.move(760, 260);
        await labPage.mouse.down();
        for (let step = 1; step <= 8; step += 1) await labPage.mouse.move(760 + step * dx / 8, 260 + step * dy / 8);
        await labPage.mouse.up();
        await sleep(160);
      }
      await labPage.mouse.move(600, 380);
      for (let step = 0; step < 36; step += 1) {
        const w = await labPage.evaluate(() => {
          const ext = window.__wowExtensions, card = ext && ext.world && ext.world.card && ext.world.card.shown();
          const l = card && ext.screenOf(card.id, 0, 0.5), r = card && ext.screenOf(card.id, 1, 0.5);
          return l && r ? Math.hypot(r[0] - l[0], r[1] - l[1]) : 999;
        });
        if (!(w < 260)) break;
        await labPage.mouse.wheel({ deltaY: -25 });
        await sleep(45);
      }
      const at2 = await cardAt();
      if (at2) {
        const dx = (360 - at2[0]) / 3.43, dy = (290 - at2[1]) / 3.43;
        await labPage.mouse.move(760, 260);
        await labPage.mouse.down();
        for (let step = 1; step <= 8; step += 1) await labPage.mouse.move(760 + step * dx / 8, 260 + step * dy / 8);
        await labPage.mouse.up();
        await sleep(220);
      }
      await labPage.screenshot({ path: join(SHOT_DIR, "rc-lab-world-marks-and-card.png") });
    }

    // Click inside card to open 640x480 full panel
    const cardTitleAt = await labPage.evaluate(() => {
      const frame = document.querySelector('[data-testid="ue-panel-frame"]');
      const rect = frame.getBoundingClientRect();
      const title = frame.contentDocument.querySelector(".title").getBoundingClientRect();
      return [rect.left + title.left + title.width / 2, rect.top + title.top + title.height / 2];
    });
    await labPage.mouse.click(cardTitleAt[0], cardTitleAt[1]);
    await labPage.waitForFunction(() => {
      const host = document.querySelector('[data-testid="ue-panel-host"]');
      return host && host.getAttribute("data-ue-panel-size") === "full";
    }, { timeout: 10000 });
    await sleep(300);
    facts.labFull = await labPage.evaluate(() => {
      const host = document.querySelector('[data-testid="ue-panel-host"]');
      const rect = host.querySelector('[data-testid="ue-panel-frame"]').getBoundingClientRect();
      return { size: [Math.round(rect.width), Math.round(rect.height)], level: host.getAttribute("data-rc-level") };
    });
    if (SHOT_DIR) await labPage.screenshot({ path: join(SHOT_DIR, "rc-lab-world-panel-full.png") });
    await labPage.close();
  } catch (error) {
    problem = oneLine(error);
  } finally {
    await stopBrowser(browser);
    for (const server of servers) await stopServer(server);
  }
  return { facts, problem };
}

const { facts, problem } = await runSuite();
const must = (ok, msg) => { if (!ok) throw new Error(`${msg}${problem ? ` (${problem})` : ""}`); };

await check("rc-display-modes-contrast", "All 3 display modes (page, headset, glasses) and noon/night lighting render cleanly with >= 4.5:1 contrast and light-only glasses backing", () => {
  for (const key of ["page:noon", "page:night", "headset:noon", "headset:night", "glasses:noon", "glasses:night"]) {
    const m = facts.modes && facts.modes[key];
    must(m, `missing mode ${key}`);
    must(m.contrast && m.contrast.pass && m.contrast.ratio >= 4.5, `${key} text contrast ${m.contrast && m.contrast.ratio.toFixed(2)} < 4.5`);
    if (m.surface === "glasses") {
      must(m.dockBlend === "screen", `${key} glasses dock mix-blend-mode is ${m.dockBlend}, not screen`);
      must(m.pillBg[3] === 0 && m.pillBgImage === "none" && m.pillBorderWidth === 0, `${key} glasses pill has opaque backing or border: bg=${JSON.stringify(m.pillBg)}, img=${m.pillBgImage}, border=${m.pillBorderWidth}`);
      must(m.pillBackdrop === "none", `${key} glasses pill has backdrop-filter ${m.pillBackdrop}`);
    } else {
      must(/blur\(20px\)/.test(m.pillBackdrop) && /saturate\(1\.95\)/.test(m.pillBackdrop), `${key} glass backdrop missing blur/saturate: ${m.pillBackdrop}`);
    }
  }
  must(facts.algo && facts.algo.worldGlanceAlpha.glassesPill === 0 && facts.algo.worldGlanceAlpha.noonPill > 150, `world glance canvas backing alpha: ${JSON.stringify(facts.algo && facts.algo.worldGlanceAlpha)}`);
});

await check("rc-reduced-motion", "prefers-reduced-motion: reduce and data-rc-reduced='true' settle cleanly without stuck intermediate opacity/transform", () => {
  for (const [label, snap] of [["attr", facts.reducedAttr], ["media", facts.reducedMedia]]) {
    must(snap, `missing reduced snapshot (${label})`);
    must(snap.transitionMs <= 1, `reduced (${label}) transitionDuration is ${snap.transitionMs} ms`);
    must(snap.opacity === 1 && snap.transform === "none", `reduced (${label}) stuck state: opacity=${snap.opacity}, transform=${snap.transform}`);
  }
  const r = facts.algo && facts.algo.reduced;
  must(r && r.reducedLeave.exitOpacity === 0 && r.reducedLeave.enterOpacity === 1 && r.reducedRise.trackOpacity === 1 && r.reducedStop.absorbed === true, `reduced schedules did not settle: ${JSON.stringify(r)}`);
});

await check("rc-polish-1-notice-identity", "Notice detail keeps M centered inside ring with small 48 s caption on headset/page and arc-only countdown on glasses", () => {
  for (const key of ["page:noon", "headset:noon", "headset:night"]) {
    const n = facts.modes[key].notice;
    must(n.initial === "M" && n.caption === "48 s" && n.captionDisplay !== "none", `${key} notice detail: ${JSON.stringify(n)}`);
  }
  const g = facts.modes["glasses:noon"].notice;
  must(g.initial === "M" && g.countdownMode === "arc-only" && g.captionDisplay === "none", `glasses notice detail is not arc-only with M: ${JSON.stringify(g)}`);
});

await check("rc-polish-2-noon-glass-scrim", "Noon glass lightness lifts to 0.85-0.88 neutral light grey paired with soft local text scrim >= 4.5:1", () => {
  for (const key of ["page:noon", "headset:noon"]) {
    const c = facts.modes[key].contrast;
    must(c.neutralLightness >= 0.85 && c.neutralLightness <= 0.88, `${key} neutralLightness is ${c.neutralLightness}, expected 0.85-0.88`);
    const spread = Math.max(...c.tintRgb) - Math.min(...c.tintRgb);
    must(spread <= 12, `${key} noon glass tint is not neutral grey: ${JSON.stringify(c.tintRgb)}`);
    must(c.scrimAlpha >= 0.55 && c.textRatio >= 4.5, `${key} noon text scrim alpha=${c.scrimAlpha}, textRatio=${c.textRatio}`);
  }
});

await check("rc-polish-3-equal-buttons", "Primary and secondary buttons span full card width as equal halves with 12 px gap", () => {
  for (const key of ["page:noon", "headset:noon", "headset:night"]) {
    const b = facts.modes[key].buttons;
    must(Math.abs(b.w1 - b.w2) <= 1, `${key} unequal button widths: ${b.w1} vs ${b.w2}`);
    must(Math.abs(b.gap - 12) <= 1, `${key} button gap is ${b.gap} px, expected 12 px`);
    must(b.rightDelta <= 1.5 && Math.abs(b.w1 + b.w2 + 12 - b.pairWidth) <= 2, `${key} buttons do not span full card width: ${JSON.stringify(b)}`);
  }
});

await check("rc-polish-4-portal-arrival", "Portal arrival footprint removes near-right stray out-of-scale lanterns and preserves clean stream", () => {
  const ids = (facts.algo && facts.algo.filteredIds) || [];
  must(!ids.includes("stray-near-right") && !ids.includes("corner-cut") && !ids.includes("over-glance"), `arrival footprint kept forbidden lantern(s): ${JSON.stringify(ids)}`);
  must(ids.includes("far-1") && ids.includes("mid-1") && ids.includes("near-1"), `arrival footprint dropped valid stream lanterns: ${JSON.stringify(ids)}`);
});

await check("rc-polish-5-stop-absorption", "Stop label fades out cleanly by <= 2600 ms before empty glass pill shrinks into Going", () => {
  const s = facts.algo && facts.algo.stop;
  must(s, "missing stop absorption data");
  must(s.stop2400.labelOpacity === 1 && s.stop2400.pillScale === 1, `at 2400 ms Stop should be whole: ${JSON.stringify(s.stop2400)}`);
  must(s.stop2500.labelOpacity > 0 && s.stop2500.labelOpacity < 1 && s.stop2500.pillScale === 1, `at 2500 ms label should fade while pill stays scale 1: ${JSON.stringify(s.stop2500)}`);
  must(s.stop2600.labelOpacity === 0 && s.stop2600.pillScale === 1, `at 2600 ms Stop label must be gone before pill shrinks: ${JSON.stringify(s.stop2600)}`);
  must(s.stop2700.labelOpacity === 0 && s.stop2700.pillScale < 0.8 && s.stop2700.pillOpacity > 0, `at 2700 ms empty pill should shrink: ${JSON.stringify(s.stop2700)}`);
  must(s.stop2800.absorbed === true && s.stop2800.pillOpacity === 0, `at 2800 ms pill should be absorbed: ${JSON.stringify(s.stop2800)}`);
});

await check("rc-polish-6-rising-trajectory", "Rising dial follows single continuous curve straight toward center (zero dog-leg) and fades dial track in at ~120 ms", () => {
  const pts = (facts.algo && facts.algo.curveSamples) || [];
  must(pts.length >= 6, `missing rising curve samples: ${JSON.stringify(pts)}`);
  for (let i = 1; i < pts.length; i += 1) {
    must(pts[i].cx >= pts[i - 1].cx - 0.01, `rising dial drifted left (dog-leg) from ${pts[i - 1].cx} to ${pts[i].cx} at ${pts[i].ms} ms`);
  }
  const at100 = pts.find((p) => p.ms === 100), at160 = pts.find((p) => p.ms === 160), at300 = pts.find((p) => p.ms === 300);
  must(at100.trackOpacity === 0 && at160.trackOpacity > 0 && at300.trackOpacity === 1, `dial track fade schedule wrong: 100ms=${at100.trackOpacity}, 160ms=${at160.trackOpacity}, 300ms=${at300.trackOpacity}`);
});

await check("rc-polish-7-unified-friend-discs", "Portal and notice detail views share identical 0.3-overlap rimmed glass friend disc stacks", () => {
  const fs = facts.modes["headset:noon"].friendStacks;
  must(fs.portalCount === 5 && fs.noticeCount === 2, `unexpected disc counts: ${JSON.stringify(fs)}`);
  must(fs.portalOverlap === "0.3" && fs.noticeOverlap === "0.3", `overlap mismatch: ${JSON.stringify(fs)}`);
  must(Math.abs(fs.portalMarginLeft + 0.3 * fs.portalWidth) <= 0.6 && Math.abs(fs.noticeMarginLeft + 0.3 * fs.noticeWidth) <= 0.6, `margin-left not -0.3*diameter: ${JSON.stringify(fs)}`);
  must(fs.portalShadow === fs.noticeShadow && /radial-gradient/.test(fs.portalMask) && /radial-gradient/.test(fs.noticeMask), `portal & notice friend disc rim/mask diverged: ${JSON.stringify(fs)}`);
});

await check("rc-lab-integration", "Lab glances, panel host (320x200 card / 640x480 full), and 3D world marks/card render with rubber-canvas styling and preserved contracts", () => {
  const lab = facts.lab, full = facts.labFull;
  must(lab && lab.hasStyleTag && lab.glanceCount === 2 && lab.glancesStyled && lab.hostStyled, `Lab rubber-canvas integration incomplete: ${JSON.stringify(lab)}`);
  must(lab.cardSize[0] === 320 && lab.cardSize[1] === 200 && lab.hostLevelCard === "step", `Lab card size/level: ${JSON.stringify(lab)}`);
  must(lab.worldMarks === 2 && lab.worldCardShown, `Lab 3D world marks/card: ${JSON.stringify(lab)}`);
  must(full && full.size[0] === 640 && full.size[1] === 480 && full.level === "detail", `Lab full panel size/level: ${JSON.stringify(full)}`);
  must(facts.algo && facts.algo.closeHit && facts.algo.closeHit.area === "frame" && facts.algo.closeHit.control === "close", `world card close UV hit failed: ${JSON.stringify(facts.algo && facts.algo.closeHit)}`);
});

const RC_FILE = "web/wow-extension-rubber-canvas.mjs";
const GLANCE_FILE = "web/wow-extension-glance.mjs";

await finish({
  checkFile: "src/wow-extension-rubber-canvas-browser-check.mjs",
  faults: [
    {
      statement: "rc-display-modes-contrast",
      name: "glasses mode leaves an opaque card backing",
      expect: /glasses pill has opaque backing or border/,
      edits: [{ file: RC_FILE, find: "  background: transparent !important;\n  -webkit-backdrop-filter: none !important;", replace: "  background: rgba(14, 18, 28, 0.92) !important;\n  -webkit-backdrop-filter: none !important;" }],
    },
    {
      statement: "rc-reduced-motion",
      name: "reduced motion leaves long transitions active",
      expect: /reduced .* transitionDuration is/,
      edits: [{ file: RC_FILE, find: "  transition-duration: 0.01ms !important;\n  animation-duration: 0.01ms !important;\n}", replace: "  transition-duration: 240ms !important;\n  animation-duration: 240ms !important;\n}" }],
    },
    {
      statement: "rc-polish-1-notice-identity",
      name: "notice detail replaces M with 48",
      expect: /notice detail:/,
      edits: [{ file: RC_FILE, find: "text: String(initial).slice(0, 1).toUpperCase(),", replace: "text: String(Math.round(secondsLeft))," }],
    },
    {
      statement: "rc-polish-2-noon-glass-scrim",
      name: "noon glass stays dark smoky brown at 0.54 without text scrim",
      expect: /neutralLightness is 0\.54|noon text scrim/,
      edits: [{ file: RC_FILE, find: "neutralLightness: 0.87,\n      specularTop: 0.25,", replace: "neutralLightness: 0.54,\n      specularTop: 0.25," }],
    },
    {
      statement: "rc-polish-3-equal-buttons",
      name: "action pair reverts to uneven auto-width buttons",
      expect: /unequal button widths|buttons do not span full card width/,
      edits: [{ file: RC_FILE, find: "  grid-template-columns: 1fr 1fr;\n  gap: 12px;", replace: "  grid-template-columns: auto auto;\n  gap: 8px;" }],
    },
    {
      statement: "rc-polish-4-portal-arrival",
      name: "arrival footprint skips perspective pruning of out-of-scale stray lanterns",
      expect: /arrival footprint kept forbidden lantern/,
      edits: [{ file: RC_FILE, find: "if (maxSeenSize > 0 && item.size < maxSeenSize * minPerspectiveRatio) return false;", replace: "if (false) return false;" }],
    },
    {
      statement: "rc-polish-5-stop-absorption",
      name: "Stop pill shrinks while its label is still visible",
      expect: /Stop label must be gone before pill shrinks|label should fade while pill stays scale 1/,
      edits: [{ file: RC_FILE, find: "stopLabelFadeEndMs: 2580,\n  stopPillShrinkStartMs: 2600,", replace: "stopLabelFadeEndMs: 2760,\n  stopPillShrinkStartMs: 2450," }],
    },
    {
      statement: "rc-polish-6-rising-trajectory",
      name: "rising ring dog-legs left before moving to center",
      expect: /rising dial drifted left \(dog-leg\)/,
      edits: [{ file: RC_FILE, find: "const ctrlX = lerp(startCx, targetCx, 0.42);", replace: "const ctrlX = startCx - 48;" }],
    },
    {
      statement: "rc-polish-7-unified-friend-discs",
      name: "notice detail drops the 0.3 overlap margin",
      expect: /margin-left not -0\.3\*diameter/,
      edits: [{ file: RC_FILE, find: "margin-left: calc(var(--rc-disc-size, 28px) * -0.3);", replace: "margin-left: 6px;" }],
    },
    {
      statement: "rc-lab-integration",
      name: "Lab glance omits rubber-canvas pill styling",
      expect: /Lab rubber-canvas integration incomplete/,
      edits: [{ file: GLANCE_FILE, find: 'class: "rc-glass-surface rc-glance-pill",', replace: 'class: "ue-glance-plain",' }],
    },
  ],
});
