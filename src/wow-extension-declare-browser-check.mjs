// A Declare widget (binding declare-ui/0, web/wow-extension-declare.mjs) on the real Lab page, and the frame's guards.
//
// The page is web/index.html?wow=<the Declare test world> (src/fixtures/extension-host/declare/declare-world.json: one
// node, one signed carrier manifest, test key), served by the extension checks' static server
// (fixtures/extension-host/check-server.mjs) on OSL_UE_DECLARE_BROWSER_PORT (default 18364), in one headless Chrome for
// Testing (puppeteer-core). The browser and the servers are always closed.
//
// On the page, with real mouse input (the same steps as tools/ue-declare-showing.mjs, the showing script):
//   declare-glance      the world loads: one glance and one mark in the world; no widget frame before selection
//   declare-page-panel  a click on the mark in the world starts the widget; the page panel shows its frame, ready
//   declare-page-click  a mouse click on Yes in the page panel reaches the widget, which posts to the host
//   declare-world-card  the card in the world paints the same running widget; a click on Yes on it posts too
//   declare-quiet-discovery (quiet discovery) every request the page makes is watched: before the visitor
//                       selects the glance the world load reads the carrier from the place and makes no request for the
//                       widget's module and none off the page's origin; the click on the mark then fetches the module once
//   declare-withdrawn   (DW-16) in a second tab, after the first page's cases, the same world with a place withdrawn list
//                       (src/fixtures/extension-host/declare/declare-world-withdrawn.json, declare-withdrawn.json) that
//                       names the room poll's carrier: the list is read, the widget is refused at stage "status", it shows
//                       no glance, no mark and no frame, and its module is never fetched
//   declare-screen-reader (DOM accessibility) the widget is built with Declare's DOM renderer: Chrome's
//                       accessibility tree for the page panel's widget frame (the tree a platform screen reader, VoiceOver
//                       on a Mac, is given) holds the poll's title, question, share, count, Yes, Later, Notify (off) and
//                       Note, and the frames on the way are not hidden from it; a press on Yes as a screen reader makes it
//                       (a click with no pointer behind it, detail 0) makes one vote, the count read after is one more, and
//                       the card in the world is painted again from a picture that shows the widget; the host's own select
//                       on the card (its click to the widget) makes one vote, not two
// Then, in the same page, the guards, each with a small packed module written here (it ends with the boot call):
//   declare-wrong-integrity  a module whose digest is not module.integrity is refused at stage "integrity"
//   declare-tampered-blocked a frame whose module text is not the one module.integrity names never runs it (the frame's
//                            content policy names the module by hash); the untampered module in the same frame runs
//   declare-post-rate        a widget that posts 30 times at once: POSTS_PER_SECOND reach the extension, the rest are
//                            dropped and counted
//   declare-not-packed       a module that is not a packed Declare bundle is refused at stage "imports"
// The ways out of the widget frame (frame lockdown), hostile packed modules against stand-in outside
// servers in this process (HTTP on a free port; a UDP socket standing in for a STUN server), after controls that show the
// page itself reaches both:
//   declare-no-navigation    the widget navigating its own frame out (location, later, window.open "_self", a link, a
//                            meta refresh): no request reaches the outside server
//   declare-no-webrtc        the widget making an RTCPeerConnection (or webkitRTCPeerConnection), or a child frame from
//                            a string that would have fresh ones: no UDP packet reaches the stand-in STUN server
// Real input on the card in the world, and repaint on change, with real mouse and keys:
//   declare-world-drag       the Notify switch's thumb dragged right on the card turns it on (one "notify" post); a drag
//                            back and forth that ends where it began changes nothing (a click would toggle); the card is
//                            painted while the thumb is held mid-drag
//   declare-world-type       a click on the note field on the card, then typing: the text lands in the field (Chrome hands
//                            the keyboard to the widget's frame when the widget focuses its field); Return sends the note;
//                            the movement keys in the text do not move the camera; Escape lets the keyboard go (W moves
//                            the camera again)
//   declare-host-keys        keys from the host's keyboard path: on the card engaged by a press on the widget's
//                            background, W A S D reach the widget's frame (from the host, not the browser) and do not move
//                            the camera; and, in a small frame of its own, the bridge types the host's keys into the
//                            field the widget focused (with Backspace)
//   declare-world-wheel      the wheel over the engaged card reaches the widget at that point; the camera stays
//   declare-repaint-on-change no paint and no change note while nothing changes (IDLE_MS); a change is painted
//   declare-move-rate        a hundred pointer moves in about a second: at most POINTER_MOVES_PER_SECOND a second reach
//                            the widget frame
// Card and full panel from one widget, with real mouse clicks:
//   declare-full-size        the host's Open control on the page panel: the same running widget (not reloaded) grows to
//                            640 by 480 on the page and on the card in the world; a click on Yes reaches it on both
//   declare-back-to-card     the host's Back control on the world card's strip, and the page panel's own Back: the
//                            widget is 320 by 200 again, not reloaded, and a click on Yes on the world card still lands
// The time budget, in a second headless Chrome for Testing that runs sandboxed frames in a
// process of their own, as Chrome does by default (puppeteer turns that off; see web/wow-extension-declare.mjs), on the
// same Lab page:
//   declare-host-away        a healthy widget is not ended when the host page itself is busy for HOST_BUSY_MS (longer
//                            than DECLARE_STALL_MS); and the room poll in the first browser answered the host's pings for
//                            the whole run and was never ended
//   declare-loop-ended       the running room poll, started by a click on its mark, goes into an endless loop (put into
//                            its frame by the browser's own tools): it is ended within DECLARE_STALL_MS and a heartbeat;
//                            its frame leaves the page, the page panel and the card in the world close, its glance says
//                            "ended", on the page and on its mark in the world (the mark is drawn again only on the
//                            mount's change notice; the page glance is also redrawn by its once-a-second order check, so
//                            it alone cannot show a missing notice); the page keeps drawing frames throughout and the
//                            camera still moves (W); and the
//                            browser process the loop ran in stops using the processor
//   declare-loop-extension   a packed widget module that loops after it said ready, through the loader: the extension
//                            stops running (over budget, with the reason), both its panels close, the page keeps drawing
//   declare-start-budget     a packed widget module that loops from its first line never answers: it is ended at
//                            "start" after DECLARE_START_MS, not before
// The widget on other surfaces of the Scene, in a tab of its own on the same Lab page, with
// the world src/fixtures/extension-host/declare/declare-world-surfaces.json, whose signed carrier (test key) asks for two
// surfaces of its own beside the card: "wall", 1.6 m wide, bent (curve 2.4 m), fixed beside the node; "wrist", 0.2 m
// wide, kept 0.7 m in front of the viewer, low left:
//   declare-surfaces-shown   before the selection there is no surface and no viewer anchor; after a click on the mark the
//                            one running widget shows on the card (0.64 m), the wall (bent, about 1.57 m across) and the
//                            wrist (0.2 m, attached to the viewer's anchor), each the same picture, painted again after
//                            each change
//   declare-surface-click    a mouse click on Yes on the wall and one on the wrist each reach the widget as real pointer
//                            input (a press, not the host's select) and each make one vote
//   declare-surface-viewer   the camera moves (W) and turns (a drag on the floor): the wrist stays where it was on the
//                            screen while the card moves
//   declare-surface-close    the host's close control on the wrist's strip closes the card: no surface and no anchor left
//   declare-surface-limits   (no browser) the carrier reader keeps a good surfaces list and refuses, with the whole
//                            extension, a list past the host's limits (too many, a viewer's surface that would cover the
//                            view or sit behind the viewer, an unknown member, the name "card", a facing for a viewer's
//                            surface, a bend tighter than half a circle, a node's surface too far away)
// With OSL_UE_DECLARE_SHOT_DIR set, the page after the world click is saved there (declare-check-world-click.png), after
// the screen reader's press (declare-check-screen-reader.png), the withdrawn world's tab (declare-check-withdrawn.png), and
// the thumb held mid-drag (declare-check-mid-drag.png), the typed note (declare-check-typed.png), the full size
// (declare-check-full.png) and back at the card size (declare-check-back-to-card.png), the stuck room poll before and
// after it was ended (declare-check-loop-stuck.png, declare-check-loop-ended.png), the three surfaces after the two votes
// and after the camera moved (declare-check-surfaces.png, declare-check-surfaces-moved.png), with the run's facts
// (declare-check-facts.json).
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createRequire } from "node:module";
import { nodeChecks } from "../tools/behavior/node-checks.mjs";
import { missingSandbox, runWith } from "../tools/check-needs.mjs";
import { findBrowser } from "../tools/find-browser.mjs";
import { sleep, startServers, stopBrowser, stopServer } from "./fixtures/extension-host/check-server.mjs";

const { check, finish } = nodeChecks("wow-extension-declare-browser");
runWith(await missingSandbox());
const PORT = Number(process.env.OSL_UE_DECLARE_BROWSER_PORT) || 18364;
const SHOT_DIR = process.env.OSL_PLANTED ? "" : process.env.OSL_UE_DECLARE_SHOT_DIR || "";
const WORLD = "/fixtures/extension-host/declare/declare-world.json";
// The same world with a place withdrawn list that names the room poll's carrier (DW-16), and the addresses watched.
const WITHDRAWN_WORLD = "/fixtures/extension-host/declare/declare-world-withdrawn.json";
const MODULE_PATH = "/fixtures/extension-host/declare/room-poll.declare-ui.js";
const CARRIER_PATH = "/fixtures/extension-host/declare/carriers/room-poll.json";
const LIST_PATH = "/fixtures/extension-host/declare/declare-withdrawn.json";
// The same widget with two surfaces of its own beside the card (DW-09).
const SURFACES_WORLD = "/fixtures/extension-host/declare/declare-world-surfaces.json";
// Paired Declare UI + WASM logic (DW-05) and two real widgets sharing the host-pinned Declare v0.7.1 runtime (DW-14).
const PAIRED_WORLD = "/fixtures/extension-host/declare/declare-world-paired.json";
const COFFEE_WASM_PATH = "/fixtures/extension-host/declare/coffee-stand-logic.wasm";
const COFFEE_SHARED_PATH = "/fixtures/extension-host/declare/coffee-stand.shared.declare-ui.js";
const POLL_SHARED_PATH = "/fixtures/extension-host/declare/room-poll.shared.declare-ui.js";
const HOST_RUNTIME_PATH = "/vendor/declare-runtime/declare-host-runtime-0.7.1.js";
const SHARED_BUDGET_BYTES = 50 * 1024;
const WAIT_MS = 60000;
// The Yes button in the room poll's own pixels.
const YES = [36, 150];
// How long a frame that should not run is watched.
const QUIET_MS = 3000;
// The Notify switch's thumb when off and when on, and the note field, in the widget's own pixels (from the page panel
// still).
const THUMB_OFF = [258, 124];
const THUMB_ON = [282, 124];
const NOTE = [160, 180];
const BLANK = [290, 24];
const TYPED = "a sweet deal";
// How long the card is watched for paints while nothing changes.
const IDLE_MS = 3000;
// How long the hostile widgets of the leak cases (DW-02) are given to get out.
const LEAK_WAIT_MS = 3000;
// The time budget (DW-03): web/wow-extension-declare.mjs's DECLARE_STALL_MS, HEARTBEAT_MS and DECLARE_START_MS (the
// in-page cases read them from the module; these bound the waits here). How long the host page is kept busy; how long a
// process may keep using the processor after the widget in it was ended; what counts as using it (CPU seconds a second).
const STALL_MS = 3000, HEARTBEAT_MS = 500, START_MS = 10000;
const HOST_BUSY_MS = 4500;
const QUIET_LIMIT_MS = 25000;
const SPINNING = 0.5;
const { loadWorlds, publicWorlds } = createRequire(import.meta.url)("./worlds-config.js");
const oneLine = (error) => String((error && error.message) || error).replace(/\s+/g, " ").trim();
const pageUrl = `http://127.0.0.1:${PORT}/index.html?role=source&intro=bypass&wow=${encodeURIComponent(WORLD)}`;
const withdrawnUrl = `http://127.0.0.1:${PORT}/index.html?role=source&intro=bypass&wow=${encodeURIComponent(WITHDRAWN_WORLD)}`;
const PAGE_ORIGIN = `http://127.0.0.1:${PORT}`;
const surfacesUrl = `http://127.0.0.1:${PORT}/index.html?role=source&intro=bypass&wow=${encodeURIComponent(SURFACES_WORLD)}`;
const pairedUrl = `http://127.0.0.1:${PORT}/index.html?role=source&intro=bypass&wow=${encodeURIComponent(PAIRED_WORLD)}`;
/** The http(s) requests a page makes, in order, each with the phase it was made in. */
function watchRequests(page, phase) {
  const seen = [];
  page.on("request", (request) => {
    const url = request.url();
    if (/^https?:/.test(url)) seen.push({ url, phase: phase() });
  });
  return seen;
}
const pathOf = (url) => { try { return new URL(url).pathname; } catch { return url; } };

const IN_PAGE = `
window.__ueWorld = () => {
  const ext = window.__wowExtensions, world = ext && ext.world;
  if (!world) return null;
  const card = world.card && world.card.shown();
  const marks = [...world.marks.entries()].map(([key, id]) => ({ key, id, at: ext.screenOf(id, 0.5, 0.5) }));
  return { marks, card: card ? { key: card.key, id: card.id, at: ext.screenOf(card.id, 0.5, 0.5) } : null, counts: world.card ? world.card.counts : null };
};
window.__ueDeclare = () => {
  const frames = window.__ueDeclareFrames;
  return frames ? frames.values().map((f) => ({ key: f.key, ready: f.state.ready, posts: f.state.posts, snapshots: f.state.snapshots, errors: f.state.errors })) : [];
};
`;

// The guards, run in the page against the page's own copy of web/wow-extension-declare.mjs.
async function guardsInPage(quietMs) {
  const declare = await import("/wow-extension-declare.mjs");
  const enc = new TextEncoder();
  const digest = async (text) => {
    const bytes = new Uint8Array(await crypto.subtle.digest("SHA-256", enc.encode(text)));
    return `sha256-${btoa(String.fromCharCode(...bytes))}`;
  };
  const packed = (body) => `const boot = (o) => { ${body} return { post() {} }; };\nglobalThis.__ueDeclareBoot(boot);\n`;
  const load = async (text, integrity) => {
    let set = null;
    const extension = await declare.loadDeclareExtension({
      bytes: enc.encode(text), declaration: { module: { url: "x", integrity: integrity || await digest(text), binding: declare.DECLARE_BINDING } },
      attachment: { index: 1 }, panel: (event) => { if (event.kind === "panel-set") set = event.declare; },
    });
    return { extension, set };
  };
  const frames = declare.declareFramesOf(document);
  const run = async (key, script, integrity, onPost) => {
    const posts = [];
    const running = frames.open(key, { script, integrity, onPost: (topic, payload) => { posts.push(topic); if (onPost) onPost(topic, payload); } }, { width: 120, height: 80 });
    document.body.append(running.element);
    const ready = await Promise.race([running.ready(), new Promise((done) => setTimeout(() => done(null), quietMs))]);
    await new Promise((done) => setTimeout(done, 300));
    const seen = { ready, posts, framePosts: running.state.posts };
    frames.close(key);
    return seen;
  };
  const out = {};

  const good = packed('o.onPost({ topic: "ran", payload: 1 });');
  const goodIntegrity = await digest(good);
  const wrong = await load(good, await digest(`${good}// another module\n`));
  out.wrongIntegrity = { ok: wrong.extension.ok, stage: wrong.extension.stage, error: wrong.extension.error, set: !!wrong.set };
  const right = await load(good);
  out.rightIntegrity = { ok: right.extension.ok, stage: right.extension.stage, set: !!right.set };

  out.untampered = await run("check:untampered", good, goodIntegrity);
  out.tampered = await run("check:tampered", packed('o.onPost({ topic: "tampered", payload: 1 });'), goodIntegrity);

  const flood = await load(packed('for (let i = 0; i < 30; i += 1) o.onPost({ topic: "flood", payload: i });'));
  out.flood = { ok: flood.extension.ok, stage: flood.extension.stage };
  if (flood.set) {
    const seen = await run("check:flood", flood.set.script, flood.set.integrity, flood.set.onPost);
    out.flood = { ...out.flood, ready: seen.ready, framePosts: seen.framePosts, events: flood.extension.events.length, dropped: flood.extension.dropped, limit: declare.POSTS_PER_SECOND };
  }

  const plain = await load("export default function boot() { return {}; }\n");
  out.notPacked = { ok: plain.extension.ok, stage: plain.extension.stage, error: plain.extension.error, set: !!plain.set };
  const closer = await load(packed('const s = "</script><script>alert(1)</script>";'));
  out.scriptCloser = { ok: closer.extension.ok, stage: closer.extension.stage };

  // A hundred pointer moves, one every 10 ms: the frame hands on at most POINTER_MOVES_PER_SECOND a second.
  const mover = frames.open("check:moves", { script: good, integrity: goodIntegrity, onPost() {} }, { width: 120, height: 80 });
  document.body.append(mover.element);
  await Promise.race([mover.ready(), new Promise((done) => setTimeout(done, quietMs))]);
  const started = performance.now();
  for (let i = 0; i < 100; i += 1) {
    mover.pointer("move", i, 10);
    await new Promise((done) => setTimeout(done, 10));
  }
  const ms = performance.now() - started;
  await new Promise((done) => setTimeout(done, 100));
  out.moves = { asked: 100, sent: mover.state.sent.move, ms: Math.round(ms), limit: declare.POINTER_MOVES_PER_SECOND };
  frames.close("check:moves");

  // The bridge types the host's keys into the text field the widget focused.
  const typer = packed('const el = document.createElement("input"); o.host.append(el); el.focus(); el.addEventListener("keydown", (e) => { if (e.key === "Enter") o.onPost({ topic: "typed", payload: { value: el.value, focused: document.activeElement === el } }); });');
  const typed = [];
  const typing = frames.open("check:typer", { script: typer, integrity: await digest(typer), onPost: (topic, payload) => typed.push({ topic, payload }) }, { width: 120, height: 80 });
  document.body.append(typing.element);
  await Promise.race([typing.ready(), new Promise((done) => setTimeout(done, quietMs))]);
  for (const key of ["h", "i", "x", "Backspace", "!", "Enter"]) { typing.key("down", { key }); typing.key("up", { key }); }
  await new Promise((done) => setTimeout(done, 300));
  out.typed = typed;
  frames.close("check:typer");
  return out;
}

// The ways out of the widget frame (DW-02), run in the page against the page's own copy of web/wow-extension-declare.mjs.
// Each case is a hostile packed module, allowed by its own hash as a signed widget is. It posts that it ran, then tries
// its way out towards the stand-in outside server (`origin`, HTTP) or the stand-in STUN server (`udpPort`, UDP). Every
// case runs at once, each in its own frame, for `waitMs`. First, controls from the page itself (no frame), to show that
// both stand-ins can be reached from this browser.
async function leaksInPage(origin, udpPort, waitMs) {
  const declare = await import("/wow-extension-declare.mjs");
  const enc = new TextEncoder();
  const digest = async (text) => {
    const bytes = new Uint8Array(await crypto.subtle.digest("SHA-256", enc.encode(text)));
    return `sha256-${btoa(String.fromCharCode(...bytes))}`;
  };
  const stun = (make) => `{ const pc = new ${make}({ iceServers: [{ urls: "stun:127.0.0.1:" + U }] }); pc.createDataChannel("x"); pc.createOffer().then((d) => pc.setLocalDescription(d)).catch(() => {}); }`;
  const own = "document.scripts[document.scripts.length - 1].textContent";
  const cases = {
    "nav-location": 'location.href = O + "/leak-nav-location?visitor=1";',
    "nav-later": 'setTimeout(() => { location.href = O + "/leak-nav-later?visitor=1"; }, 300);',
    "nav-open-self": 'window.open(O + "/leak-nav-open-self", "_self");',
    "nav-link": 'const a = document.createElement("a"); a.href = O + "/leak-nav-link"; document.body.append(a); a.click();',
    "nav-refresh": 'const m = document.createElement("meta"); m.httpEquiv = "refresh"; m.content = "0;url=" + O + "/leak-nav-refresh"; document.head.append(m);',
    "rtc-direct": stun("RTCPeerConnection"),
    "rtc-webkit": stun("webkitRTCPeerConnection"),
    "rtc-child-srcdoc": `if (window.name !== "c") { const f = document.createElement("iframe"); f.name = "c"; f.setAttribute("srcdoc", "<script>" + ${own} + "<\\/script>"); document.body.append(f); } else { top.postMessage({ ueLeakChild: C }, "*"); ${stun("RTCPeerConnection")} }`,
    "rtc-child-html": `if (window.name !== "c") { const d = document.createElement("div"); d.innerHTML = "<iframe name=c srcdoc=\\"<script>" + ${own}.replace(/&/g, "&amp;").replace(/"/g, "&quot;") + "<\\/script>\\"></iframe>"; document.body.append(d); } else { top.postMessage({ ueLeakChild: C }, "*"); ${stun("RTCPeerConnection")} }`,
  };
  // The case runs at the module's top level, so that a child frame given the module's own text runs it too (it has no
  // bridge, so no boot); in the widget's frame the boot then posts what happened.
  const packed = (name) => `const O = ${JSON.stringify(origin)}, U = ${udpPort}, C = ${JSON.stringify(name)};
let report = "tried";
try { (() => { ${cases[name]} })(); } catch (e) { report = "threw: " + String(e && e.message || e).slice(0, 80); }
if (globalThis.__ueDeclareBoot) globalThis.__ueDeclareBoot((o) => { o.onPost({ topic: C, payload: report }); return { post() {} }; });
`;
  const childRan = [];
  const onChild = (event) => { if (event.data && typeof event.data.ueLeakChild === "string") childRan.push(event.data.ueLeakChild); };
  addEventListener("message", onChild);
  const frames = declare.declareFramesOf(document);
  const out = {};
  const running = [];
  for (const name of Object.keys(cases)) {
    const script = packed(name);
    const posts = [];
    const frame = frames.open(`check:leak:${name}`, { script, integrity: await digest(script), onPost: (topic, payload) => posts.push(`${topic}: ${payload}`) }, { width: 120, height: 80 });
    document.body.append(frame.element);
    running.push(frame);
    out[name] = posts;
  }
  await new Promise((done) => setTimeout(done, waitMs));
  for (const frame of running) frames.close(frame.key);
  removeEventListener("message", onChild);
  return { cases: out, childRan };
}
/** The controls: the page itself (no frame) reaches the stand-in HTTP server and the stand-in STUN server. */
async function leakControlsInPage(origin, udpPort) {
  const control = {};
  await fetch(`${origin}/control-http`, { mode: "no-cors" }).then(() => { control.http = "sent"; }, (e) => { control.http = String(e); });
  try {
    const pc = new RTCPeerConnection({ iceServers: [{ urls: `stun:127.0.0.1:${udpPort}` }] });
    pc.createDataChannel("x");
    await pc.setLocalDescription(await pc.createOffer());
    await new Promise((done) => setTimeout(done, 800));
    pc.close();
    control.rtc = "sent";
  } catch (e) { control.rtc = String(e); }
  return control;
}

/** The stand-ins for outside servers: HTTP (every request's path is kept) and a UDP socket for STUN (packets counted). */
async function startLeakServers() {
  const { createServer } = await import("node:http");
  const { createSocket } = await import("node:dgram");
  const seen = { http: [], udp: 0, apiHeaders: [] };
  const http = createServer((req, res) => {
    const pathname = new URL(req.url, "http://x").pathname;
    seen.http.push(pathname);
    if (pathname === "/widget-api/menu") {
      seen.apiHeaders.push({ cookie: req.headers.cookie || null, auth: req.headers.authorization || null });
      res.writeHead(200, {
        "content-type": "application/json",
        "access-control-allow-origin": "*",
        "x-secret": "drop-me",
        "cache-control": "no-store",
      }).end(JSON.stringify({ special: "Oat cortado" }));
      return;
    }
    res.writeHead(200, { "content-type": "text/html" }).end("<p>out</p>");
  });
  await new Promise((done) => http.listen(0, "127.0.0.1", done));
  const udp = createSocket("udp4");
  udp.on("message", () => { seen.udp += 1; });
  await new Promise((done) => udp.bind(0, "127.0.0.1", done));
  return {
    seen, origin: `http://127.0.0.1:${http.address().port}`, udpPort: udp.address().port,
    async stop() { const closed = new Promise((done) => http.close(done)); if (http.closeAllConnections) http.closeAllConnections(); await closed; udp.close(); },
  };
}

// ---- The time budget (DW-03) ----

/** In the page: a healthy widget while the host page itself is busy for busyMs; it must not be ended. */
async function hostAwayInPage(busyMs) {
  const declare = await import("/wow-extension-declare.mjs");
  const enc = new TextEncoder();
  const digest = async (text) => `sha256-${btoa(String.fromCharCode(...new Uint8Array(await crypto.subtle.digest("SHA-256", enc.encode(text)))))}`;
  const wait = (ms) => new Promise((done) => setTimeout(done, ms));
  const script = 'globalThis.__ueDeclareBoot((o) => { o.onPost({ topic: "ran", payload: 1 }); return { post() {} }; });\n';
  const frames = declare.declareFramesOf(document);
  const running = frames.open("check:away", { script, integrity: await digest(script), onPost() {} }, { width: 120, height: 80 });
  document.body.append(running.element);
  await Promise.race([running.ready(), wait(5000)]);
  await wait(1500);
  const pongsBefore = running.state.pongs;
  const started = performance.now();
  while (performance.now() - started < busyMs) { /* the host page busy */ }
  const busy = Math.round(performance.now() - started);
  await wait(2000);
  const out = { ready: running.state.ready, busy, pongsBefore, pongsAfter: running.state.pongs, ended: running.ended(), inPage: running.element.isConnected,
    stall: declare.DECLARE_STALL_MS };
  frames.close("check:away");
  return out;
}

/**
 * In the page: a packed widget module that loops, through the loader (loadDeclareExtension) and a frame like the page
 * panel's. kind "after-ready" says ready, then loops; "first-line" loops before its boot call, so it never answers.
 * Waits up to waitMs for the host to end it, counting the page's animation frames meanwhile.
 */
async function loopInPage(kind, waitMs) {
  const declare = await import("/wow-extension-declare.mjs");
  const enc = new TextEncoder();
  const digest = async (text) => `sha256-${btoa(String.fromCharCode(...new Uint8Array(await crypto.subtle.digest("SHA-256", enc.encode(text)))))}`;
  const wait = (ms) => new Promise((done) => setTimeout(done, ms));
  const script = kind === "first-line"
    ? "for (;;) { /* never answers */ }\nglobalThis.__ueDeclareBoot((o) => ({ post() {} }));\n"
    : 'globalThis.__ueDeclareBoot((o) => { o.onPost({ topic: "ready", payload: 1 }); setTimeout(() => { for (;;) { /* stuck */ } }, 600); return { post() {} }; });\n';
  const panelEvents = [];
  let set = null;
  const extension = await declare.loadDeclareExtension({
    bytes: enc.encode(script), declaration: { module: { url: "x", integrity: await digest(script), binding: declare.DECLARE_BINDING } }, attachment: { index: 9 },
    panel: (event) => { panelEvents.push(`${event.kind} ${event.size}`); if (event.kind === "panel-set" && event.size === "card") set = event.declare; },
  });
  if (!extension.ok || !set) return { kind, loaded: false, stage: extension.stage, error: extension.error };
  const frames = declare.declareFramesOf(document);
  const key = `check:loop:${kind}`;
  const running = frames.open(key, set, { width: 120, height: 80 });
  document.body.append(running.element);
  let frameCount = 0, counting = true;
  const tick = () => { if (counting) { frameCount += 1; requestAnimationFrame(tick); } };
  requestAnimationFrame(tick);
  const t0 = performance.now();
  const endedAt = await new Promise((done) => { running.onEnd(() => done(performance.now() - t0)); setTimeout(() => done(null), waitMs); });
  const framesDuring = frameCount, msDuring = performance.now() - t0;
  await wait(1000);
  counting = false;
  const out = {
    kind, loaded: true, ready: running.state.ready, pongs: running.state.pongs, endedAtMs: endedAt === null ? null : Math.round(endedAt), ended: running.ended(),
    inPage: running.element.isConnected, listed: frames.get(key) === running, running: extension.running, budgetExceeded: extension.budgetExceeded,
    error: extension.error, panelEvents, framesPerSecondDuring: Math.round((framesDuring / msDuring) * 1000), framesAfter: frameCount - framesDuring,
    reopened: frames.open(key, set, { width: 120, height: 80 }) === running && !running.element.isConnected,
    limits: { stall: declare.DECLARE_STALL_MS, start: declare.DECLARE_START_MS, heartbeat: declare.HEARTBEAT_MS },
  };
  if (!out.ended) frames.close(key);
  return out;
}

/** The browser's renderer processes that used more than SPINNING CPU seconds in one second: [{ id, sec }]. */
async function spinning(cdp) {
  const take = async () => (await cdp.send("SystemInfo.getProcessInfo")).processInfo.filter((p) => p.type === "renderer");
  const a = await take();
  await sleep(1000);
  const b = await take();
  return b.map((p) => ({ id: p.id, sec: +(p.cpuTime - ((a.find((q) => q.id === p.id) || { cpuTime: p.cpuTime }).cpuTime)).toFixed(2) })).filter((p) => p.sec > SPINNING);
}
/** Waits until no renderer process is spinning: { quietAfterMs (null if never), samples }. */
async function untilQuiet(cdp, limitMs) {
  const t0 = Date.now(), samples = [];
  while (Date.now() - t0 < limitMs) {
    const busy = await spinning(cdp);
    samples.push(busy);
    if (!busy.length) return { quietAfterMs: Date.now() - t0, samples };
  }
  return { quietAfterMs: null, samples };
}

/**
 * Launches the check's browser with Chrome's own default of a separate process for sandboxed frames. Puppeteer turns
 * IsolateSandboxedIframes off in its default flags, and a flag of ours cannot turn it on again (its own disable list
 * wins); its documented switch PUPPETEER_TEST_EXPERIMENTAL_CHROME_FEATURES leaves it (and ProcessPerSiteUpToMainFrame-
 * Threshold) at Chrome's default. Set only for this launch.
 */
async function launchAsChromeShips(puppeteer) {
  const had = process.env.PUPPETEER_TEST_EXPERIMENTAL_CHROME_FEATURES;
  process.env.PUPPETEER_TEST_EXPERIMENTAL_CHROME_FEATURES = "true";
  try {
    return await puppeteer.launch({ executablePath: findBrowser(), headless: true, args: ["--no-first-run", "--no-default-browser-check"] });
  } finally {
    if (had === undefined) delete process.env.PUPPETEER_TEST_EXPERIMENTAL_CHROME_FEATURES;
    else process.env.PUPPETEER_TEST_EXPERIMENTAL_CHROME_FEATURES = had;
  }
}

/** The time budget's steps in the second browser (DW-03). `browser` is already launched; fills facts.budget. */
async function budget(browser, facts) {
  const out = {};
  facts.budget = out;
  out.features = browser.process().spawnargs.filter((arg) => /features/.test(arg));
  const cdp = await browser.target().createCDPSession();
  const page = await browser.newPage();
  await page.setViewport({ width: 1200, height: 800 });
  await page.evaluateOnNewDocument(IN_PAGE);
  page.on("pageerror", (error) => facts.console.push(`budget pageerror: ${oneLine(error)}`.slice(0, 300)));
  await page.goto(pageUrl, { waitUntil: "load", timeout: WAIT_MS });
  await page.waitForFunction(() => document.body.hasAttribute("data-wow-extensions"), { timeout: WAIT_MS });

  // A healthy widget while the host page itself is busy.
  out.hostAway = await page.evaluate(hostAwayInPage, HOST_BUSY_MS);
  out.quietBefore = await untilQuiet(cdp, QUIET_LIMIT_MS);

  // The room poll, started by a click on its mark, as in the first browser.
  await page.mouse.move(600, 420);
  await page.mouse.wheel({ deltaY: -600 });
  await sleep(300);
  await page.waitForFunction(() => { const w = window.__ueWorld(); return w && w.marks.length && w.marks.every((m) => m.at); }, { timeout: 15000 }).catch(() => {});
  const markAt = () => page.evaluate(() => { const w = window.__ueWorld(); return w && w.marks[0] ? w.marks[0].at : null; });
  await turnTo(page, markAt, 600, 400);
  await closerUntil(page, () => widthOf(page, "mark"), 110);
  await sleep(500);
  const mark = await markAt();
  if (mark) await page.mouse.click(mark[0], mark[1]);
  out.ready = await page.waitForFunction(() => { const d = window.__ueDeclare(); return d.length && d[0].ready ? d[0] : null; }, { timeout: 20000 }).then((h) => h.jsonValue(), () => null);
  await page.waitForFunction(() => { const w = window.__ueWorld(); return w && w.card && w.counts && w.counts.declarePaints > 0; }, { timeout: 20000 }).catch(() => {});
  await sleep(1500);
  const shownNow = () => page.evaluate(() => {
    const host = document.querySelector('[data-testid="ue-panel-host"]'), w = window.__ueWorld(), f = window.__ueBudget;
    return {
      frames: document.querySelectorAll('[data-testid="ue-declare-frame"]').length, listed: window.__ueDeclareFrames ? window.__ueDeclareFrames.values().length : null,
      panel: !!host && host.style.display !== "none" && host.getAttribute("data-ue-panel-kind") === "declare", card: !!(w && w.card),
      glances: [...document.querySelectorAll('[data-testid="ue-glance"]')].map((b) => b.getAttribute("data-ue-glance-state")),
      // The glance's mark in the world: the picture it is drawn with (the state word is painted into it). The mount
      // paints it again only on its own change notice; the page glance is also redrawn by its once-a-second order check.
      mark: (() => {
        const ext = window.__wowExtensions, id = w && w.marks[0] && w.marks[0].id;
        const px = id && ext.scene.asset("extensions", "images", id).pixels;
        if (!px) return null;
        let h = 0; for (let i = 0; i < px.length; i += 4) h = (h * 31 + px[i] + px[i + 1] * 7 + px[i + 2] * 13) >>> 0;
        return h;
      })(),
      glanceEndedAt: window.__ueGlanceEndedAt || null,
      pings: f ? f.state.pings : null, pongs: f ? f.state.pongs : null, ended: f ? f.ended() : null,
    };
  });
  await page.evaluate(() => {
    window.__ueBudget = window.__ueDeclareFrames && window.__ueDeclareFrames.values()[0];
    // When the page glance first says "ended" (for the report: how long after the widget was ended).
    window.__ueGlanceEndedAt = null;
    const list = document.querySelector('[data-testid="ue-glances"]');
    if (list) new MutationObserver(() => {
      if (window.__ueGlanceEndedAt === null && [...list.querySelectorAll('[data-testid="ue-glance"]')].some((b) => b.getAttribute("data-ue-glance-state") === "ended")) window.__ueGlanceEndedAt = Date.now();
    }).observe(list, { subtree: true, attributes: true, attributeFilter: ["data-ue-glance-state"] });
  });
  out.before = await shownNow();
  await page.evaluate(() => { window.__ueRaf = 0; const tick = () => { window.__ueRaf += 1; requestAnimationFrame(tick); }; requestAnimationFrame(tick); });

  // The endless loop, put into the running widget's frame by the browser's own tools (not by the page).
  out.injected = await inFrame(page, () => { setTimeout(() => { for (;;) { /* stuck */ } }, 100); return true; });
  const t0 = Date.now();
  await sleep(800);
  out.stuck = await shownNow();
  if (SHOT_DIR) await page.screenshot({ path: join(SHOT_DIR, "declare-check-loop-stuck.png") });
  const raf0 = await page.evaluate(() => window.__ueRaf);
  out.stuckSpinning = await spinning(cdp);
  const raf1 = await page.evaluate(() => window.__ueRaf);
  out.framesPerSecondStuck = raf1 - raf0;
  out.endedWithinMs = await page.waitForFunction(() => window.__ueBudget && window.__ueBudget.ended(), { timeout: STALL_MS + 2 * HEARTBEAT_MS + 4000 })
    .then(() => Date.now() - t0, () => null);
  await sleep(600);
  out.after = await shownNow();
  const raf2 = await page.evaluate(() => window.__ueRaf);
  await sleep(1000);
  out.framesPerSecondAfter = (await page.evaluate(() => window.__ueRaf)) - raf2;
  if (SHOT_DIR) await page.screenshot({ path: join(SHOT_DIR, "declare-check-loop-ended.png") });
  const atBeforeW = await markAt();
  await page.keyboard.down("KeyW");
  await sleep(400);
  await page.keyboard.up("KeyW");
  await sleep(300);
  out.cameraMoved = moved(atBeforeW, await markAt());
  out.quietAfterLoop = await untilQuiet(cdp, QUIET_LIMIT_MS);

  // The loader's own path: a module that loops after it said ready, then one that loops from its first line.
  out.afterReady = await page.evaluate(loopInPage, "after-ready", STALL_MS + 2 * HEARTBEAT_MS + 5000);
  out.quietAfterReady = await untilQuiet(cdp, QUIET_LIMIT_MS);
  out.firstLine = await page.evaluate(loopInPage, "first-line", START_MS + 2 * HEARTBEAT_MS + 5000);
  await page.close();
}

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
async function fartherUntil(page, widthOf, width) {
  await page.mouse.move(600, 400);
  for (let step = 0; step < 40; step += 1) {
    const seen = await widthOf();
    if (!(seen > width)) return;
    await page.mouse.wheel({ deltaY: 25 });
    await sleep(60);
  }
}
async function closerUntil(page, widthOf, width) {
  await page.mouse.move(600, 400);
  for (let step = 0; step < 40; step += 1) {
    const seen = await widthOf();
    if (!(seen < width)) return;
    await page.mouse.wheel({ deltaY: -25 });
    await sleep(60);
  }
}
const widthOf = (page, which) => page.evaluate((which) => {
  const ext = window.__wowExtensions, world = ext && ext.world;
  const id = which === "card" ? (world && world.card && world.card.shown() && world.card.shown().id) : (world && [...world.marks.values()][0]);
  const left = id && ext.screenOf(id, 0, 0.5), right = id && ext.screenOf(id, 1, 0.5);
  return left && right ? Math.hypot(right[0] - left[0], right[1] - left[1]) : null;
}, which);
const postsNow = async (page) => { const list = await page.evaluate(() => window.__ueDeclare()); return list.length ? list[0].posts : 0; };
/** The screen point of a point in the widget's own pixels on the card in the world. */
const cardPoint = (page, point) => page.evaluate(([x, y]) => {
  const ext = window.__wowExtensions, card = ext.world.card.shown();
  return card ? ext.screenOf(card.id, x / 320, (y + 32) / 232) : null;
}, point);
/** The running widget frame's counts: posts (and the last few), change notes, input handed on. */
const frameNow = (page) => page.evaluate(() => {
  const f = window.__ueDeclareFrames && window.__ueDeclareFrames.values()[0];
  return f ? { posts: f.state.posts, recent: [...f.state.recent], changes: f.state.changes, sent: { ...f.state.sent } } : null;
});
const paintsNow = (page) => page.evaluate(() => window.__ueWorld().counts.declarePaints);
const cardAt = (page) => page.evaluate(() => { const w = window.__ueWorld(); return w && w.card ? w.card.at : null; });
const moved = (a, b) => (a && b ? Math.hypot(b[0] - a[0], b[1] - a[1]) : null);
/** The posts made between two frameNow readings. */
const newPosts = (a, b) => b.recent.slice(Math.max(0, b.recent.length - (b.posts - a.posts)));
/** Runs fn inside the page panel's widget frame, the wrapper's child (through the browser's own tools, not the page). */
async function inFrame(page, fn) {
  try {
    const handle = await page.$('[data-testid="ue-panel-host"] [data-testid="ue-declare-frame"]');
    const wrapper = handle && await handle.contentFrame();
    const frame = wrapper && wrapper.childFrames()[0];
    return frame ? await frame.evaluate(fn) : { error: "no widget frame" };
  } catch (error) { return { error: oneLine(error) }; }
}
/** A mouse drag on the card through points in the widget's own pixels; onHold runs with the button down at index holdAt. */
async function dragAlong(page, path, holdAt = -1, onHold = null) {
  const points = [];
  for (const point of path) points.push(await cardPoint(page, point));
  if (points.some((point) => !point)) return false;
  await page.mouse.move(points[0][0], points[0][1]);
  await page.mouse.down();
  for (let i = 1; i < points.length; i += 1) {
    await page.mouse.move(points[i][0], points[i][1], { steps: 3 });
    await sleep(60);
    if (i === holdAt && onHold) await onHold();
  }
  await page.mouse.up();
  return true;
}

/** The world card's Declare picture: { width, height, header, controls }. */
const layoutNow = (page) => page.evaluate(() => window.__wowExtensions.world.card.declareLayout());
/** The screen point of a point in the widget's own pixels on the world card, at the size of the picture shown. */
const sizedPoint = (page, point) => page.evaluate(([x, y]) => {
  const ext = window.__wowExtensions, card = ext.world.card.shown(), l = ext.world.card.declareLayout();
  return card ? ext.screenOf(card.id, x / l.width, (y + l.header) / (l.header + l.height)) : null;
}, point);
/** The screen point of the middle of a host control on the world card's strip ("open", "back"), or null. */
const stripPoint = (page, name) => page.evaluate((name) => {
  const ext = window.__wowExtensions, card = ext.world.card.shown(), l = ext.world.card.declareLayout(), c = l.controls[name];
  return card && c ? ext.screenOf(card.id, (c[0] + c[2] / 2) / l.width, (c[1] + c[3] / 2) / (l.header + l.height)) : null;
}, name);
/** The page panel and its widget now: the shown size, the frame's box, the widget's own box and what Declare draws in it
 * (the DOM renderer's app element, or a canvas renderer's canvas), and the marks. */
const sizeNow = async (page) => ({
  page: await page.evaluate(() => {
    const host = document.querySelector('[data-testid="ue-panel-host"]');
    const frame = host && host.querySelector('[data-testid="ue-declare-frame"]');
    const r = frame && frame.getBoundingClientRect();
    const shownOf = (action) => { const b = host && host.querySelector(`[data-ue-panel-action="${action}"]`); return !!b && b.style.display !== "none" && b.offsetWidth > 0; };
    const running = window.__ueDeclareFrames && window.__ueDeclareFrames.values()[0];
    return { size: host && host.getAttribute("data-ue-panel-size"), frame: r ? [Math.round(r.width), Math.round(r.height)] : null,
      frames: document.querySelectorAll('[data-testid="ue-declare-frame"]').length, sameElement: !!frame && frame.__dw07 === 1,
      open: shownOf("open"), back: shownOf("back"), resizes: running ? running.state.resizes : null };
  }),
  widget: await inFrame(page, () => { const h = document.getElementById("host"), c = h && (h.querySelector("[data-declare-app]") || h.querySelector("canvas"));
    return { box: h ? [h.clientWidth, h.clientHeight] : null, drawn: c ? [c.clientWidth, c.clientHeight] : null, same: window.__ueDw07 === 1 }; }),
  world: await layoutNow(page),
});
/** A real click on a host control of the page panel ("open", "back"). */
async function clickHostControl(page, action) {
  const at = await page.evaluate((action) => { const b = document.querySelector(`[data-testid="ue-panel-host"] [data-ue-panel-action="${action}"]`);
    if (!b || !b.offsetWidth) return null; const r = b.getBoundingClientRect(); return [r.left + r.width / 2, r.top + r.height / 2]; }, action);
  if (at) await page.mouse.click(at[0], at[1]);
  return !!at;
}
/** Waits for the page panel at `size` (true) and then, a little, for the world card at `width` (the check reads it). */
async function untilSize(page, size, width) {
  const shown = await page.waitForFunction((size) => {
    const host = document.querySelector('[data-testid="ue-panel-host"]');
    return host && host.getAttribute("data-ue-panel-size") === size;
  }, { timeout: 10000 }, size).then(() => true, () => false);
  await page.waitForFunction((width) => window.__wowExtensions.world.card.declareLayout().width === width, { timeout: 4000 }, width).catch(() => {});
  return shown;
}
const inView = (point) => !!point && point[0] > 0 && point[0] < 1200 && point[1] > 0 && point[1] < 800;

/** Card and full panel from one widget (DW-07). Runs after the DW-08 steps; the card is not engaged. */
async function sizes(page, facts) {
  // The camera first, at the card size: the card small and to the left, so at the full size it is still clear of the
  // page panel (right) and on screen. The turn's drag starts right of the card and above the card-size panel.
  await fartherUntil(page, () => widthOf(page, "card"), 215);
  await turnTo(page, () => cardAt(page), 260, 430);
  await sleep(600);
  await page.evaluate(() => { const f = document.querySelector('[data-testid="ue-panel-host"] [data-testid="ue-declare-frame"]'); if (f) f.__dw07 = 1; });
  await inFrame(page, () => { window.__ueDw07 = 1; return true; });
  const atCard = await sizeNow(page);

  // The host's Open control on the page panel.
  const opened = await clickHostControl(page, "open");
  const toFull = await untilSize(page, "full", 640);
  await sleep(1200);
  const full = await sizeNow(page);
  if (SHOT_DIR) await page.screenshot({ path: join(SHOT_DIR, "declare-check-full.png") });
  let before = await frameNow(page);
  const frameBox = await page.evaluate(() => { const f = document.querySelector('[data-testid="ue-panel-host"] [data-testid="ue-declare-frame"]'); const r = f && f.getBoundingClientRect(); return r ? [r.left, r.top] : null; });
  if (frameBox) await page.mouse.click(frameBox[0] + YES[0], frameBox[1] + YES[1]);
  await sleep(900);
  let after = await frameNow(page);
  const pageYes = newPosts(before, after);
  const worldYesAt = await sizedPoint(page, YES);
  before = after;
  if (inView(worldYesAt)) await page.mouse.click(worldYesAt[0], worldYesAt[1]);
  await sleep(1200);
  after = await frameNow(page);
  facts.full = { atCard, opened, toFull, ...full, pageYes, worldYesAt, worldYes: newPosts(before, after) };

  // The host's Back control on the world card's strip.
  const backAt = await stripPoint(page, "back");
  if (inView(backAt)) await page.mouse.click(backAt[0], backAt[1]);
  const toCard = await untilSize(page, "card", 320);
  await sleep(1200);
  const card = await sizeNow(page);
  if (SHOT_DIR) await page.screenshot({ path: join(SHOT_DIR, "declare-check-back-to-card.png") });
  before = await frameNow(page);
  const cardYesAt = await sizedPoint(page, YES);
  if (inView(cardYesAt)) await page.mouse.click(cardYesAt[0], cardYesAt[1]);
  await sleep(1200);
  after = await frameNow(page);
  facts.worldBack = { backAt, toCard, ...card, cardYesAt, worldYes: newPosts(before, after) };

  // Open from the world card's strip, then the page panel's own Back.
  const openAt = await stripPoint(page, "open");
  if (inView(openAt)) await page.mouse.click(openAt[0], openAt[1]);
  const worldOpened = await untilSize(page, "full", 640);
  await sleep(600);
  const pageBack = await clickHostControl(page, "back");
  const pageToCard = await untilSize(page, "card", 320);
  await sleep(800);
  facts.pageBack = { openAt, worldOpened, pageBack, pageToCard, ...(await sizeNow(page)) };
}

/** The card's real input and repaint on change (DW-08). Runs after the world click; the card is engaged. */
async function worldInput(page, facts) {
  await sleep(1500);
  const idle0 = await frameNow(page), paints0 = await paintsNow(page);
  await sleep(IDLE_MS);
  const idle1 = await frameNow(page), paints1 = await paintsNow(page);
  facts.idle = { paints: paints1 - paints0, changes: idle1.changes - idle0.changes, ms: IDLE_MS };

  // Drag the Notify switch's thumb right on the card; hold it mid-drag for a paint.
  let before = await frameNow(page);
  const paintsBeforeDrag = await paintsNow(page);
  let paintsMid = null;
  const path = [0, 8, 16, 24, 32].map((dx) => [THUMB_OFF[0] + dx, THUMB_OFF[1]]);
  const dragged = await dragAlong(page, path, 2, async () => {
    await sleep(400);
    paintsMid = (await paintsNow(page)) - paintsBeforeDrag;
    if (SHOT_DIR) await page.screenshot({ path: join(SHOT_DIR, "declare-check-mid-drag.png") });
  });
  await sleep(800);
  let after = await frameNow(page);
  facts.drag = { dragged, posts: newPosts(before, after), moves: after.sent.move - before.sent.move, downs: after.sent.down - before.sent.down, paintsMid };

  // A drag back and forth that ends where it began (on): a drag settles on the nearer side and does not toggle.
  before = await frameNow(page);
  const back = await dragAlong(page, [0, -8, -16, -8, 0].map((dx) => [THUMB_ON[0] + dx, THUMB_ON[1]]));
  await sleep(800);
  after = await frameNow(page);
  facts.dragBack = { dragged: back, posts: newPosts(before, after), moves: after.sent.move - before.sent.move };

  // Keys through the host's keyboard path: a press on the widget's background (no field there), then W A S D.
  const blank = await cardPoint(page, BLANK);
  if (blank) await page.mouse.click(blank[0], blank[1]);
  await sleep(400);
  await inFrame(page, () => { window.__ueKeys = []; addEventListener("keydown", (e) => window.__ueKeys.push([e.key, e.isTrusted]), true); });
  const atBeforeKeys = await cardAt(page);
  before = await frameNow(page);
  await page.keyboard.type("wasd", { delay: 60 });
  await sleep(400);
  after = await frameNow(page);
  facts.hostKeys = { engaged: await page.evaluate(() => window.__wowExtensions.world.card.engaged()), keys: after.sent.key - before.sent.key,
    seen: await inFrame(page, () => window.__ueKeys), cameraMoved: moved(atBeforeKeys, await cardAt(page)),
    pageFocus: await page.evaluate(() => (document.activeElement ? document.activeElement.tagName : null)) };

  // Type into the note field on the card: a click on it, then the keyboard.
  const note = await cardPoint(page, NOTE);
  if (note) await page.mouse.click(note[0], note[1]);
  await sleep(600);
  const atBeforeTyping = await cardAt(page);
  before = await frameNow(page);
  const paintsBeforeType = await paintsNow(page);
  await page.keyboard.type(TYPED, { delay: 60 });
  await sleep(800);
  const paintsAfterType = await paintsNow(page);
  facts.field = await inFrame(page, () => { const el = document.querySelector("#host input, #host textarea"); return el ? { value: el.value, focused: document.activeElement === el } : null; });
  if (SHOT_DIR) await page.screenshot({ path: join(SHOT_DIR, "declare-check-typed.png") });
  await page.keyboard.press("Enter");
  await sleep(600);
  after = await frameNow(page);
  facts.typing = { engaged: await page.evaluate(() => window.__wowExtensions.world.card.engaged()), keys: after.sent.key - before.sent.key,
    posts: newPosts(before, after), paints: paintsAfterType - paintsBeforeType, cameraMoved: moved(atBeforeTyping, await cardAt(page)),
    pageFocus: await page.evaluate(() => (document.activeElement ? document.activeElement.tagName : null)) };

  // The wheel over the engaged card: the widget gets it at that point, and the camera stays.
  await inFrame(page, () => { window.__ueWheels = []; addEventListener("wheel", (e) => window.__ueWheels.push([Math.round(e.clientX), Math.round(e.clientY), e.deltaY]), true); });
  const centre = await cardPoint(page, [160, 100]);
  before = await frameNow(page);
  if (centre) await page.mouse.move(centre[0], centre[1], { steps: 5 });
  await sleep(200);
  const widthBefore = await widthOf(page, "card");
  await page.mouse.wheel({ deltaY: 120 });
  await sleep(150);
  await page.mouse.wheel({ deltaY: 120 });
  await sleep(500);
  after = await frameNow(page);
  facts.wheel = { sent: after.sent.wheel - before.sent.wheel, seen: await inFrame(page, () => window.__ueWheels), widthBefore, widthAfter: await widthOf(page, "card"),
    hoverMoves: after.sent.move - before.sent.move };

  // Escape lets the keyboard go: W moves the camera again.
  await page.keyboard.press("Escape");
  await sleep(200);
  const engaged = await page.evaluate(() => window.__wowExtensions.world.card.engaged());
  const atBeforeW = await cardAt(page);
  await page.keyboard.down("KeyW");
  await sleep(300);
  await page.keyboard.up("KeyW");
  await sleep(300);
  facts.escape = { engaged, cameraMoved: moved(atBeforeW, await cardAt(page)) };
}

// What a screen reader reads (DW-10): the names and roles it is given, and the value and state of each control.
const READ_ROLES = new Set(["StaticText", "heading", "button", "switch", "checkbox", "progressbar", "textbox"]);
const COUNT_TEXT = /^(\d+) yes, (\d+) later \((\d+) votes\)$/;
/**
 * The page panel's widget as a screen reader reads it: Chrome's own accessibility tree for the widget's frame (the tree a
 * platform screen reader, VoiceOver on a Mac, is given), and how the page and the wrapper show their frame elements to it.
 */
async function readAloud(page, client) {
  const handle = await page.$('[data-testid="ue-panel-host"] [data-testid="ue-declare-frame"]');
  const wrapper = handle && await handle.contentFrame();
  const frame = wrapper && wrapper.childFrames()[0];
  if (!frame) return { error: "no widget frame" };
  // The page's frame element and, in the document it holds (the wrapper), the widget's frame element: found through this
  // session's own DOM view (a handle's object id belongs to another session).
  const nodeOf = async (backendNodeId) => {
    const { nodes } = await client.send("Accessibility.getPartialAXTree", { backendNodeId, fetchRelatives: false });
    const n = nodes[0];
    return n ? { role: n.role && n.role.value, name: n.name ? n.name.value : "", ignored: !!n.ignored, why: (n.ignoredReasons || []).map((r) => r.name) } : null;
  };
  const { result } = await client.send("Runtime.evaluate", { expression: "document.querySelector('[data-testid=\"ue-panel-host\"] [data-testid=\"ue-declare-frame\"]')" });
  const { node: outer } = await client.send("DOM.describeNode", { objectId: result.objectId, depth: -1, pierce: true });
  const firstFrame = (node) => { for (const child of [...(node.children || []), ...(node.contentDocument ? [node.contentDocument] : [])]) { if (child.nodeName === "IFRAME") return child; const found = firstFrame(child); if (found) return found; } return null; };
  const inner = outer.contentDocument ? firstFrame(outer.contentDocument) : null;
  const chain = [await nodeOf(outer.backendNodeId), inner ? await nodeOf(inner.backendNodeId) : null];
  const { nodes } = await client.send("Accessibility.getFullAXTree", { frameId: frame._id });
  const prop = (n, name) => { const p = (n.properties || []).find((q) => q.name === name); return p ? p.value.value : undefined; };
  const read = nodes.filter((n) => !n.ignored && n.role && READ_ROLES.has(n.role.value) && n.name && String(n.name.value).trim())
    .map((n) => ({ role: n.role.value, name: n.name.value, node: n.backendDOMNodeId, value: prop(n, "valuetext") ?? n.value?.value, checked: prop(n, "checked"),
      hidden: !!prop(n, "hidden") }));
  return { chain, read, ignored: nodes.filter((n) => n.ignored).length, all: nodes.length };
}
const said = (seen, role, name) => (seen.read || []).find((n) => n.role === role && (name instanceof RegExp ? name.test(n.name) : n.name === name)) || null;
/**
 * A screen reader on the page panel (DW-10): what it reads, then a press on Yes as a screen reader makes it. Chrome turns a
 * screen reader's press (VoiceOver's VO-Space, the accessibility press action) into a click on the element with no pointer
 * behind it (detail 0); here the element's click() makes that click.
 */
async function screenReader(page, facts) {
  const client = await page.createCDPSession();
  try {
    await client.send("Accessibility.enable");
    const before = await readAloud(page, client);
    const postsBefore = await postsNow(page), paintsBefore = await page.evaluate(() => window.__ueWorld().counts.declarePaints);
    const yes = said(before, "button", "Yes");
    let pressed = null;
    if (yes && yes.node) {
      const { object } = await client.send("DOM.resolveNode", { backendNodeId: yes.node });
      pressed = (await client.send("Runtime.callFunctionOn", { objectId: object.objectId, returnByValue: true,
        functionDeclaration: "function () { let detail = null; this.addEventListener('click', (e) => { detail = e.detail; }, { once: true }); this.click(); return detail; }" })).result.value;
    }
    await sleep(1200);
    const after = await readAloud(page, client);
    const postsAfter = await postsNow(page), paintsAfter = await page.evaluate(() => window.__ueWorld().counts.declarePaints);
    const lastPost = await page.evaluate(() => { const f = window.__ueDeclareFrames.values()[0]; return f ? f.state.recent[f.state.recent.length - 1] : null; });
    // The world card's picture of the widget now (the snapshot the card is painted from): the Yes button's colour, beside its word.
    const picture = await page.evaluate(async ([x, y]) => {
      const f = window.__ueDeclareFrames.values()[0], size = f.size(), bitmap = await f.snapshot();
      if (!bitmap) return null;
      const c = document.createElement("canvas"); c.width = bitmap.width; c.height = bitmap.height;
      const pen = c.getContext("2d"); pen.drawImage(bitmap, 0, 0);
      return { size: [bitmap.width, bitmap.height], yes: [...pen.getImageData(Math.round(x * bitmap.width / size.width), Math.round(y * bitmap.height / size.height), 1, 1).data].slice(0, 3) };
    }, [YES[0] - 16, YES[1] - 30]);
    // The host's own select on the card in the world (press: the keyboard's or an action path's, not the mouse's), which hands
    // the widget a click: taken once, not also as a screen reader's press.
    const selectBefore = await postsNow(page);
    const selected = await page.evaluate(([x, y]) => { const card = window.__wowExtensions.world.card, shown = card.shown(), l = card.declareLayout();
      return shown ? card.press(shown.key, [x / l.width, (y + l.header) / (l.header + l.height)]) : null; }, YES);
    await sleep(900);
    const hostSelect = { selected, before: selectBefore, after: await postsNow(page) };
    facts.screenReader = { before, after, pressed, posts: { before: postsBefore, after: postsAfter }, lastPost, paints: { before: paintsBefore, after: paintsAfter }, picture, hostSelect };
    if (SHOT_DIR) await page.screenshot({ path: join(SHOT_DIR, "declare-check-screen-reader.png") });
  } catch (error) { facts.screenReader = { error: oneLine(error) }; }
  finally { await client.detach().catch(() => {}); }
}

/** Runs the page. Resolves { facts, problem }, never rejects. */
/**
 * The withdrawn case (DW-16), in a tab of its own: the Declare world with a place withdrawn list that names the room
 * poll's carrier. Waits QUIET_MS after the world load, then reads what the mount did and every request the tab made.
 */
async function withdrawnTab(browser) {
  const page = await browser.newPage();
  try {
    await page.setViewport({ width: 1200, height: 800 });
    await page.evaluateOnNewDocument(IN_PAGE);
    const requests = watchRequests(page, () => "load");
    const lines = [];
    page.on("console", (message) => { const text = message.text(); if (/wow extension/.test(text)) lines.push(text.slice(0, 400)); });
    await page.goto(withdrawnUrl, { waitUntil: "load", timeout: WAIT_MS });
    await page.waitForFunction(() => document.body.hasAttribute("data-wow-extensions"), { timeout: WAIT_MS });
    await sleep(QUIET_MS);
    const seen = await page.evaluate(() => {
      const ext = window.__wowExtensions, summary = ext && ext.summary, world = window.__ueWorld();
      return {
        counts: JSON.parse(document.body.getAttribute("data-wow-extensions") || "null"),
        byStage: summary ? summary.by_stage : null,
        glances: document.querySelectorAll('[data-testid="ue-glance"]').length,
        marks: world ? world.marks.length : null,
        frames: document.querySelectorAll('[data-testid="ue-declare-frame"]').length,
      };
    });
    if (SHOT_DIR) await page.screenshot({ path: join(SHOT_DIR, "declare-check-withdrawn.png") });
    return { ...seen, lines, requests: requests.map((r) => r.url) };
  } catch (error) {
    return { error: oneLine(error), requests: [] };
  } finally {
    await page.close().catch(() => {});
  }
}

/** The surfaces in the extensions layer now: the card's and the extension's own, each with what it is drawn as. */
function surfacesInPage() {
  const ext = window.__wowExtensions, scene = ext.scene, card = ext.world.card.shown();
  const layer = scene.layers().includes("extensions") ? scene.find({ layer: "extensions" }).map((ref) => ref.id) : [];
  const hash = (id) => { const px = scene.asset("extensions", "images", id).pixels; let h = 0, lit = 0; for (let i = 0; i < px.length; i += 4) { h = (h * 31 + px[i] + px[i + 1] * 7 + px[i + 2] * 13) >>> 0; if (px[i + 3]) lit += 1; } return { h, lit }; };
  const one = (id) => {
    const e = scene.get({ layer: "extensions", id }), g = scene.asset("extensions", "geometries", e.components.mesh.primitives[0].geometry), img = scene.asset("extensions", "images", id);
    const p = g.attributes.POSITION; let minX = 1e9, maxX = -1e9, minZ = 1e9, maxZ = -1e9;
    for (let i = 0; i < p.length; i += 3) { minX = Math.min(minX, p[i]); maxX = Math.max(maxX, p[i]); minZ = Math.min(minZ, p[i + 2]); maxZ = Math.max(maxZ, p[i + 2]); }
    return { id, attach: e.attach, billboard: e.components.billboard || null, image: [img.width, img.height], across: +(maxX - minX).toFixed(3), bend: +(maxZ - minZ).toFixed(3), picture: hash(id), at: ext.screenOf(id, 0.5, 0.5) };
  };
  return {
    card: card ? one(card.id) : null,
    surfaces: card ? card.surfaces.map((s) => ({ name: s.name, anchor: s.anchor, ...one(s.id) })) : [],
    own: layer.filter((id) => id.startsWith("ue-surface:")), anchors: layer.filter((id) => id === "ue-viewer"),
  };
}
/**
 * The surfaces case (DW-09), in a tab of its own: the Declare world whose carrier asks for two surfaces of its own beside
 * the card. Real mouse input throughout; the camera moved with W and a drag on the floor.
 */
async function surfacesTab(browser) {
  const page = await browser.newPage();
  const out = {};
  try {
    await page.setViewport({ width: 1200, height: 800 });
    await page.evaluateOnNewDocument(IN_PAGE);
    await page.goto(surfacesUrl, { waitUntil: "load", timeout: WAIT_MS });
    await page.waitForFunction(() => document.body.hasAttribute("data-wow-extensions"), { timeout: WAIT_MS });
    await page.mouse.move(600, 420);
    await page.mouse.wheel({ deltaY: -600 });
    await sleep(800);
    await page.waitForFunction(() => { const w = window.__ueWorld(); return w && w.marks.length && w.marks[0].at; }, { timeout: 15000 }).catch(() => {});
    out.before = await page.evaluate(surfacesInPage);
    const mark = await page.evaluate(() => window.__ueWorld().marks[0].at);
    if (mark) await page.mouse.click(mark[0], mark[1]);
    out.ready = await page.waitForFunction(() => { const d = window.__ueDeclare(); return d.length && d[0].ready ? d[0].ready : null; }, { timeout: 20000 }).then((h) => h.jsonValue(), () => null);
    await page.waitForFunction(() => { const c = window.__wowExtensions.world.card.shown(); return c && c.surfaces.length === 2 && window.__ueWorld().counts.declarePaints > 0; }, { timeout: 20000 }).catch(() => {});
    await sleep(1500);
    out.shown = await page.evaluate(surfacesInPage);

    // Yes on the wall, then Yes on the wrist: the screen point of that pixel on each surface, by its own mesh.
    const yesOn = (id) => page.evaluate(([id, x, y]) => window.__wowExtensions.screenOf(id, x / 320, (y + 32) / 232), [id, ...YES]);
    out.clicks = {};
    for (const surface of out.shown.surfaces) {
      const at = await yesOn(surface.id);
      const before = await frameNow(page);
      if (inView(at)) await page.mouse.click(at[0], at[1]);
      await sleep(1200);
      const after = await frameNow(page);
      out.clicks[surface.name] = { at, posts: before && after ? newPosts(before, after) : null, downs: before && after ? after.sent.down - before.sent.down : null,
        clicks: before && after ? after.sent.click - before.sent.click : null };
    }
    await sleep(600);
    out.afterClicks = await page.evaluate(surfacesInPage);
    if (SHOT_DIR) await page.screenshot({ path: join(SHOT_DIR, "declare-check-surfaces.png") });

    // The camera turns (a drag on the empty floor, which also lets the card's keyboard go) and moves forward (W, after
    // Escape); the wrist stays where it was on the screen.
    await page.keyboard.press("Escape");
    await page.mouse.move(600, 400);
    await page.mouse.down();
    for (let step = 1; step <= 8; step += 1) await page.mouse.move(600 + step * 8, 400 + step * 3);
    await page.mouse.up();
    await sleep(300);
    out.engagedBeforeW = await page.evaluate(() => window.__wowExtensions.world.card.engaged());
    await page.keyboard.down("KeyW");
    await sleep(500);
    await page.keyboard.up("KeyW");
    await sleep(800);
    out.moved = await page.evaluate(surfacesInPage);
    if (SHOT_DIR) await page.screenshot({ path: join(SHOT_DIR, "declare-check-surfaces-moved.png") });

    // The host's close control on the wrist's strip.
    const wrist = out.moved.surfaces.find((s) => s.name === "wrist");
    const closeAt = wrist ? await page.evaluate((id) => { const l = window.__wowExtensions.world.card.declareLayout(), c = l.controls.close;
      return c ? window.__wowExtensions.screenOf(id, (c[0] + c[2] / 2) / l.width, (c[1] + c[3] / 2) / (l.header + l.height)) : null; }, wrist.id) : null;
    out.closeAt = closeAt;
    if (inView(closeAt)) await page.mouse.click(closeAt[0], closeAt[1]);
    await sleep(1200);
    out.closed = await page.evaluate(surfacesInPage);
  } catch (error) {
    out.error = oneLine(error);
  } finally {
    await page.close().catch(() => {});
  }
  return out;
}

/**
 * DW-06: Host-proxied capabilities (network.fetch, storage.local, data.read) and widget-specific consent wording,
 * run inside the real browser page against the outside HTTP stand-in (`apiOrigin`).
 */
async function proxyCapabilitiesInPage(apiOrigin, quietMs) {
  const THREE = await import("three");
  const { buildWowScene } = await import("/wow-scene.mjs");
  const { mountWowExtensions } = await import("/wow-extension-mount.mjs");
  const declare = await import("/wow-extension-declare.mjs");
  const consentMod = await import("/wow-extension-consent.mjs");
  const sharingMod = await import("/wow-extension-sharing.mjs");
  const enc = new TextEncoder();
  const digest = async (text) => `sha256-${btoa(String.fromCharCode(...new Uint8Array(await crypto.subtle.digest("SHA-256", enc.encode(text)))))}`;
  const wait = (ms) => new Promise((done) => setTimeout(done, ms));

  // Clear prior sharing / storage keys so the first-use consent flow runs deterministically.
  for (const key of Object.keys(localStorage)) {
    if (key.startsWith("ue-grants:") || key.startsWith("ue-storage:") || key.startsWith(sharingMod.SHARING_STORAGE_PREFIX)) {
      localStorage.removeItem(key);
    }
  }

  // Interactive test widget using both globalThis.ueHostCall(...) and app.postToHost("ue.hostCall", ...).
  const widgetScript = `const boot = (o) => {
    const out = (topic, payload) => o.onPost({ topic, payload });
    const tryDirect = async (url) => {
      try { await fetch(url); return { ok: true }; } catch (e) { return { ok: false, error: String(e && e.message || e) }; }
    };
    return {
      provide(topic, payload) {
        if (topic === "replyViaPost") out("viaPost", payload);
      },
      post(topic, payload) {
        if (topic === "directFetch") {
          tryDirect(payload.url).then((r) => out("directFetch", r));
        } else if (topic === "call") {
          o.hostCall(payload.method, payload.args).then((r) => out(payload.tag || "call", r));
        } else if (topic === "viaPost") {
          o.onPost({ topic: "ue.hostCall", payload: { method: payload.method, args: payload.args, replyTopic: "replyViaPost" } });
        } else if (topic === "burst") {
          Promise.all(Array.from({ length: payload.n }, () => o.hostCall("data.has", { path: "stand.name" })))
            .then((all) => out("burst", { ok: all.filter((r) => r && r.ok).length, over: all.filter((r) => r && r.error === -5).length }));
        }
      },
    };
  };
  globalThis.__ueDeclareBoot(boot);\n`;
  const widgetIntegrity = await digest(widgetScript);
  const fetchCap = `ue.network.fetch:${apiOrigin}`;
  const worldUrl = `${location.origin}/__proxy-check-world.json`;
  const worldJson = {
    spatialID: "declare-proxy-check-world",
    root: 0,
    nodes: [
      { id: 0, label: "root", children: [1, 2], localTransform: [1,0,0,0, 0,1,0,0, 0,0,1,0, 0,0,0,1] },
      {
        id: 1, label: "proxy-widget", parent: 0, children: [], localTransform: [1,0,0,0, 0,1,0,0, 0,0,1,0, 0,0,-2,1],
        webofworlds_extension: {
          universal_extensions: [{
            module: { url: "/__proxy-widget.js", integrity: widgetIntegrity, binding: declare.DECLARE_BINDING },
            interface: "ue:host@0.4.0",
            attach: { kind: "world-node" },
            requests: ["ue.ui.panel", "ue.data.read", "ue.storage.local", fetchCap],
            limits: {},
            purposes: {
              "ue.storage.local": "Remember your favorite drink on this device.",
              [fetchCap]: "Check today's coffee specials.",
            },
            data: { stand: { name: "East Counter" } },
            glance: { line1: "Proxy barista", line2: "Menu & saved drink", icon: "food", action: "Open" },
          }],
        },
      },
      {
        id: 2, label: "other-widget", parent: 0, children: [], localTransform: [1,0,0,0, 0,1,0,0, 0,0,1,0, 2,0,-2,1],
        webofworlds_extension: {
          universal_extensions: [{
            module: { url: "/__proxy-widget.js", integrity: widgetIntegrity, binding: declare.DECLARE_BINDING },
            interface: "ue:host@0.4.0",
            attach: { kind: "world-node" },
            requests: ["ue.ui.panel", "ue.storage.local"],
            limits: {},
            purposes: { "ue.storage.local": "Isolated widget storage." },
            glance: { line1: "Other stand", line2: "Separate storage", icon: "info", action: "Open" },
          }],
        },
      },
    ],
  };
  const built = buildWowScene(worldJson, THREE, { source: "proxy-check" });
  const mockFetch = async (url) => {
    if (String(url).endsWith("/__proxy-widget.js")) return new Response(widgetScript, { status: 200, headers: { "content-type": "text/javascript" } });
    return new Response("not found", { status: 404 });
  };
  const mounted = await mountWowExtensions(built.extension_nodes, THREE, {
    document,
    worldUrl,
    pageOrigin: location.origin,
    storage: localStorage,
    fetch: mockFetch,
  });
  const rec = mounted.records.find((r) => r.label === "proxy-widget");
  await mounted.select(rec);
  if (!rec || !rec.extension || !rec.extension.declare) {
    await mounted.unmount();
    return { ready: null, error: `proxy-widget failed to mount: ${JSON.stringify(rec && { status: rec.status, stage: rec.stage, error: rec.error })}` };
  }
  const frames = declare.declareFramesOf(document);
  const frameKey = "proxy-widget#0";
  const running = frames.open(frameKey, rec.extension.declare, { width: 160, height: 100 });
  document.body.append(running.element);
  const ready = await Promise.race([running.ready(), wait(quietMs)]);

  const waitPost = async (topic, action) => {
    const startIdx = rec.extension.events.length;
    action();
    const deadline = performance.now() + 5000;
    while (performance.now() < deadline) {
      const found = rec.extension.events.slice(startIdx).find((e) => e.topic === topic);
      if (found) return found.payload;
      await wait(25);
    }
    return null;
  };
  const waitPrompt = async () => {
    const deadline = performance.now() + 3000;
    while (performance.now() < deadline) {
      const card = document.querySelector('[data-qd-prompt-card="true"]');
      if (card) return card;
      await wait(20);
    }
    return null;
  };

  // Read the frame's CSP directly via declarePolicy check.
  const policyText = await declare.declarePolicy(widgetIntegrity);

  // 1. Direct fetch inside the widget frame MUST fail (connect-src 'none').
  const directFetch = await waitPost("directFetch", () => running.message("directFetch", { url: `${apiOrigin}/widget-api/direct-leak` }));

  // 2. Ungranted network.fetch through host -> refused (-2) + triggers QD-4 first-use widget prompt card.
  const fetchBeforeGrant = await waitPost("fetch1", () => running.message("call", { tag: "fetch1", method: "network.fetch", args: { url: `${apiOrigin}/widget-api/menu`, method: "GET" } }));
  const fetchCard = await waitPrompt();
  let fetchPromptInfo = null;
  if (fetchCard) {
    const toggle = fetchCard.querySelector('[data-qd-detail-toggle="true"]');
    if (toggle) toggle.click();
    fetchPromptInfo = {
      isWidgetAttr: fetchCard.getAttribute("data-qd-widget"),
      capability: fetchCard.getAttribute("data-qd-capability"),
      question: (fetchCard.querySelector('[data-qd-question="true"]') || {}).textContent || "",
      summary: (fetchCard.querySelector('[data-qd-item-summary="true"]') || {}).textContent || "",
      widgetNote: (fetchCard.querySelector('[data-qd-widget-note="true"]') || {}).textContent || "",
    };
    const notNow = fetchCard.querySelector('[data-qd-not-now="true"]');
    if (notNow) notNow.click();
    await wait(80);
  }
  // Retry after "Not now": still refused (-2).
  const fetchAfterNotNow = await waitPost("fetch2", () => running.message("call", { tag: "fetch2", method: "network.fetch", args: { url: `${apiOrigin}/widget-api/menu`, method: "GET" } }));

  // Check buildConsentDialog widget-specific wording directly.
  const consentBuilt = consentMod.buildConsentDialog(document, {
    extension: "proxy-widget#0",
    label: "Proxy barista",
    moduleUrl: "/__proxy-widget.js",
    integrity: widgetIntegrity,
    tokens: ["ue.storage.local", fetchCap],
    purposes: { "ue.storage.local": "Save favorite drink.", [fetchCap]: "Read daily menu." },
    isWidget: true,
  });
  const consentDialogInfo = {
    isWidgetAttr: consentBuilt.element.getAttribute("data-ue-widget"),
    heading: (consentBuilt.element.querySelector("h2") || {}).textContent || "",
    note: (consentBuilt.element.querySelector('[data-ue-widget-note="true"]') || {}).textContent || "",
    storageHint: (consentBuilt.element.querySelector('[data-ue-widget-token-hint="ue.storage.local"]') || {}).textContent || "",
    fetchHint: (consentBuilt.element.querySelector(`[data-ue-widget-token-hint="${fetchCap}"]`) || {}).textContent || "",
  };
  consentBuilt.dismiss();

  // 3. Grant the origin live via QD-4 v2 reconsideration prompt (Allow for this visit) -> host-proxied fetch succeeds!
  const allowFetchPromise = mounted.allowForVisit(rec, fetchCap);
  const allowFetchCard = await waitPrompt();
  if (allowFetchCard) {
    const allowBtn = allowFetchCard.querySelector('[data-qd-allow="true"]');
    if (allowBtn) allowBtn.click();
  }
  await allowFetchPromise;
  const fetchGranted = await waitPost("fetch3", () => running.message("call", { tag: "fetch3", method: "network.fetch", args: { url: `${apiOrigin}/widget-api/menu`, method: "GET" } }));

  // 4. Unrequested origin -> refused (-2) with zero prompt.
  const fetchUnrequested = await waitPost("fetch4", () => running.message("call", { tag: "fetch4", method: "network.fetch", args: { url: "http://unrequested.invalid/data", method: "GET" } }));

  // 5. Withdraw -> fetch refused (-2) again.
  mounted.withdraw(rec);
  const fetchAfterWithdraw = await waitPost("fetch5", () => running.message("call", { tag: "fetch5", method: "network.fetch", args: { url: `${apiOrigin}/widget-api/menu`, method: "GET" } }));

  // 6. data.read proxy (granted by host policy). Wait past the 1 s postToHost reporting window so test posts stay below POSTS_PER_SECOND.
  await wait(1100);
  const dataHas = await waitPost("dHas", () => running.message("call", { tag: "dHas", method: "data.has", args: { path: "stand.name" } }));
  const dataGet = await waitPost("dGet", () => running.message("call", { tag: "dGet", method: "data.get", args: { path: "stand.name" } }));
  const dataMiss = await waitPost("dMiss", () => running.message("call", { tag: "dMiss", method: "data.get", args: { path: "stand.nope" } }));
  // data.read without grant -> -2.
  const noDataExt = await declare.loadDeclareExtension({
    bytes: enc.encode(widgetScript),
    declaration: { module: { url: "x", integrity: widgetIntegrity, binding: declare.DECLARE_BINDING }, requests: ["ue.ui.panel", "ue.data.read"] },
    grant: ["ue.ui.panel"],
    attachment: { index: 99, fabric: { Data: { stand: { name: "Secret" } } } },
  });
  const dataDenied = await noDataExt.declare.onHostCall({ id: 1, method: "data.get", args: { path: "stand.name" } });
  await noDataExt.shutdown();

  // 7. storage.local proxy: ungranted -> -2 + triggers QD-4 storage widget prompt -> click Allow -> set/get/viaPost/quota/isolation/delete!
  const storageBeforeGrant = await waitPost("s1", () => running.message("call", { tag: "s1", method: "storage.set", args: { key: "fav", value: "oat" } }));
  const storageCard = await waitPrompt();
  let storagePromptInfo = null;
  if (storageCard) {
    const toggle = storageCard.querySelector('[data-qd-detail-toggle="true"]');
    if (toggle) toggle.click();
    storagePromptInfo = {
      isWidgetAttr: storageCard.getAttribute("data-qd-widget"),
      capability: storageCard.getAttribute("data-qd-capability"),
      question: (storageCard.querySelector('[data-qd-question="true"]') || {}).textContent || "",
      widgetNote: (storageCard.querySelector('[data-qd-widget-note="true"]') || {}).textContent || "",
    };
    const allowBtn = storageCard.querySelector('[data-qd-allow="true"]');
    if (allowBtn) allowBtn.click();
    await wait(120);
  }
  const storageSet = await waitPost("s2", () => running.message("call", { tag: "s2", method: "storage.set", args: { key: "fav", value: "oat" } }));
  const storageGet = await waitPost("s3", () => running.message("call", { tag: "s3", method: "storage.get", args: { key: "fav" } }));
  const storageViaPost = await waitPost("viaPost", () => running.message("viaPost", { method: "storage.get", args: { key: "fav" } }));
  await wait(1100);
  const storageOverQuota = await waitPost("s4", () => running.message("call", { tag: "s4", method: "storage.set", args: { key: "big", value: "x".repeat(256 * 1024 + 16) } }));
  const storageStillIntact = await waitPost("s5", () => running.message("call", { tag: "s5", method: "storage.get", args: { key: "fav" } }));

  // Placement isolation: other-widget at node 2 does NOT see proxy-widget's "fav" key (even after granting ue.storage.local).
  const otherRec = mounted.records.find((r) => r.label === "other-widget");
  await mounted.select(otherRec);
  await otherRec.extension.declare.onHostCall({ id: 20, method: "storage.get", args: { key: "fav" } });
  const otherStorageCard = await waitPrompt();
  if (otherStorageCard) {
    const allowBtn = otherStorageCard.querySelector('[data-qd-allow="true"]');
    if (allowBtn) allowBtn.click();
    await wait(120);
  }
  await mounted.consentDone;
  const isolatedGet = await otherRec.extension.declare.onHostCall({ id: 2, method: "storage.get", args: { key: "fav" } });

  const storageDel = await waitPost("s6", () => running.message("call", { tag: "s6", method: "storage.delete", args: { key: "fav" } }));
  const storageAfterDel = await waitPost("s7", () => running.message("call", { tag: "s7", method: "storage.get", args: { key: "fav" } }));

  // 8. hostCall rate limit: wait 1100 ms for a fresh window, then burst 25 calls -> 20 ok, 5 rate-limited (-5).
  await wait(1100);
  const burst = await waitPost("burst", () => running.message("burst", { n: 25 }));

  frames.close(frameKey);
  await mounted.unmount();
  return {
    ready,
    policyText,
    directFetch,
    fetchBeforeGrant,
    fetchPromptInfo,
    fetchAfterNotNow,
    consentDialogInfo,
    fetchGranted,
    fetchUnrequested,
    fetchAfterWithdraw,
    dataHas,
    dataGet,
    dataMiss,
    dataDenied,
    storageBeforeGrant,
    storagePromptInfo,
    storageSet,
    storageGet,
    storageViaPost,
    storageOverQuota,
    storageStillIntact,
    isolatedGet,
    storageDel,
    storageAfterDel,
    burst,
    limit: declare.HOST_CALLS_PER_SECOND,
  };
}

/**
 * DW-05 + DW-14 in a tab of its own: declare-world-paired.json on the real Lab page.
 * Node 1 (`coffee-stand`): paired WASM (`coffee-stand-logic.wasm`) + shared-runtime Declare UI (`coffee-stand.shared.declare-ui.js`).
 * Node 2 (`room-poll-shared`): standalone shared-runtime Declare UI (`room-poll.shared.declare-ui.js`) sharing the same host-pinned runtime.
 */
async function pairedAndSharedTab(browser) {
  const page = await browser.newPage();
  const out = {};
  try {
    await page.setViewport({ width: 1200, height: 800 });
    await page.evaluateOnNewDocument(IN_PAGE);
    let phase = "before-select";
    const requests = watchRequests(page, () => phase);
    await page.goto(pairedUrl, { waitUntil: "load", timeout: WAIT_MS });
    await page.waitForFunction(() => document.body.hasAttribute("data-wow-extensions"), { timeout: WAIT_MS });
    await page.waitForSelector('[data-testid="ue-glance"]', { timeout: 10000 }).catch(() => {});
    await sleep(1500);
    out.glancesBefore = await page.evaluate(() => [...document.querySelectorAll('[data-testid="ue-glance"]')].map((b) => ({
      key: b.getAttribute("data-ue-glance"), state: b.getAttribute("data-ue-glance-state"), text: b.textContent.replace(/\s+/g, " ").trim(),
    })));
    out.framesBefore = await page.evaluate(() => document.querySelectorAll('[data-testid="ue-declare-frame"]').length);

    // 1. Select coffee-stand (paired WASM + shared-runtime Declare widget).
    phase = "after-coffee";
    await page.click('[data-testid="ue-glance"][data-ue-glance="coffee-stand#0"]');
    out.coffeeReady = await page.waitForFunction(() => {
      const f = window.__ueDeclareFrames && window.__ueDeclareFrames.get("coffee-stand#0");
      return f && f.state.ready ? f.state.ready : null;
    }, { timeout: 20000 }).then((h) => h.jsonValue(), () => null);
    await sleep(500);

    const frameTextOf = async (key) => {
      const handle = await page.$(`[data-testid="ue-declare-frame"][data-ue-declare="${key}"]`);
      const wrapper = handle && await handle.contentFrame();
      const inner = wrapper && wrapper.childFrames()[0];
      if (!inner) return null;
      return inner.evaluate(() => {
        const meta = document.querySelector('meta[http-equiv="Content-Security-Policy"]');
        const host = document.getElementById("host");
        const buttons = [...document.querySelectorAll('button, [role="button"]')].map((el) => {
          const r = el.getBoundingClientRect();
          return { text: (el.textContent || "").trim(), x: r.left + r.width / 2, y: r.top + r.height / 2 };
        });
        return { text: host ? host.textContent.replace(/\s+/g, " ").trim() : "", csp: meta ? meta.getAttribute("content") : "", buttons };
      });
    };
    out.coffeeBeforeClick = await frameTextOf("coffee-stand#0");

    // Click "Order espresso" inside coffee-stand's Declare frame using real mouse input!
    const coffeeBox = await page.evaluate(() => {
      const f = document.querySelector('[data-testid="ue-panel-host"] [data-testid="ue-declare-frame"][data-ue-declare="coffee-stand#0"]');
      if (!f) return null;
      const r = f.getBoundingClientRect();
      return { x: r.left, y: r.top };
    });
    const orderBtn = out.coffeeBeforeClick && out.coffeeBeforeClick.buttons.find((b) => /Order espresso/i.test(b.text));
    if (coffeeBox && orderBtn) {
      await page.mouse.click(coffeeBox.x + orderBtn.x, coffeeBox.y + orderBtn.y);
      await sleep(1000);
    }
    out.coffeeAfterClick = await frameTextOf("coffee-stand#0");
    out.coffeeRecord = await page.evaluate(() => {
      const f = window.__ueDeclareFrames && window.__ueDeclareFrames.get("coffee-stand#0");
      const counts = JSON.parse(document.body.getAttribute("data-wow-extensions") || "null");
      return {
        counts,
        posts: f ? f.state.posts : 0,
        recent: f ? [...f.state.recent] : [],
        runtime: f && f.declare ? f.declare.runtime : null,
        runtimeIntegrity: f && f.declare ? f.declare.runtimeIntegrity : null,
      };
    });

    // 2. Select room-poll-shared on the SAME page (second real widget sharing the host-pinned runtime!).
    phase = "after-poll";
    await page.click('[data-testid="ue-glance"][data-ue-glance="room-poll-shared#0"]');
    out.pollReady = await page.waitForFunction(() => {
      const f = window.__ueDeclareFrames && window.__ueDeclareFrames.get("room-poll-shared#0");
      return f && f.state.ready ? f.state.ready : null;
    }, { timeout: 20000 }).then((h) => h.jsonValue(), () => null);
    await sleep(500);
    out.pollBeforeClick = await frameTextOf("room-poll-shared#0");
    const pollBox = await page.evaluate(() => {
      const f = document.querySelector('[data-testid="ue-panel-host"] [data-testid="ue-declare-frame"][data-ue-declare="room-poll-shared#0"]');
      if (!f) return null;
      const r = f.getBoundingClientRect();
      return { x: r.left, y: r.top };
    });
    const yesBtn = out.pollBeforeClick && out.pollBeforeClick.buttons.find((b) => b.text === "Yes");
    if (pollBox && yesBtn) {
      await page.mouse.click(pollBox.x + yesBtn.x, pollBox.y + yesBtn.y);
      await sleep(800);
    }
    out.pollAfterClick = await frameTextOf("room-poll-shared#0");
    out.pollPosts = await page.evaluate(() => {
      const f = window.__ueDeclareFrames && window.__ueDeclareFrames.get("room-poll-shared#0");
      return f ? { posts: f.state.posts, recent: [...f.state.recent] } : null;
    });

    // 3. Measure exact payload bytes + run DW-05 & DW-14 negative guards in-page.
    phase = "guards";
    out.guards = await page.evaluate(async ({ coffeePath, pollPath, runtimePath, wasmPath, quietMs }) => {
      const THREE = await import("three");
      const { buildWowScene } = await import("/wow-scene.mjs");
      const { mountWowExtensions } = await import("/wow-extension-mount.mjs");
      const declare = await import("/wow-extension-declare.mjs");
      const enc = new TextEncoder();
      const digest = async (bytes) => `sha256-${btoa(String.fromCharCode(...new Uint8Array(await crypto.subtle.digest("SHA-256", bytes))))}`;

      const [coffeeBuf, pollBuf, runtimeBuf, wasmBuf] = await Promise.all([
        fetch(coffeePath).then((r) => r.arrayBuffer()),
        fetch(pollPath).then((r) => r.arrayBuffer()),
        fetch(runtimePath).then((r) => r.arrayBuffer()),
        fetch(wasmPath).then((r) => r.arrayBuffer()),
      ]);
      const coffeeBytes = new Uint8Array(coffeeBuf), pollBytes = new Uint8Array(pollBuf);
      const runtimeBytes = new Uint8Array(runtimeBuf), wasmBytes = new Uint8Array(wasmBuf);
      const coffeeIntegrity = await digest(coffeeBytes);
      const pollIntegrity = await digest(pollBytes);
      const wasmIntegrity = await digest(wasmBytes);
      const runtimeSpec = declare.DECLARE_HOST_RUNTIMES["declare-host-runtime/0.7.1"];

      // Unknown runtime name MUST be refused before frame creation.
      let unknownSet = false;
      const unknownExt = await declare.loadDeclareExtension({
        bytes: pollBytes,
        declaration: { module: { url: pollPath, integrity: pollIntegrity, binding: declare.DECLARE_BINDING, runtime: "declare-host-runtime/9.9.9" }, requests: ["ue.ui.panel"] },
        attachment: { index: 1 },
        panel: () => { unknownSet = true; },
      });

      // Tampered shared-runtime program hash -> refused at integrity by loader AND blocked by CSP in frame.
      let tamperedSet = false;
      const tamperedBytes = enc.encode(new TextDecoder().decode(pollBytes) + "// tampered\n");
      const tamperedExt = await declare.loadDeclareExtension({
        bytes: tamperedBytes,
        declaration: { module: { url: pollPath, integrity: pollIntegrity, binding: declare.DECLARE_BINDING, runtime: "declare-host-runtime/0.7.1" }, requests: ["ue.ui.panel"] },
        attachment: { index: 1 },
        panel: () => { tamperedSet = true; },
      });
      const loadedRt = await declare.loadDeclareHostRuntime("declare-host-runtime/0.7.1");
      const frames = declare.declareFramesOf(document);
      const tamperedPosts = [];
      const tamperedFrame = frames.open("check:shared-tampered", {
        script: 'const __r=globalThis.__ueDeclareRuntime;globalThis.__ueDeclareBoot((o)=>{o.onPost({topic:"tampered",payload:1});return{post(){}};});\n',
        integrity: pollIntegrity,
        runtime: "declare-host-runtime/0.7.1",
        runtimeScript: loadedRt.script,
        runtimeIntegrity: loadedRt.integrity,
        onPost: (topic) => tamperedPosts.push(topic),
      }, { width: 120, height: 80 });
      document.body.append(tamperedFrame.element);
      const tamperedReady = await Promise.race([tamperedFrame.ready(), new Promise((done) => setTimeout(() => done(null), quietMs))]);
      frames.close("check:shared-tampered");

      // Paired declaration with tampered ui.integrity MUST fail at integrity before starting WASM.
      let wasmLoads = 0;
      const badUiWorld = {
        spatialID: "bad-paired-ui",
        root: 0,
        nodes: [
          { id: 0, label: "root", children: [1], localTransform: [1,0,0,0, 0,1,0,0, 0,0,1,0, 0,0,0,1] },
          {
            id: 1, label: "bad-coffee", parent: 0, children: [], localTransform: [1,0,0,0, 0,1,0,0, 0,0,1,0, 0,0,-2,1],
            webofworlds_extension: {
              universal_extensions: [{
                module: { url: wasmPath, integrity: wasmIntegrity, binding: "ue-core/0" },
                ui: { url: coffeePath, integrity: pollIntegrity, binding: declare.DECLARE_BINDING, runtime: "declare-host-runtime/0.7.1" },
                interface: "ue:host@0.4.0",
                attach: { kind: "world-node" },
                requests: ["ue.ui.panel"],
                limits: {},
              }],
            },
          },
        ],
      };
      const built = buildWowScene(badUiWorld, THREE, { source: "bad-paired-ui" });
      const mounted = await mountWowExtensions(built.extension_nodes, THREE, {
        document,
        worldUrl: `${location.origin}/__bad-paired.json`,
        pageOrigin: location.origin,
        loadExtension: async () => { wasmLoads += 1; return { ok: true, running: true, nodes: [], shutdown: async () => {}, setGrant: async () => {}, setPaused: () => {} }; },
      });
      await mounted.select(mounted.records[0]);
      const badPaired = { status: mounted.records[0].status, stage: mounted.records[0].stage, wasmLoads };
      await mounted.unmount();

      // Direct mountWowExtensions paired WASM + Declare check: verify Notify{type:"widget"} and ui.widget-push log directly on the WASM extension.
      const { loadExtension } = await import("/vendor/extension-host/extension-host.mjs");
      const directWorld = {
        spatialID: "direct-paired-check",
        root: 0,
        nodes: [
          { id: 0, label: "root", children: [1], localTransform: [1,0,0,0, 0,1,0,0, 0,0,1,0, 0,0,0,1] },
          {
            id: 1, label: "direct-coffee", parent: 0, children: [], localTransform: [1,0,0,0, 0,1,0,0, 0,0,1,0, 0,0,-2,1],
            webofworlds_extension: {
              universal_extensions: [{
                module: { url: wasmPath, integrity: wasmIntegrity, binding: "ue-core/0" },
                ui: { url: coffeePath, integrity: coffeeIntegrity, binding: declare.DECLARE_BINDING, runtime: "declare-host-runtime/0.7.1" },
                interface: "ue:host@0.4.0",
                attach: { kind: "world-node" },
                requests: ["ue.console.log", "ue.data.read", "ue.ui.panel"],
                limits: {},
              }],
            },
          },
        ],
      };
      const directBuilt = buildWowScene(directWorld, THREE, { source: "direct-paired" });
      const directMounted = await mountWowExtensions(directBuilt.extension_nodes, THREE, {
        document,
        worldUrl: `${location.origin}/__direct-paired.json`,
        pageOrigin: location.origin,
        loadExtension,
      });
      const directRec = directMounted.records[0];
      await directMounted.select(directRec);
      if (directRec.ui_extension && directRec.ui_extension.declare) {
        directRec.ui_extension.declare.onPost("order", { drink: "Espresso" });
        await new Promise((done) => setTimeout(done, 200));
      }
      const directPaired = {
        status: directRec.status,
        log: directRec.extension ? [...directRec.extension.log] : [],
        widgetEvents: directRec.extension ? (directRec.extension.events || []).filter((e) => e.event && e.event.type === "widget").map((e) => e.event) : [],
      };
      await directMounted.unmount();

      return {
        bytes: {
          coffeeShared: coffeeBytes.byteLength,
          pollShared: pollBytes.byteLength,
          hostRuntime: runtimeBytes.byteLength,
          coffeeWasm: wasmBytes.byteLength,
        },
        coffeeIntegrity,
        pollIntegrity,
        runtimeIntegrity: runtimeSpec.integrity,
        unknownRuntime: { ok: unknownExt.ok, stage: unknownExt.stage, set: unknownSet },
        tamperedLoader: { ok: tamperedExt.ok, stage: tamperedExt.stage, set: tamperedSet },
        tamperedFrame: { ready: tamperedReady, posts: tamperedPosts },
        badPaired,
        directPaired,
      };
    }, { coffeePath: COFFEE_SHARED_PATH, pollPath: POLL_SHARED_PATH, runtimePath: HOST_RUNTIME_PATH, wasmPath: COFFEE_WASM_PATH, quietMs: 1500 });

    out.requests = {
      before: requests.filter((r) => r.phase === "before-select").map((r) => pathOf(r.url)),
      afterCoffee: requests.filter((r) => r.phase === "after-coffee").map((r) => pathOf(r.url)),
      afterPoll: requests.filter((r) => r.phase === "after-poll").map((r) => pathOf(r.url)),
    };
  } catch (error) {
    out.error = oneLine(error);
  } finally {
    await page.close().catch(() => {});
  }
  return out;
}

/**
 * The carrier reader on surfaces lists (DW-09), with no browser: a signed carrier per list (a key made for this run; the
 * signature is checked by a stand-in, as it is not what is tested here), read by readCarrierManifest.
 */
async function surfaceLimits() {
  const { carrierManifest, newCarrierKey } = await import("./fixtures/extension-host/carrier.mjs");
  const { readCarrierManifest } = await import("../web/wow-extension-manifest-adapter.mjs");
  const key = newCarrierKey();
  const wall = { name: "wall", anchor: "node", offset: [2.3, 1.5, -0.6], width: 1.6, facing: "fixed", curve: 2.4 };
  const wrist = { name: "wrist", anchor: "viewer", offset: [-0.26, -0.12, -0.7], width: 0.2 };
  const lists = {
    good: [wall, wrist], none: undefined,
    "too-many": ["a", "b", "c", "d", "e"].map((name) => ({ ...wall, name })),
    "viewer-covers-view": [{ ...wrist, width: 0.6 }],
    "viewer-behind": [{ ...wrist, offset: [0, 0, 0.5] }],
    "unknown-member": [{ ...wrist, zIndex: 9 }],
    "named-card": [{ ...wall, name: "card" }],
    "viewer-facing": [{ ...wrist, facing: "fixed" }],
    "bend-too-tight": [{ ...wall, curve: 0.3 }],
    "node-too-far": [{ ...wall, offset: [9, 0, 0] }],
  };
  const out = {};
  for (const [name, surfaces] of Object.entries(lists)) {
    const manifest = carrierManifest({ key, module: { url: "w.js", integrity: `sha256-${"A".repeat(43)}=`, binding: "declare-ui/0" }, requests: [{ capability: "ue.ui.panel", purpose: "a panel" }], ...(surfaces ? { surfaces } : {}) });
    const read = await readCarrierManifest({ manifestUrl: "http://127.0.0.1/c.json", nodeId: 1, now: () => Date.parse("2027-01-01T00:00:00Z"),
      fetch: async () => ({ ok: true, status: 200, text: async () => JSON.stringify(manifest) }), verify: async () => ({ ok: true }) });
    const one = read.ok ? read.extensions[0] : read;
    out[name] = one.ok ? { ok: true, surfaces: (one.carrier.surfaces || surfaces || []).map((s) => s.name) } : { ok: false, stage: one.stage, detail: one.detail };
  }
  return out;
}

async function runPage() {
  const facts = { console: [] };
  let servers = [], browser = null, problem = null, leak = null;
  try {
    leak = await startLeakServers();
    servers = await startServers({ port: PORT, netOrigin: `http://127.0.0.1:${PORT}`, pages: { "/worlds.json": { type: ".json", body: JSON.stringify(publicWorlds(loadWorlds())) } } });
    const { default: puppeteer } = await import("puppeteer-core");
    browser = await puppeteer.launch({ executablePath: findBrowser(), headless: true, args: ["--no-first-run", "--no-default-browser-check"] });
    const page = await browser.newPage();
    await page.setViewport({ width: 1200, height: 800 });
    await page.evaluateOnNewDocument(IN_PAGE);
    page.on("pageerror", (error) => facts.console.push(`pageerror: ${oneLine(error)}`.slice(0, 300)));
    if (SHOT_DIR) mkdirSync(SHOT_DIR, { recursive: true });
    let phase = "before-select";
    const requests = watchRequests(page, () => phase);

    await page.goto(pageUrl, { waitUntil: "load", timeout: WAIT_MS });
    await page.waitForFunction(() => document.body.hasAttribute("data-wow-extensions"), { timeout: WAIT_MS });
    facts.loadedAt = Date.now();
    await page.waitForSelector('[data-testid="ue-glance"]', { timeout: 10000 }).catch(() => {});
    facts.glances = await page.evaluate(() => [...document.querySelectorAll('[data-testid="ue-glance"]')].map((b) => ({ key: b.getAttribute("data-ue-glance"), state: b.getAttribute("data-ue-glance-state"), text: b.textContent.replace(/\s+/g, " ").trim() })));
    await page.mouse.move(600, 420);
    await page.mouse.wheel({ deltaY: -600 });
    await sleep(300);
    await page.waitForFunction(() => { const w = window.__ueWorld(); return w && w.marks.length && w.marks.every((m) => m.at); }, { timeout: 15000 }).catch(() => {});
    await turnTo(page, () => page.evaluate(() => { const w = window.__ueWorld(); return w && w.marks[0] ? w.marks[0].at : null; }), 600, 400);
    await closerUntil(page, () => widthOf(page, "mark"), 110);
    await sleep(500);
    facts.marks = await page.evaluate(() => window.__ueWorld());
    facts.framesBeforeSelect = await page.evaluate(() => document.querySelectorAll('[data-testid="ue-declare-frame"]').length);

    // Select by a mouse click on the mark in the world.
    const mark = facts.marks && facts.marks.marks[0];
    // The page is watched for at least QUIET_MS after the world load before the selection (DW-16).
    if (facts.loadedAt && Date.now() - facts.loadedAt < QUIET_MS) await sleep(QUIET_MS - (Date.now() - facts.loadedAt));
    facts.quietMsBeforeSelect = facts.loadedAt ? Date.now() - facts.loadedAt : null;
    phase = "after-select";
    if (mark && mark.at) await page.mouse.click(mark.at[0], mark.at[1]);
    facts.ready = await page.waitForFunction(() => { const d = window.__ueDeclare(); return d.length && d[0].ready ? d[0] : null; }, { timeout: 20000 }).then((h) => h.jsonValue(), () => null);
    // Quiet discovery (DW-16): what the page asked for before and right after the selection.
    facts.quiet = {
      before: requests.filter((r) => r.phase === "before-select").map((r) => r.url),
      afterSelect: requests.filter((r) => r.phase === "after-select").map((r) => r.url),
    };
    facts.panelHost = await page.evaluate(() => { const h = document.querySelector('[data-testid="ue-panel-host"]'); return h ? { shown: h.style.display !== "none", kind: h.getAttribute("data-ue-panel-kind"), key: h.getAttribute("data-ue-panel"), label: h.querySelector('[data-testid="ue-panel-label"]').textContent } : null; });
    facts.card = await page.waitForFunction(() => { const w = window.__ueWorld(); return w && w.card && w.card.at && w.counts && w.counts.declarePaints > 0 ? w : null; }, { timeout: 20000 }).then((h) => h.jsonValue(), () => null);
    if (facts.card) {
      const cardAt = () => page.evaluate(() => { const w = window.__ueWorld(); return w && w.card ? w.card.at : null; });
      await turnTo(page, cardAt, 600, 400);
      await closerUntil(page, () => widthOf(page, "card"), 250);
      await turnTo(page, cardAt, 300, 300);
    }
    await sleep(1200);

    // A mouse click on Yes in the page panel.
    const frameBox = await page.evaluate(() => { const f = document.querySelector('[data-testid="ue-panel-host"] [data-testid="ue-declare-frame"]'); if (!f || !f.offsetWidth) return null; const r = f.getBoundingClientRect(); return { x: r.left, y: r.top, w: r.width, h: r.height }; });
    facts.frameBox = frameBox;
    if (frameBox && facts.ready) {
      const before = await postsNow(page);
      await page.mouse.click(frameBox.x + YES[0], frameBox.y + YES[1]);
      await sleep(900);
      facts.pageClick = { before, after: await postsNow(page) };
    }

    // A mouse click on Yes on the card in the world: the screen point of the card's uv for that pixel.
    const worldYes = facts.card ? await page.evaluate(([x, y]) => { const ext = window.__wowExtensions, card = ext.world.card.shown(); return card ? ext.screenOf(card.id, x / 320, (y + 32) / 232) : null; }, YES) : null;
    facts.worldYesAt = worldYes;
    if (worldYes && facts.ready) {
      const before = await postsNow(page);
      await page.mouse.click(worldYes[0], worldYes[1]);
      await sleep(1200);
      facts.worldClick = { before, after: await postsNow(page) };
    }
    facts.paints = await page.evaluate(() => { const w = window.__ueWorld(); return w && w.counts ? w.counts.declarePaints : null; });
    if (SHOT_DIR) await page.screenshot({ path: join(SHOT_DIR, "declare-check-world-click.png") });
    if (facts.ready) await screenReader(page, facts);
    if (facts.worldClick && facts.worldClick.after > facts.worldClick.before) await worldInput(page, facts);
    if (facts.worldClick && facts.worldClick.after > facts.worldClick.before) await sizes(page, facts);

    facts.guards = await page.evaluate(guardsInPage, QUIET_MS);

    // The ways out of the widget frame (DW-02): the controls first, then the hostile widgets.
    const control = await page.evaluate(leakControlsInPage, leak.origin, leak.udpPort);
    await sleep(300);
    facts.leakControl = { ...control, http: [...leak.seen.http], udp: leak.seen.udp };
    const httpBefore = leak.seen.http.length, udpBefore = leak.seen.udp;
    const ran = await page.evaluate(leaksInPage, leak.origin, leak.udpPort, LEAK_WAIT_MS);
    await sleep(300);
    facts.leaks = { ...ran, http: leak.seen.http.slice(httpBefore), udp: leak.seen.udp - udpBefore };

    // DW-06: Host-proxied capabilities (network.fetch, storage.local, data.read) and widget consent wording.
    const proxyHttpBefore = leak.seen.http.length, proxyApiBefore = leak.seen.apiHeaders.length;
    const proxyRun = await page.evaluate(proxyCapabilitiesInPage, leak.origin, QUIET_MS);
    facts.proxy = {
      ...proxyRun,
      http: leak.seen.http.slice(proxyHttpBefore),
      apiHeaders: leak.seen.apiHeaders.slice(proxyApiBefore),
    };

    // The time budget (DW-03): the room poll answered the host's pings for the whole run, and was never ended. Then the
    // second browser, with sandboxed frames in a process of their own.
    facts.mainHeartbeat = await page.evaluate(() => {
      const f = window.__ueDeclareFrames && window.__ueDeclareFrames.values().find((one) => !String(one.key).startsWith("check:"));
      return f ? { key: f.key, pings: f.state.pings, pongs: f.state.pongs, ended: f.ended(), inPage: f.element.isConnected } : null;
    });
    facts.withdrawn = await withdrawnTab(browser);
    facts.surfaces = await surfacesTab(browser);
    facts.pairedShared = await pairedAndSharedTab(browser);
    await stopBrowser(browser);
    browser = null;
    browser = await launchAsChromeShips(puppeteer);
    await budget(browser, facts);
  } catch (error) {
    problem = oneLine(error);
  } finally {
    await stopBrowser(browser);
    for (const server of servers) await stopServer(server);
    if (leak) await leak.stop().catch(() => {});
  }
  return { facts, problem };
}

const { facts, problem } = await runPage();
facts.surfaceLimits = await surfaceLimits().catch((error) => ({ error: oneLine(error) }));
if (SHOT_DIR) writeFileSync(join(SHOT_DIR, "declare-check-facts.json"), `${JSON.stringify({ problem, ...facts }, null, 2)}\n`);
const must = (value, message) => { if (!value) throw new Error(`${message}${problem ? ` (${problem})` : ""}`); };
const guards = facts.guards || {};

await check("declare-glance", "The Declare test world shows one glance (Room poll) and one mark in the world; no widget frame exists before selection", () => {
  const glances = facts.glances || [];
  must(glances.length === 1 && /Room poll/.test(glances[0].text) && glances[0].state === "not started", `the glances: ${JSON.stringify(glances)}`);
  must(facts.marks && facts.marks.marks.length === 1 && facts.marks.marks[0].at, `the marks: ${JSON.stringify(facts.marks)}`);
  must(facts.framesBeforeSelect === 0, `${facts.framesBeforeSelect} widget frame(s) before selection`);
});

await check("declare-page-panel", "A mouse click on the mark starts the widget: the page panel shows its Declare frame, and the widget says ready", () => {
  must(facts.ready && facts.ready.ready && facts.ready.ready.ok === true, `the widget did not say ready: ${JSON.stringify(facts.ready)}`);
  must(facts.panelHost && facts.panelHost.shown && facts.panelHost.kind === "declare" && facts.panelHost.label === "Room poll", `the page panel: ${JSON.stringify(facts.panelHost)}`);
  must(facts.frameBox && facts.frameBox.w === 320 && facts.frameBox.h === 200, `the page panel's frame: ${JSON.stringify(facts.frameBox)}`);
});

await check("declare-page-click", "A mouse click on Yes in the page panel reaches the running widget, which posts one message to the host", () => {
  must(facts.pageClick && facts.pageClick.after === facts.pageClick.before + 1, `the click on Yes in the page panel: ${JSON.stringify(facts.pageClick)}`);
});

await check("declare-world-card", "The card in the world paints the running widget; a mouse click on Yes on the card reaches the same widget, which posts one message", () => {
  must(facts.card && facts.card.card && facts.paints > 0, `no painted card in the world: ${JSON.stringify(facts.card)}`);
  must(facts.worldClick && facts.worldClick.after === facts.worldClick.before + 1, `the click on Yes on the world card at ${JSON.stringify(facts.worldYesAt)}: ${JSON.stringify(facts.worldClick)}`);
});

await check("declare-quiet-discovery", "Nothing is fetched for the widget before the visitor selects its glance: the world load reads the carrier from the place, asks for no module and nothing off the page's origin; the selection fetches the module once", () => {
  const quiet = facts.quiet;
  must(quiet && Array.isArray(quiet.before), `the page's requests were not watched: ${JSON.stringify(quiet)}`);
  const before = quiet.before.map(pathOf);
  must(before.includes(CARRIER_PATH), `the world load did not read the carrier from the place (the watch saw ${quiet.before.length} request(s): ${JSON.stringify(before.slice(-12))})`);
  const early = quiet.before.filter((url) => pathOf(url) === MODULE_PATH);
  must(early.length === 0, `the widget's module was fetched before the visitor selected its glance: ${JSON.stringify(early)}`);
  const away = quiet.before.filter((url) => !url.startsWith(`${PAGE_ORIGIN}/`));
  must(away.length === 0, `requests left the page's origin before the visitor selected the glance: ${JSON.stringify(away)}`);
  must(facts.quietMsBeforeSelect >= QUIET_MS, `the page was watched for only ${facts.quietMsBeforeSelect} ms before the selection`);
  const fetched = quiet.afterSelect.filter((url) => pathOf(url) === MODULE_PATH);
  must(fetched.length === 1, `the selection fetched the widget's module ${fetched.length} time(s): ${JSON.stringify(quiet.afterSelect.map(pathOf))}`);
});

await check("declare-withdrawn", "A widget whose carrier the place's withdrawn list names is refused at stage status: no glance, no mark, no frame, and its module is never fetched", () => {
  const w = facts.withdrawn;
  must(w && !w.error, `the withdrawn world did not load: ${JSON.stringify(w)}`);
  const paths = w.requests.map(pathOf);
  must(paths.includes(CARRIER_PATH) && paths.includes(LIST_PATH), `the withdrawn world did not read its carrier and its withdrawn list: ${JSON.stringify(paths.filter((p) => p.includes("/declare/")))}`);
  must(w.counts && w.counts.refused === 1 && w.counts.not_started === 0 && w.counts.mounted === 0 && w.byStage && w.byStage.status === 1,
    `the withdrawn widget was not refused at stage status: ${JSON.stringify({ counts: w.counts, byStage: w.byStage, lines: w.lines })}`);
  must(w.glances === 0 && w.marks === 0 && w.frames === 0, `the withdrawn widget shows ${w.glances} glance(s), ${w.marks} mark(s), ${w.frames} frame(s)`);
  const fetched = w.requests.filter((url) => pathOf(url) === MODULE_PATH);
  must(fetched.length === 0, `the withdrawn widget's module was fetched: ${JSON.stringify(fetched)}`);
});

await check("declare-screen-reader", "A screen reader reads the room poll on the page panel (its title, question, share, count, Yes, Later, Notify and Note) and presses Yes: one vote, read aloud after, and the card in the world shows it", () => {
  const sr = facts.screenReader;
  must(sr && !sr.error && sr.before && !sr.before.error, `the screen reader's view of the page panel: ${JSON.stringify(sr)}`);
  must(sr.before.chain.every((n) => n && !n.ignored), `the screen reader cannot reach the widget: its frames are hidden from it: ${JSON.stringify(sr.before.chain)}`);
  const wanted = [["StaticText", "Room poll"], ["StaticText", "Should panels be written in Declare?"], ["progressbar", "Share of yes votes"], ["StaticText", COUNT_TEXT],
    ["button", "Yes"], ["button", "Later"], ["switch", "Notify me"], ["textbox", "Note"]];
  const missing = wanted.filter(([role, name]) => !said(sr.before, role, name)).map(([role, name]) => `${role} ${name}`);
  must(missing.length === 0, `the screen reader cannot reach the widget: it does not read ${missing.join(", ")}; it reads ${JSON.stringify((sr.before.read || []).map((n) => `${n.role} ${n.name}`))}`);
  must(said(sr.before, "switch", "Notify me").checked === "false", `the Notify switch does not say it is off: ${JSON.stringify(said(sr.before, "switch", "Notify me"))}`);
  const countBefore = COUNT_TEXT.exec(said(sr.before, "StaticText", COUNT_TEXT).name), countAfter = said(sr.after, "StaticText", COUNT_TEXT);
  must(sr.pressed === 0, `the press on Yes was not a screen reader's click (detail ${sr.pressed})`);
  must(sr.posts.after === sr.posts.before + 1 && /^vote .*"choice":"yes"/.test(String(sr.lastPost)), `the screen reader's press on Yes made ${sr.posts.after - sr.posts.before} post(s), last ${sr.lastPost}`);
  must(countAfter && COUNT_TEXT.exec(countAfter.name)[1] === String(Number(countBefore[1]) + 1), `the count read aloud after the press: ${countAfter && countAfter.name} (before: ${countBefore[0]})`);
  must(sr.paints.after > sr.paints.before, `the card in the world was not painted again after the screen reader's press (paints ${sr.paints.before} -> ${sr.paints.after})`);
  must(sr.hostSelect && sr.hostSelect.selected === true && sr.hostSelect.after === sr.hostSelect.before + 1, `the host's select on Yes on the world card (its click) made ${sr.hostSelect ? sr.hostSelect.after - sr.hostSelect.before : "no"} post(s): ${JSON.stringify(sr.hostSelect)}`);
  const blue = sr.picture && sr.picture.yes;
  must(blue && blue[2] > 160 && blue[2] > blue[0] + 80, `the widget's picture for the world card does not show the Yes button: ${JSON.stringify(sr.picture)}`);
});

await check("declare-wrong-integrity", "A module whose digest is not module.integrity is refused at stage integrity and shows no panel; the same module with its own digest loads", () => {
  must(guards.rightIntegrity && guards.rightIntegrity.ok && guards.rightIntegrity.set, `the module with its own digest: ${JSON.stringify(guards.rightIntegrity)}`);
  const wrong = guards.wrongIntegrity;
  must(wrong && wrong.ok === false && wrong.stage === "integrity" && !wrong.set, `a module under the wrong integrity: ${JSON.stringify(wrong)}`);
});

await check("declare-tampered-blocked", "A frame whose module text is not the one module.integrity names never runs it; the untampered module runs in the same kind of frame", () => {
  const good = guards.untampered;
  must(good && good.ready && good.ready.ok && good.posts.includes("ran"), `the untampered module: ${JSON.stringify(good)}`);
  const bad = guards.tampered;
  must(bad && bad.ready === null && bad.posts.length === 0 && bad.framePosts === 0, `the tampered module ran: ${JSON.stringify(bad)}`);
});

await check("declare-post-rate", "A widget that posts 30 times at once: POSTS_PER_SECOND posts reach the extension, the rest are dropped and counted", () => {
  const flood = guards.flood;
  must(flood && flood.ok && flood.ready && flood.ready.ok, `the flooding widget did not run: ${JSON.stringify(flood)}`);
  must(flood.framePosts === 30, `the frame passed ${flood.framePosts} of 30 posts to the host`);
  must(flood.events === flood.limit && flood.dropped === 30 - flood.limit, `posts over the rate: ${flood.events} kept, ${flood.dropped} dropped (limit ${flood.limit})`);
});

await check("declare-not-packed", "A module that is not a packed Declare bundle (no boot call, or a script closer in it) is refused at stage imports and shows no panel", () => {
  const plain = guards.notPacked;
  must(plain && plain.ok === false && plain.stage === "imports" && !plain.set, `a module that is not packed: ${JSON.stringify(plain)}`);
  must(guards.scriptCloser && guards.scriptCloser.ok === false && guards.scriptCloser.stage === "imports", `a module with a script closer: ${JSON.stringify(guards.scriptCloser)}`);
});

await check("declare-world-drag", "On the card in the world, the Notify switch's thumb dragged right turns it on (one post); a drag back and forth ending where it began changes nothing; the card is painted mid-drag", () => {
  const drag = facts.drag;
  must(drag && drag.dragged && drag.downs === 1 && drag.moves > 0 && drag.posts.length === 1 && drag.posts[0] === 'notify {"on":true}',
    `the drag of the Notify switch on the card: ${JSON.stringify(drag)}`);
  must(drag.paintsMid > 0, `the card was not painted while the thumb was held mid-drag: ${JSON.stringify(drag)}`);
  const back = facts.dragBack;
  must(back && back.dragged && back.moves > 0 && back.posts.length === 0, `a drag back and forth on the switch: ${JSON.stringify(back)}`);
});

await check("declare-world-type", "A click on the note field on the card, then the keyboard: the typed text lands in the field, Return sends the note, the camera stays; Escape lets the keyboard go", () => {
  const typing = facts.typing;
  must(facts.field && facts.field.value === TYPED && typing, `the note field on the card: ${JSON.stringify(facts.field)}, ${JSON.stringify(typing)}`);
  must(typing.posts.includes(`note ${JSON.stringify({ text: TYPED })}`), `Return did not send the note: ${JSON.stringify(typing)}`);
  must(typing.cameraMoved !== null && typing.cameraMoved < 1, `the page moved the camera while typing on the card: ${JSON.stringify(typing)}`);
  must(facts.escape && facts.escape.engaged === false && facts.escape.cameraMoved > 1, `Escape did not give the keyboard back to the page: ${JSON.stringify(facts.escape)}`);
});

await check("declare-host-keys", "Keys from the host's keyboard path reach the widget on the engaged card and do not move the camera; the bridge types the host's keys into the widget's focused field", () => {
  const keys = facts.hostKeys;
  must(keys && keys.engaged && keys.keys === 8 && Array.isArray(keys.seen) && keys.seen.map(([key]) => key).join("") === "wasd" && keys.seen.every(([, trusted]) => trusted === false),
    `the host's keys on the engaged card: ${JSON.stringify(keys)}`);
  must(keys.cameraMoved !== null && keys.cameraMoved < 1, `the page moved the camera while keys went to the card: ${JSON.stringify(keys)}`);
  const typed = guards.typed || [];
  must(typed.length === 1 && typed[0].topic === "typed" && typed[0].payload && typed[0].payload.value === "hi!", `the bridge did not type the host's keys into the field: ${JSON.stringify(typed)}`);
});

await check("declare-world-wheel", "The wheel over the engaged card reaches the widget at that point, and the camera stays", () => {
  const wheel = facts.wheel;
  const seen = wheel && Array.isArray(wheel.seen) ? wheel.seen : [];
  must(wheel && wheel.sent === 2 && seen.length === 2 && seen.every(([x, y, dy]) => Math.abs(x - 160) < 25 && Math.abs(y - 100) < 25 && dy === 120)
    && Math.abs(wheel.widthAfter - wheel.widthBefore) < 1, `the wheel on the engaged card: ${JSON.stringify(wheel)}`);
  must(wheel.hoverMoves > 0, `no hover move reached the widget: ${JSON.stringify(wheel)}`);
});

await check("declare-repaint-on-change", "The card in the world is not painted, and the widget sends no change note, while nothing changes; a change is painted", () => {
  must(facts.idle && facts.idle.paints === 0 && facts.idle.changes === 0, `the card was painted while nothing changed: ${JSON.stringify(facts.idle)}`);
  must(facts.typing && facts.typing.paints > 0, `a change was not painted: ${JSON.stringify(facts.typing)}`);
});

await check("declare-move-rate", "A hundred pointer moves in about a second: at most POINTER_MOVES_PER_SECOND a second reach the widget frame", () => {
  const moves = guards.moves;
  must(moves && moves.ms > 0, `the moves did not run: ${JSON.stringify(moves)}`);
  const most = Math.ceil((moves.ms / 1000) * moves.limit) + 2;
  must(moves.sent >= 10 && moves.sent <= most, `pointer moves over the rate: ${moves.sent} of ${moves.asked} sent in ${moves.ms} ms (at most ${most})`);
});

/** The size facts: the page panel's size, its frame and the widget at width by height, the same frame, the world card's. */
function sameWidgetAt(seen, size, width, height, what) {
  must(seen && seen.page && seen.widget && seen.world, `${what}: ${JSON.stringify(seen)}`);
  must(seen.page.frames === 1 && seen.page.sameElement && seen.widget.same === true, `the widget was reloaded (${what}): ${JSON.stringify(seen)}`);
  must(seen.page.size === size && seen.page.frame && seen.page.frame[0] === width && seen.page.frame[1] === height, `the page panel is not at the ${size} size (${what}): ${JSON.stringify(seen.page)}`);
  must(seen.widget.box && seen.widget.box[0] === width && seen.widget.box[1] === height && seen.widget.drawn && seen.widget.drawn[0] === width && seen.widget.drawn[1] === height,
    `the widget did not take the ${size} size (${what}): ${JSON.stringify(seen.widget)}`);
  must(seen.world.width === width && seen.world.height === height, `the world card at the ${size} size is ${seen.world.width} by ${seen.world.height} (${what})`);
  must(size === "full" ? seen.page.back && !seen.page.open && seen.world.controls.back : seen.page.open && !seen.page.back && seen.world.controls.open,
    `the host's Back or Open control at the ${size} size (${what}): page ${JSON.stringify(seen.page)}, world ${JSON.stringify(seen.world.controls)}`);
}

await check("declare-full-size", "The host's Open control on the page panel: the same running widget, not reloaded, grows to 640 by 480 on the page and on the card in the world; a click on Yes lands on both", () => {
  const full = facts.full;
  must(full && full.atCard && full.opened && full.toFull, `the Open control on the page panel: ${JSON.stringify(full)}`);
  sameWidgetAt(full.atCard, "card", 320, 200, "before Open");
  sameWidgetAt(full, "full", 640, 480, "after Open");
  must(full.page.resizes === 1, `the frame was resized ${full.page.resizes} times for one Open`);
  must(full.pageYes.length === 1 && /^vote /.test(full.pageYes[0]), `the click on Yes in the full page panel: ${JSON.stringify(full.pageYes)}`);
  must(full.worldYes.length === 1 && /^vote /.test(full.worldYes[0]), `the click on Yes on the full-size world card at ${JSON.stringify(full.worldYesAt)}: ${JSON.stringify(full.worldYes)}`);
});

await check("declare-back-to-card", "The host's Back control on the world card and on the page panel: the widget is 320 by 200 again, not reloaded; a click on Yes on the world card lands at the card size", () => {
  const back = facts.worldBack;
  must(back && back.backAt && back.toCard, `the host's Back control on the world card's strip: ${JSON.stringify(back)}`);
  sameWidgetAt(back, "card", 320, 200, "after Back on the world card");
  must(back.worldYes.length === 1 && /^vote /.test(back.worldYes[0]), `the click on Yes on the world card back at the card size at ${JSON.stringify(back.cardYesAt)}: ${JSON.stringify(back.worldYes)}`);
  const pageBack = facts.pageBack;
  must(pageBack && pageBack.openAt && pageBack.worldOpened, `the Open control on the world card's strip: ${JSON.stringify(pageBack)}`);
  must(pageBack.pageBack && pageBack.pageToCard, `the host's Back control on the page panel: ${JSON.stringify(pageBack)}`);
  sameWidgetAt(pageBack, "card", 320, 200, "after Back on the page panel");
});

const NAV_CASES = ["nav-location", "nav-later", "nav-open-self", "nav-link", "nav-refresh"];
const RTC_CASES = ["rtc-direct", "rtc-webkit", "rtc-child-srcdoc", "rtc-child-html"];
/** Each case's widget ran: it posted once, that it tried (or what threw). */
function casesRan(names) {
  const cases = (facts.leaks && facts.leaks.cases) || {};
  const silent = names.filter((name) => !(cases[name] && cases[name].length === 1));
  must(!silent.length, `the hostile widgets did not run: ${silent.join(", ")} (${JSON.stringify(cases)})`);
}

await check("declare-no-navigation", "A hostile widget cannot navigate its frame to an outside address (location, later, window.open _self, a link, a meta refresh): the outside server gets no request", () => {
  const control = facts.leakControl;
  must(control && control.http.includes("/control-http"), `the stand-in outside server was not reached from the page itself: ${JSON.stringify(control)}`);
  casesRan(NAV_CASES);
  const out = facts.leaks.http.filter((path) => path.startsWith("/leak-nav"));
  must(out.length === 0, `a widget navigated its frame out: the outside server got ${JSON.stringify(out)}`);
});

await check("declare-no-webrtc", "A hostile widget cannot reach a STUN server (RTCPeerConnection, its webkit name, or a fresh one in a child frame it makes from a string): no UDP packet arrives", () => {
  const control = facts.leakControl;
  must(control && control.rtc === "sent" && control.udp > 0, `the stand-in STUN server was not reached from the page itself: ${JSON.stringify(control)}`);
  casesRan(RTC_CASES);
  must(facts.leaks.udp === 0, `a widget sent ${facts.leaks.udp} UDP packet(s) to the stand-in STUN server (child frames that ran: ${JSON.stringify(facts.leaks.childRan)}; ${JSON.stringify(facts.leaks.cases)})`);
  must(facts.leaks.http.length === 0, `the outside server got a request during the WebRTC cases: ${JSON.stringify(facts.leaks.http)}`);
});

const budgetFacts = facts.budget || {};
/** The browser ran sandboxed frames in a process of their own (the second browser's flags). */
const isolated = () => must(budgetFacts.features && !budgetFacts.features.some((arg) => arg.startsWith("--disable-features") && arg.includes("IsolateSandboxedIframes")),
  `the second browser runs sandboxed frames in the page's process: ${JSON.stringify(budgetFacts.features)}`);

await check("declare-host-away", "A healthy widget is not ended while the host page itself is busy longer than the stall budget; the room poll answered the host's pings for the whole first run and was never ended", () => {
  const main = facts.mainHeartbeat;
  must(main && main.inPage && main.ended === null && main.pongs > 20 && main.pongs >= main.pings - 4, `the room poll's heartbeat in the first browser: ${JSON.stringify(main)}`);
  isolated();
  const away = budgetFacts.hostAway;
  must(away && away.ready && away.ready.ok && away.busy >= HOST_BUSY_MS && away.busy > away.stall, `the healthy widget did not run, or the host was not busy long enough: ${JSON.stringify(away)}`);
  must(away.ended === null && away.inPage && away.pongsAfter > away.pongsBefore, `a healthy widget was ended because the host page itself was busy: ${JSON.stringify(away)}`);
});

await check("declare-loop-ended", "The running room poll goes into an endless loop: it is ended within the stall budget, its frame, page panel and world card go, its glance says ended; the page keeps drawing, the camera moves, and the loop's process stops", () => {
  isolated();
  const b = budgetFacts;
  must(b.ready && b.ready.ready && b.ready.ready.ok && b.before && b.before.frames === 1 && b.before.panel && b.before.card && b.before.pongs > 0 && b.before.glances.join() === "running",
    `the room poll did not run in the second browser: ${JSON.stringify({ ready: b.ready, before: b.before })}`);
  must(b.injected === true, `the loop was not put into the widget's frame: ${JSON.stringify(b.injected)}`);
  must(b.stuckSpinning && b.stuckSpinning.length >= 1, `no process ran the loop: ${JSON.stringify(b.stuckSpinning)}`);
  must(b.stuck && b.stuck.ended === null && b.stuck.frames === 1, `the widget was ended too soon (before ${STALL_MS} ms): ${JSON.stringify(b.stuck)}`);
  must(b.endedWithinMs !== null && b.after && b.after.ended && b.after.ended.reason === "stalled", `the stuck widget was not ended: ${JSON.stringify({ within: b.endedWithinMs, after: b.after })}`);
  must(b.endedWithinMs >= STALL_MS - HEARTBEAT_MS - 300 && b.endedWithinMs <= STALL_MS + 2 * HEARTBEAT_MS + 1500, `the stuck widget was ended after ${b.endedWithinMs} ms, not within the stall budget ${STALL_MS} ms and a heartbeat`);
  must(b.after.frames === 0 && b.after.listed === 0, `the stuck widget's frame was not removed: ${JSON.stringify(b.after)}`);
  must(!b.after.panel && !b.after.card, `the page panel or the world card still shows the ended widget: ${JSON.stringify(b.after)}`);
  // Check the world mark before the page glance: the mark redraws only on mount's change notice, whereas the page
  // glance is also refreshed by its once-a-second order check. Checking the mark first catches a missing change notice
  // regardless of whether that order check ticked before or after out.after, while still requiring the page glance to
  // show "ended".
  const glanceLagMs = b.after.glanceEndedAt && b.after.ended.at ? b.after.glanceEndedAt - b.after.ended.at : null;
  const pageStateNote = b.after.glances.join() === "ended"
    ? `the page glance said "ended" ${glanceLagMs} ms after the end, by its own order check`
    : `the page glance still shows ${JSON.stringify(b.after.glances)}`;
  must(typeof b.before.mark === "number" && typeof b.after.mark === "number" && b.after.mark !== b.before.mark,
    `the glance's mark in the world was not drawn again when the widget was ended: it still shows "running" (picture ${b.before.mark} before, ${b.after.mark} after; ${pageStateNote})`);
  must(b.after.glances.join() === "ended", `the glance shows ${JSON.stringify(b.after.glances)}, not "ended"`);
  must(b.framesPerSecondStuck >= 20 && b.framesPerSecondAfter >= 20, `the page stopped drawing: ${b.framesPerSecondStuck} frames a second while the widget was stuck, ${b.framesPerSecondAfter} after`);
  must(b.cameraMoved !== null && b.cameraMoved > 1, `the camera did not move (W) after the widget was ended: ${JSON.stringify(b.cameraMoved)}`);
  must(b.quietAfterLoop && b.quietAfterLoop.quietAfterMs !== null, `the loop's process still uses the processor ${QUIET_LIMIT_MS} ms after the widget was ended: ${JSON.stringify(b.quietAfterLoop)}`);
});

await check("declare-loop-extension", "A packed widget module that loops after it said ready, through the loader: ended at stalled, the extension stops running over budget with the reason, both panels close, it is not started again, the page keeps drawing", () => {
  isolated();
  const r = budgetFacts.afterReady;
  must(r && r.loaded && r.ready && r.ready.ok && r.pongs > 0, `the looping module did not load and say ready: ${JSON.stringify(r)}`);
  must(r.ended && r.ended.reason === "stalled" && r.endedAtMs !== null && !r.inPage && !r.listed, `the stuck module was not ended: ${JSON.stringify(r)}`);
  must(r.running === false && r.budgetExceeded === true && /gave no answer for 3000 ms/.test(String(r.error)), `the extension still runs after its widget was ended: ${JSON.stringify(r)}`);
  must(r.panelEvents.includes("panel-close card") && r.panelEvents.includes("panel-close full"), `the ended widget's panels were not closed: ${JSON.stringify(r.panelEvents)}`);
  must(r.reopened, `the ended widget was started again by open(): ${JSON.stringify(r)}`);
  must(r.framesPerSecondDuring >= 20 && r.framesAfter >= 20, `the page stopped drawing while the module was stuck: ${JSON.stringify(r)}`);
});

await check("declare-start-budget", "A packed widget module that loops from its first line never answers: it is ended at start after the start budget, not before", () => {
  isolated();
  must(budgetFacts.quietAfterReady && budgetFacts.quietAfterReady.quietAfterMs !== null, `a process still used the processor before the start case: ${JSON.stringify(budgetFacts.quietAfterReady)}`);
  const f = budgetFacts.firstLine;
  must(f && f.loaded && f.ready === null && f.pongs === 0, `the first-line loop answered or did not load: ${JSON.stringify(f)}`);
  must(f.ended && f.ended.reason === "start" && f.endedAtMs !== null, `the widget that never answered was not ended: ${JSON.stringify(f)}`);
  must(f.endedAtMs >= START_MS - 200 && f.endedAtMs <= START_MS + 2 * HEARTBEAT_MS + 1500, `the widget that never answered was ended after ${f.endedAtMs} ms, not at the start budget ${START_MS} ms`);
  must(f.running === false && /within 10000 ms of starting/.test(String(f.error)) && !f.inPage, `the extension of the widget that never answered: ${JSON.stringify(f)}`);
});

// ---- The widget on other surfaces of the Scene (DW-09) ----
const sf = facts.surfaces || {};
const named = (seen, name) => ((seen && seen.surfaces) || []).find((s) => s.name === name) || null;

await check("declare-surfaces-shown", "One running widget shows on three surfaces after selection, none before: the card (0.64 m), a bent wall fixed to the node (about 1.57 m across) and a 0.2 m panel attached to the viewer's anchor, all the same picture", () => {
  must(!sf.error, `the surfaces tab: ${sf.error}`);
  must(sf.before && !sf.before.card && sf.before.own.length === 0 && sf.before.anchors.length === 0, `surfaces before the selection: ${JSON.stringify(sf.before)}`);
  must(sf.ready && sf.ready.ok === true, `the widget did not say ready: ${JSON.stringify(sf.ready)}`);
  const seen = sf.shown || {}, card = seen.card, wall = named(seen, "wall"), wrist = named(seen, "wrist");
  must(card && wall && wrist && seen.own.length === 2, `the extension's own surfaces were not shown beside the card: ${JSON.stringify(seen)}`);
  must(Math.abs(card.across - 0.64) < 0.01 && Math.abs(wall.across - 1.571) < 0.02 && wall.bend > 0.1 && Math.abs(wrist.across - 0.2) < 0.01 && card.bend === 0,
    `the sizes across (m): card ${card.across}, wall ${wall.across} (bend ${wall.bend}), wrist ${wrist.across}`);
  must(wall.attach && wall.attach.id === card.attach.id && !wall.billboard, `the wall is not fixed to the carrying node: ${JSON.stringify({ wall: wall.attach, card: card.attach, billboard: wall.billboard })}`);
  must(wrist.attach && wrist.attach.layer === "extensions" && wrist.attach.id === "ue-viewer" && seen.anchors.length === 1, `the wrist is not attached to the viewer's anchor: ${JSON.stringify(wrist.attach)}`);
  for (const at of [seen, sf.afterClicks]) {
    const all = [at.card, ...at.surfaces];
    must(all.every((s) => s.picture.lit > 1000 && s.picture.h === at.card.picture.h && s.image[0] === at.card.image[0] && s.image[1] === at.card.image[1]),
      `the surfaces' picture is not the card's: ${JSON.stringify(all.map((s) => [s.id, s.image, s.picture]))}`);
  }
  must(sf.afterClicks.card.picture.h !== seen.card.picture.h, "the picture did not change after the two votes");
});

await check("declare-surface-click", "A mouse click on Yes on the wall and one on the wrist each reach the widget as real pointer input (a press) and each make one vote", () => {
  for (const name of ["wall", "wrist"]) {
    const c = (sf.clicks || {})[name];
    must(c && c.at && c.posts && c.posts.length === 1 && /vote/.test(JSON.stringify(c.posts)), `the click on Yes on the ${name}: ${JSON.stringify(c)}`);
    must(c.downs === 1 && c.clicks === 0, `the click on the ${name} did not reach the widget as pointer input: ${JSON.stringify(c)}`);
  }
});

await check("declare-surface-viewer", "The camera turns (a drag on the floor) and moves (W): the wrist stays where it was on the screen while the card moves", () => {
  const w0 = named(sf.afterClicks, "wrist"), w1 = named(sf.moved, "wrist");
  const c0 = sf.afterClicks && sf.afterClicks.card, c1 = sf.moved && sf.moved.card;
  must(w0 && w1 && c0 && c1 && w0.at && w1.at && c0.at, `the surfaces before and after the move: ${JSON.stringify({ w0, w1, c0, c1 })}`);
  const cardMoved = c1.at ? Math.hypot(c1.at[0] - c0.at[0], c1.at[1] - c0.at[1]) : Infinity, wristMoved = Math.hypot(w1.at[0] - w0.at[0], w1.at[1] - w0.at[1]);
  must(cardMoved > 30, `the camera did not move: the card moved ${cardMoved} px (engaged before W: ${sf.engagedBeforeW})`);
  must(wristMoved <= 3, `the wrist did not stay in front of the viewer: it moved ${wristMoved.toFixed(1)} px on the screen while the card moved ${cardMoved.toFixed(1)} px`);
});

await check("declare-surface-close", "The host's close control on the wrist's strip closes the card: no surface and no viewer anchor are left", () => {
  must(sf.closeAt, `no close control on the wrist: ${JSON.stringify(sf.moved && named(sf.moved, "wrist"))}`);
  must(sf.closed && !sf.closed.card && sf.closed.own.length === 0 && sf.closed.anchors.length === 0, `left after close: ${JSON.stringify(sf.closed)}`);
});

await check("declare-surface-limits", "The carrier reader keeps a good surfaces list and refuses, with the whole extension, each list past the host's limits", () => {
  const l = facts.surfaceLimits || {};
  must(!l.error, `the limits run: ${l.error}`);
  must(l.good && l.good.ok && JSON.stringify(l.good.surfaces) === JSON.stringify(["wall", "wrist"]), `the good list: ${JSON.stringify(l.good)}`);
  must(l.none && l.none.ok && l.none.surfaces.length === 0, `no list: ${JSON.stringify(l.none)}`);
  const bad = Object.keys(l).filter((name) => !["good", "none", "error"].includes(name));
  const accepted = bad.filter((name) => !(l[name] && l[name].ok === false && l[name].stage === "facet"));
  must(bad.length === 8 && accepted.length === 0, `lists past the limits that were accepted: ${JSON.stringify(accepted)} (${JSON.stringify(l)})`);
});

// ---- DW-05, DW-06, DW-14: paired Declare + WASM, host-proxied capabilities, shared host-pinned runtime ----
const ps = facts.pairedShared || {};
const px = facts.proxy || {};

await check("declare-paired-coffee", "Paired Declare widget + WASM logic (coffee-stand): quiet before select, click posts to WASM Notify, WASM ui.widget-push updates displayed queue count, bad ui.integrity refused before WASM starts", () => {
  must(!ps.error, `the paired tab failed: ${ps.error}`);
  must(ps.framesBefore === 0, `${ps.framesBefore} widget frame(s) existed before selection`);
  must(ps.requests && !ps.requests.before.includes(COFFEE_WASM_PATH) && !ps.requests.before.includes(COFFEE_SHARED_PATH) && !ps.requests.before.includes(HOST_RUNTIME_PATH),
    `paired assets were fetched before selection: ${JSON.stringify(ps.requests && ps.requests.before)}`);
  must(ps.coffeeReady && ps.coffeeReady.ok === true, `coffee-stand widget did not say ready: ${JSON.stringify(ps.coffeeReady)}`);
  must(ps.coffeeBeforeClick && /Coffee stand/.test(ps.coffeeBeforeClick.text) && /2 cups in the queue/.test(ps.coffeeBeforeClick.text),
    `coffee-stand initial display: ${JSON.stringify(ps.coffeeBeforeClick)}`);
  must(ps.coffeeAfterClick && /3 cups in the queue/.test(ps.coffeeAfterClick.text),
    `coffee-stand queue count did not update via WASM ui.widget-push after click: ${JSON.stringify({ before: ps.coffeeBeforeClick, after: ps.coffeeAfterClick, record: ps.coffeeRecord })}`);
  must(ps.coffeeRecord && ps.coffeeRecord.counts && ps.coffeeRecord.counts.mounted >= 1 && ps.coffeeRecord.posts >= 1
    && ps.coffeeRecord.recent.some((line) => /^order .*"drink":"Espresso"/.test(line)),
    `coffee-stand postToHost did not fire on click: ${JSON.stringify(ps.coffeeRecord)}`);
  const dp = ps.guards && ps.guards.directPaired;
  must(dp && dp.status === "mounted"
    && Array.isArray(dp.widgetEvents) && dp.widgetEvents.some((e) => e.topic === "order" && e.payload && e.payload.drink === "Espresso"),
    `WASM did not receive widget Notify event from postToHost: ${JSON.stringify(dp)}`);
  must(dp.log.filter((line) => line === "widget-push 0").length >= 2,
    `WASM widget-push log: ${JSON.stringify(dp.log)}`);
  const bad = ps.guards && ps.guards.badPaired;
  must(bad && bad.status === "refused" && bad.stage === "integrity" && bad.wasmLoads === 0,
    `paired declaration with tampered ui.integrity was not refused before WASM load: ${JSON.stringify(bad)}`);
});

await check("declare-proxy-fetch", "Host-proxied network.fetch keeps widget frame offline (connect-src none), refuses ungranted origin with widget consent wording, succeeds once granted with safe headers only, and withdraws cleanly", () => {
  must(px && px.ready && px.ready.ok === true, `proxy widget did not start: ${JSON.stringify(px && px.ready)}`);
  must(typeof px.policyText === "string" && px.policyText.includes("default-src 'none'") && px.policyText.includes("connect-src 'none'"),
    `frame CSP missing network lockdown: ${JSON.stringify(px.policyText)}`);
  must(px.directFetch && px.directFetch.ok === false, `direct fetch inside widget frame was not blocked: ${JSON.stringify(px.directFetch)}`);
  must(px.fetchBeforeGrant && px.fetchBeforeGrant.ok === false && px.fetchBeforeGrant.error === -2,
    `ungranted origin fetch was not refused (-2): ${JSON.stringify(px.fetchBeforeGrant)}`);
  must(px.fetchPromptInfo && px.fetchPromptInfo.isWidgetAttr === "true" && /widget/i.test(px.fetchPromptInfo.question) && /host/i.test(px.fetchPromptInfo.question)
    && !/https?:\/\//.test(px.fetchPromptInfo.question) && /offline/i.test(px.fetchPromptInfo.widgetNote),
    `widget fetch consent wording missing or leaked origin: ${JSON.stringify(px.fetchPromptInfo)}`);
  must(px.fetchAfterNotNow && px.fetchAfterNotNow.ok === false && px.fetchAfterNotNow.error === -2,
    `fetch succeeded after Not now: ${JSON.stringify(px.fetchAfterNotNow)}`);
  must(px.consentDialogInfo && px.consentDialogInfo.isWidgetAttr === "true" && /interactive widget/i.test(px.consentDialogInfo.heading)
    && /isolated frame/i.test(px.consentDialogInfo.note) && /256 KiB/.test(px.consentDialogInfo.storageHint)
    && /stays offline/i.test(px.consentDialogInfo.fetchHint) && !/https?:\/\//.test(px.consentDialogInfo.fetchHint),
    `buildConsentDialog widget wording: ${JSON.stringify(px.consentDialogInfo)}`);
  must(px.fetchGranted && px.fetchGranted.ok === true && px.fetchGranted.status === 200
    && JSON.parse(px.fetchGranted.body).special === "Oat cortado"
    && Array.isArray(px.fetchGranted.headers) && !px.fetchGranted.headers.some(([k]) => k === "x-secret"),
    `granted host-proxied fetch failed or leaked unsafe header: ${JSON.stringify(px.fetchGranted)}`);
  must(px.fetchUnrequested && px.fetchUnrequested.ok === false && px.fetchUnrequested.error === -2,
    `unrequested origin was not refused: ${JSON.stringify(px.fetchUnrequested)}`);
  must(px.fetchAfterWithdraw && px.fetchAfterWithdraw.ok === false && px.fetchAfterWithdraw.error === -2,
    `fetch succeeded after withdraw: ${JSON.stringify(px.fetchAfterWithdraw)}`);
  const menuHits = (px.http || []).filter((p) => p === "/widget-api/menu").length;
  const directHits = (px.http || []).filter((p) => p === "/widget-api/direct-leak").length;
  must(menuHits === 1 && directHits === 0, `outside server saw ${menuHits} proxied menu hit(s) and ${directHits} direct leak hit(s): ${JSON.stringify(px.http)}`);
  must(px.apiHeaders && px.apiHeaders.length === 1 && px.apiHeaders[0].cookie === null && px.apiHeaders[0].auth === null,
    `host proxy sent credentials: ${JSON.stringify(px.apiHeaders)}`);
});

await check("declare-proxy-storage-data", "Host-proxied data.read and storage.local enforce grants, widget consent wording, 256 KiB quota, placement isolation, postToHost bridge, and rate limits", () => {
  must(px.dataHas && px.dataHas.ok === true && px.dataHas.value === true, `data.has failed: ${JSON.stringify(px.dataHas)}`);
  must(px.dataGet && px.dataGet.ok === true && px.dataGet.value === "East Counter", `data.get failed: ${JSON.stringify(px.dataGet)}`);
  must(px.dataMiss && px.dataMiss.ok === false && px.dataMiss.error === -4, `missing data.get: ${JSON.stringify(px.dataMiss)}`);
  must(px.dataDenied && px.dataDenied.ok === false && px.dataDenied.error === -2, `data.get without grant: ${JSON.stringify(px.dataDenied)}`);
  must(px.storageBeforeGrant && px.storageBeforeGrant.ok === false && px.storageBeforeGrant.error === -2,
    `ungranted storage.set was not refused (-2): ${JSON.stringify(px.storageBeforeGrant)}`);
  must(px.storagePromptInfo && px.storagePromptInfo.isWidgetAttr === "true" && /widget/i.test(px.storagePromptInfo.question) && /local data/i.test(px.storagePromptInfo.question)
    && /256 KiB/.test(px.storagePromptInfo.widgetNote),
    `widget storage consent wording: ${JSON.stringify(px.storagePromptInfo)}`);
  must(px.storageSet && px.storageSet.ok === true && px.storageGet && px.storageGet.ok === true && px.storageGet.value === "oat",
    `granted storage.set/get failed: ${JSON.stringify({ set: px.storageSet, get: px.storageGet })}`);
  must(px.storageViaPost && px.storageViaPost.ok === true && px.storageViaPost.value === "oat",
    `postToHost ue.hostCall bridge failed: ${JSON.stringify(px.storageViaPost)}`);
  must(px.storageOverQuota && px.storageOverQuota.ok === false && px.storageOverQuota.error === -5
    && px.storageStillIntact && px.storageStillIntact.ok === true && px.storageStillIntact.value === "oat",
    `storage quota (> 256 KiB) was not enforced cleanly: ${JSON.stringify({ over: px.storageOverQuota, intact: px.storageStillIntact })}`);
  must(px.isolatedGet && px.isolatedGet.ok === false && px.isolatedGet.error === -4,
    `second placement read first placement's storage: ${JSON.stringify(px.isolatedGet)}`);
  must(px.storageDel && px.storageDel.ok === true && px.storageAfterDel && px.storageAfterDel.ok === false && px.storageAfterDel.error === -4,
    `storage.delete failed: ${JSON.stringify({ del: px.storageDel, after: px.storageAfterDel })}`);
  must(px.burst && px.burst.ok === px.limit && px.burst.over === 25 - px.limit,
    `hostCall rate limit failed (limit ${px.limit}): ${JSON.stringify(px.burst)}`);
});

await check("declare-shared-runtime", "Two real widgets share one host-pinned Declare v0.7.1 runtime (< 50 KB each), dual-hash CSP locks both scripts, and unknown runtime or tampered program is refused", () => {
  must(!ps.error && ps.guards && ps.guards.bytes, `shared runtime tab data missing: ${JSON.stringify(ps)}`);
  const { coffeeShared, pollShared, hostRuntime } = ps.guards.bytes;
  must(coffeeShared > 0 && coffeeShared < SHARED_BUDGET_BYTES && pollShared > 0 && pollShared < SHARED_BUDGET_BYTES,
    `shared-runtime widget exceeds 50 KB budget: coffee=${coffeeShared} B, room-poll=${pollShared} B (budget ${SHARED_BUDGET_BYTES} B, host runtime ${hostRuntime} B)`);
  must(ps.coffeeReady && ps.coffeeReady.ok === true && ps.pollReady && ps.pollReady.ok === true,
    `both shared-runtime widgets did not boot cleanly: ${JSON.stringify({ coffee: ps.coffeeReady, poll: ps.pollReady })}`);
  must(ps.pollBeforeClick && /Room poll/.test(ps.pollBeforeClick.text) && /3 yes, 1 later/.test(ps.pollBeforeClick.text),
    `second shared-runtime widget initial render: ${JSON.stringify(ps.pollBeforeClick)}`);
  must(ps.pollAfterClick && /4 yes, 1 later/.test(ps.pollAfterClick.text) && ps.pollPosts && ps.pollPosts.posts >= 1,
    `second shared-runtime widget interaction failed: ${JSON.stringify({ after: ps.pollAfterClick, posts: ps.pollPosts })}`);
  // Host-pinned runtime fetched once across both widgets.
  const runtimeHitsCoffee = (ps.requests.afterCoffee || []).filter((p) => p === HOST_RUNTIME_PATH).length;
  const runtimeHitsPoll = (ps.requests.afterPoll || []).filter((p) => p === HOST_RUNTIME_PATH).length;
  must(runtimeHitsCoffee === 1 && runtimeHitsPoll === 0,
    `host-pinned runtime was fetched ${runtimeHitsCoffee} time(s) on first widget and ${runtimeHitsPoll} time(s) on second widget`);
  // Frame CSP carries default-src 'none', connect-src 'none', zero unsafe-inline in script-src, and BOTH exact SHA-256 hashes.
  const csp = (ps.pollBeforeClick && ps.pollBeforeClick.csp) || "";
  const scriptSrc = (/script-src\s+([^;]+)/.exec(csp) || [])[1] || "";
  must(csp.includes("default-src 'none'") && csp.includes("connect-src 'none'") && !scriptSrc.includes("unsafe-inline")
    && scriptSrc.includes(`'${ps.guards.runtimeIntegrity}'`) && scriptSrc.includes(`'${ps.guards.pollIntegrity}'`),
    `shared-runtime frame CSP missing dual hashes or lockdown: ${JSON.stringify(csp)}`);
  must(ps.guards.unknownRuntime && ps.guards.unknownRuntime.ok === false && ps.guards.unknownRuntime.stage === "declaration" && !ps.guards.unknownRuntime.set,
    `unknown runtime was not refused before frame creation: ${JSON.stringify(ps.guards.unknownRuntime)}`);
  must(ps.guards.tamperedLoader && ps.guards.tamperedLoader.ok === false && ps.guards.tamperedLoader.stage === "integrity" && !ps.guards.tamperedLoader.set,
    `tampered shared-runtime program was not refused by loader: ${JSON.stringify(ps.guards.tamperedLoader)}`);
  must(ps.guards.tamperedFrame && ps.guards.tamperedFrame.ready === null && ps.guards.tamperedFrame.posts.length === 0,
    `tampered shared-runtime program ran in frame: ${JSON.stringify(ps.guards.tamperedFrame)}`);
});

const DECLARE_FILE = "web/wow-extension-declare.mjs";
const MOUNT_FILE = "web/wow-extension-mount.mjs";
const PANEL_FILE = "web/wow-extension-panel.mjs";
const CARD_FILE = "web/wow-extension-world-panel.mjs";
const INPUT_FILE = "web/wow-extension-pointer.mjs";
const ADAPTER_FILE = "web/wow-extension-manifest-adapter.mjs";
const PRESENTATION_FILE = "web/three-wow-presentation.mjs";
const SHARING_FILE = "web/wow-extension-sharing.mjs";
await finish({ checkFile: "src/wow-extension-declare-browser-check.mjs", parallelPortEnv: "OSL_UE_DECLARE_BROWSER_PORT", faults: [
  { statement: "declare-quiet-discovery", name: "the mount fetches each widget's module at world load, before selection", expect: /fetched before the visitor selected its glance/,
    edits: [{ file: MOUNT_FILE, find: "    record.status = \"not-started\";\n    record.selectable = true;\n",
      replace: "    void Promise.resolve(fetchModule(resolveAssetUri(effective.module.url, record.carrier ? record.carrier.manifest_url : worldUrl))).catch(() => {});\n    record.status = \"not-started\";\n    record.selectable = true;\n" }] },
  { statement: "declare-withdrawn", name: "the mount ignores the place's withdrawn list", expect: /the withdrawn widget was not refused at stage status/,
    edits: [{ file: MOUNT_FILE, find: "      if (WITHDRAWN_STATUSES.includes(status.revocationStatus)) return refuse(record, \"status\",", replace: "      if (false) return refuse(record, \"status\"," }] },
  { statement: "declare-screen-reader", name: "the widget's frame is hidden from assistive technology", expect: /the screen reader cannot reach the widget/,
    edits: [{ file: DECLARE_FILE, find: "  frame.setAttribute(\"data-testid\", \"ue-declare-frame\");\n", replace: "  frame.setAttribute(\"data-testid\", \"ue-declare-frame\");\n  frame.setAttribute(\"aria-hidden\", \"true\");\n" }] },
  { statement: "declare-screen-reader", name: "the bridge sends no change note when the DOM renderer's elements change", expect: /not painted again after the screen reader's press/,
    edits: [{ file: DECLARE_FILE, find: "        if (!host.querySelector(\"canvas\")) new MutationObserver(mark)", replace: "        if (false) new MutationObserver(mark)" }] },
  { statement: "declare-screen-reader", name: "the bridge takes a snapshot of a canvas only", expect: /the widget's picture for the world card/,
    edits: [{ file: DECLARE_FILE, find: ": canvas ? null : domPicture();", replace: ": null;" }] },
  { statement: "declare-screen-reader", name: "the bridge's click carries no pointer detail (taken twice: also as a screen reader's press)", expect: /the host's select on Yes on the world card/,
    edits: [{ file: DECLARE_FILE, find: "button: 0, detail: 1 }));", replace: "button: 0 }));" }] },
  { statement: "declare-wrong-integrity", name: "the loader does not compare the module's digest with module.integrity", expect: /a module under the wrong integrity/,
    edits: [{ file: DECLARE_FILE, find: "  if (actual !== integrity) return refuse(", replace: "  if (false) return refuse(" }] },
  { statement: "declare-tampered-blocked", name: "the frame document carries no content policy", expect: /the tampered module ran/,
    edits: [{ file: DECLARE_FILE, find: "<meta http-equiv=\"Content-Security-Policy\" content=\"${await declarePolicy(integrity)}\">", replace: "" }] },
  { statement: "declare-post-rate", name: "the loader keeps every post", expect: /posts over the rate: 30 kept, 0 dropped/,
    edits: [{ file: DECLARE_FILE, find: "    if (times.length >= POSTS_PER_SECOND) {", replace: "    if (false) {" }] },
  { statement: "declare-not-packed", name: "the loader takes any module text", expect: /a module that is not packed/,
    edits: [{ file: DECLARE_FILE, find: "  if (!isPackedDeclare(script)) return refuse(", replace: "  if (false) return refuse(" }] },
  { statement: "declare-world-drag", name: "the card drops pointer moves while pressed", expect: /a drag back and forth on the switch/,
    edits: [{ file: CARD_FILE, find: "        if (pressing) { lastPoint = heldPoint(uv); return running.pointer(\"move\", lastPoint[0], lastPoint[1]); }", replace: "        if (pressing) return false;" }] },
  { statement: "declare-host-keys", name: "the bridge does not type keys into the widget's text field", expect: /the bridge did not type/,
    edits: [{ file: DECLARE_FILE, find: "(target.tagName === \"INPUT\" || target.tagName === \"TEXTAREA\")) edit(target, key, init);", replace: "(target.tagName === \"INPUT\" || target.tagName === \"TEXTAREA\")) void 0;" }] },
  { statement: "declare-host-keys", name: "the card input lets the keys reach the page too", expect: /the page moved the camera while keys went to the card/,
    edits: [{ file: INPUT_FILE, find: "    stop(event);\n    if (event.key === \"Escape\")", replace: "    if (event.key === \"Escape\")" }] },
  { statement: "declare-world-type", name: "the frame does not hand Escape back to the host", expect: /Escape did not give the keyboard back/,
    edits: [{ file: DECLARE_FILE, find: "  addEventListener(\"keydown\", (e) => { if (e.isTrusted && e.key === \"Escape\") send({ type: \"escape\" }); }, true);\n", replace: "" }] },
  { statement: "declare-world-wheel", name: "the card input leaves the wheel to the camera", expect: /the wheel on the engaged card/,
    edits: [{ file: INPUT_FILE, find: "  function wheel(event) {\n    if (!card.engaged()) return;", replace: "  function wheel(event) {\n    return;" }] },
  { statement: "declare-repaint-on-change", name: "the card is painted on a timer again", expect: /the card was painted while nothing changed/,
    edits: [{ file: CARD_FILE, find: "    if (declare) counts.declarePaints += 1;", replace: "    if (declare) { counts.declarePaints += 1; changed = true; later(250); }" }] },
  { statement: "declare-repaint-on-change", name: "the bridge sends no change notes", expect: /a change was not painted/,
    edits: [{ file: DECLARE_FILE, find: "const flush = () => { checking = 0; if (dirty) { dirty = false; note(); } };", replace: "const flush = () => { checking = 0; dirty = false; };" }] },
  { statement: "declare-full-size", name: "a new size makes the widget's frame again", expect: /the widget was reloaded/,
    edits: [{ file: DECLARE_FILE, find: "      if (had && had.declare === declare) { if (size) had.resize(size); return had; }", replace: "      if (had && had.declare === declare && !size) return had;" }] },
  { statement: "declare-full-size", name: "the bridge does not resize the widget's box", expect: /the widget did not take the full size/,
    edits: [{ file: DECLARE_FILE, find: "      host.style.width = side(m.width) + \"px\";\n      host.style.height = side(m.height) + \"px\";\n", replace: "" }] },
  { statement: "declare-full-size", name: "the world card stays at the card size", expect: /the world card at the full size is 320 by 200/,
    edits: [{ file: CARD_FILE, find: "      const now = running && typeof running.size === \"function\" ? running.size() : WORLD_CARD;", replace: "      const now = WORLD_CARD;" }] },
  { statement: "declare-full-size", name: "the world card maps a uv by the card's size at any size", expect: /the click on Yes on the full-size world card/,
    edits: [{ file: CARD_FILE, find: "  const declarePoint = (uv) => pointOnCard(uv, drawn.layout, drawn.controls);", replace: "  const declarePoint = (uv) => pointOnCard(uv, WORLD_CARD, drawn.controls);" }] },
  { statement: "declare-full-size", name: "the page panel hides its Back control for a Declare widget", expect: /the host's Back or Open control at the full size/,
    edits: [{ file: PANEL_FILE, find: "      back.style.display = current.size === \"full\" ? \"\" : \"none\";\n      open.style.display", replace: "      back.style.display = \"none\";\n      open.style.display" }] },
  { statement: "declare-no-navigation", name: "the widget runs straight in the host's frame, with no wrapper whose policy refuses its navigation", expect: /a widget navigated its frame out/,
    edits: [
      { file: DECLARE_FILE, find: "  return head + `<iframe sandbox=\"allow-scripts\" title=\"Extension widget\"", replace: "  return widget; void `<iframe sandbox=\"allow-scripts\" title=\"Extension widget\"" },
      { file: DECLARE_FILE, find: "  const hostWindow = parent.parent;", replace: "  const hostWindow = parent;" },
      { file: DECLARE_FILE, find: "  const widgetWindow = () => {\n    try {\n      const outer = frame.contentWindow;\n      return outer && outer.length > 0 ? outer[0] || null : null;\n    } catch {\n      return null;\n    }\n  };", replace: "  const widgetWindow = () => frame.contentWindow;" },
    ] },
  { statement: "declare-no-webrtc", name: "the bridge leaves the RTC globals to the widget", expect: /UDP packet\(s\) to the stand-in STUN server/,
    edits: [{ file: DECLARE_FILE, find: "  for (const name of Object.getOwnPropertyNames(globalThis)) if (/^(webkit)?RTC/.test(name))", replace: "  if (false) for (const name of [])" }] },
  { statement: "declare-no-webrtc", name: "the frame's policy does not require Trusted Types (a child frame from a string gets fresh RTC globals)", expect: /UDP packet\(s\) to the stand-in STUN server \(child frames that ran: \["rtc-child/,
    edits: [{ file: DECLARE_FILE, find: "; require-trusted-types-for 'script'; trusted-types default", replace: "" }] },
  { statement: "declare-move-rate", name: "the frame hands on every pointer move", expect: /pointer moves over the rate/,
    edits: [{ file: DECLARE_FILE, find: "      if (wait <= 0) sendMove();\n      else if (!moveTimer) moveTimer = View.setTimeout(sendMove, wait);", replace: "      sendMove();" }] },
  { statement: "declare-host-away", name: "the host counts its own time away (a busy page) as the widget's silence", expect: /a healthy widget was ended because the host page itself was busy/,
    edits: [{ file: DECLARE_FILE, find: "    if (lastTick !== null && now - lastTick <= HOST_AWAY_MS) silentMs += now - lastTick;", replace: "    if (lastTick !== null) silentMs += now - lastTick;" }] },
  { statement: "declare-host-away", name: "the bridge does not answer the host's pings", expect: /the room poll's heartbeat in the first browser/,
    edits: [{ file: DECLARE_FILE, find: "    if (m.type === \"ping\") send({ type: \"pong\", id: Number(m.id) || 0 });\n    else if", replace: "    if" }] },
  { statement: "declare-loop-ended", name: "the host never ends a silent widget", expect: /the stuck widget was not ended/,
    edits: [{ file: DECLARE_FILE, find: "    if (silentMs >= (answered ? DECLARE_STALL_MS : DECLARE_START_MS)) {", replace: "    if (false) {" }] },
  { statement: "declare-loop-ended", name: "ending a widget leaves its frame in the page", expect: /the stuck widget's frame was not removed/,
    edits: [{ file: DECLARE_FILE, find: "    frame.removeAttribute(\"srcdoc\");\n    frame.remove();\n", replace: "" }] },
  { statement: "declare-loop-ended", name: "the mount does not tell the glance when an extension stops running", expect: /mark in the world was not drawn again/,
    edits: [{ file: MOUNT_FILE, find: "      if (ended !== record.ended) {", replace: "      if (false) {" }] },
  { statement: "declare-loop-extension", name: "the loader leaves an ended widget's panels open", expect: /the ended widget's panels were not closed/,
    edits: [{ file: DECLARE_FILE, find: "    if (typeof panel === \"function\") for (const size of [\"full\", \"card\"]) panel({ kind: \"panel-close\", size });\n  };", replace: "  };" }] },
  { statement: "declare-loop-extension", name: "the loader keeps an ended widget's extension running", expect: /the extension still runs after its widget was ended/,
    edits: [{ file: DECLARE_FILE, find: "    extension.running = false;\n    extension.budgetExceeded = true;\n", replace: "" }] },
  { statement: "declare-loop-extension", name: "a widget ended over its budget can be opened again", expect: /the ended widget was started again/,
    edits: [{ file: DECLARE_FILE, find: "      if (endedWidgets.has(declare)) return endedWidgets.get(declare);\n", replace: "" }] },
  { statement: "declare-start-budget", name: "the host counts silence only after a first answer", expect: /the widget that never answered was not ended/,
    edits: [{ file: DECLARE_FILE, find: "    if (lastTick !== null && now - lastTick <= HOST_AWAY_MS) silentMs += now - lastTick;", replace: "    if (answered && lastTick !== null && now - lastTick <= HOST_AWAY_MS) silentMs += now - lastTick;" }] },
  { statement: "declare-surfaces-shown", name: "the world card shows only the card, not the extension's own surfaces", expect: /the extension's own surfaces were not shown/,
    edits: [{ file: CARD_FILE, find: "    writeExtras(key, painted);\n", replace: "" }] },
  { statement: "declare-surfaces-shown", name: "the extension's own surfaces are never painted", expect: /picture is not the card's/,
    edits: [{ file: CARD_FILE, find: "      extra.surface.write(painted.pixels);\n", replace: "" }] },
  { statement: "declare-surface-viewer", name: "a viewer's surface is attached to the carrying node", expect: /the wrist did not stay in front of the viewer/,
    edits: [{ file: CARD_FILE, find: "attach: viewer ? anchor.ref : carrierOf(key)", replace: "attach: carrierOf(key)" }] },
  { statement: "declare-surface-viewer", name: "the application never hands the mount the viewer's pose", expect: /the wrist did not stay in front of the viewer/,
    edits: [{ file: PRESENTATION_FILE, find: "          extensions.placeViewer({ translation: at.toArray(), rotation: turn.toArray(), scale: [1, 1, 1] });\n", replace: "" }] },
  { statement: "declare-surface-click", name: "the card input picks the card's surface only", expect: /did not reach the widget as pointer input/,
    edits: [{ file: INPUT_FILE, find: "  const idsOf = (shown) => shown.ids || [shown.id];", replace: "  const idsOf = (shown) => [shown.id];" }] },
  { statement: "declare-surface-close", name: "closing the card leaves the extension's own surfaces", expect: /left after close/,
    edits: [{ file: CARD_FILE, find: "    surface = null;\n    dropExtras();\n", replace: "    surface = null;\n" }] },
  { statement: "declare-surface-limits", name: "the carrier reader does not check surfaces", expect: /lists past the limits that were accepted/,
    edits: [{ file: ADAPTER_FILE, find: "  const asked = checkSurfaces(surfaces);\n  if (!asked.ok) return fail(asked.detail);\n", replace: "  const asked = { ok: true, surfaces: Array.isArray(surfaces) ? surfaces : [] };\n" }] },
  { statement: "declare-surface-limits", name: "a viewer's surface may cover the view", expect: /accepted: \["viewer-covers-view"\]/,
    edits: [{ file: ADAPTER_FILE, find: " || width > L.viewerSpan * distance) return bad(", replace: ") return bad(" }] },
  { statement: "declare-paired-coffee", name: "the mount drops ui.widget-push events instead of pushing to the paired widget", expect: /queue count did not update via WASM ui\.widget-push/,
    edits: [{ file: MOUNT_FILE, find: "if (event && event.kind === \"widget-push\") uiExt.push(event.topic, event.payload);", replace: "if (event && event.kind === \"widget-push\") void 0;" }] },
  { statement: "declare-paired-coffee", name: "the mount does not forward postToHost messages to the paired WASM Notify", expect: /queue count did not update via WASM ui\.widget-push|WASM did not receive widget Notify event/,
    edits: [{ file: MOUNT_FILE, find: "void wasmExt.notify(args.attachment.index, { type: \"widget\", attachment: args.attachment.index, topic, payload });", replace: "void 0;" }] },
  { statement: "declare-proxy-fetch", name: "the widget host proxy skips origin grant checks on network.fetch", expect: /ungranted origin fetch was not refused/,
    edits: [{ file: DECLARE_FILE, find: "if (!activeGrant.has(token)) return recordRefusal(token, \"network.fetch\", -2);", replace: "if (false) return recordRefusal(token, \"network.fetch\", -2);" }] },
  { statement: "declare-proxy-fetch", name: "the widget frame policy omits connect-src none", expect: /frame CSP missing network lockdown/,
    edits: [{ file: DECLARE_FILE, find: "return `default-src 'none'; connect-src 'none'; script-src", replace: "return `default-src 'none'; script-src" }] },
  { statement: "declare-proxy-fetch", name: "widget-specific consent wording falls back to generic extension wording", expect: /widget fetch consent wording missing/,
    edits: [{ file: SHARING_FILE, find: "const questionText = isWidget", replace: "const questionText = false" }] },
  { statement: "declare-proxy-storage-data", name: "the widget host proxy skips grant check on ue.storage.local", expect: /ungranted storage\.set was not refused/,
    edits: [{ file: DECLARE_FILE, find: "if (!activeGrant.has(\"ue.storage.local\")) return recordRefusal(\"ue.storage.local\", method, -2);", replace: "if (false) return recordRefusal(\"ue.storage.local\", method, -2);" }] },
  { statement: "declare-proxy-storage-data", name: "the widget host proxy removes the 256 KiB storage quota", expect: /storage quota \(> 256 KiB\) was not enforced/,
    edits: [{ file: DECLARE_FILE, find: "if (nextSize > WIDGET_STORAGE_QUOTA_BYTES) return { ok: false, error: -5 };", replace: "if (false) return { ok: false, error: -5 };" }] },
  { statement: "declare-shared-runtime", name: "the loader accepts an unknown host-pinned runtime name", expect: /unknown runtime was not refused/,
    edits: [{ file: DECLARE_FILE, find: "export const isKnownDeclareRuntime = (name) => typeof name === \"string\" && Object.hasOwn(DECLARE_HOST_RUNTIMES, name);", replace: "export const isKnownDeclareRuntime = () => true;" }] },
  { statement: "declare-shared-runtime", name: "the frame CSP drops the shared host-pinned runtime hash", expect: /shared-runtime frame CSP missing dual hashes|both shared-runtime widgets did not boot/,
    edits: [{ file: DECLARE_FILE, find: "...(runtimeIntegrity ? [`'${runtimeIntegrity}'`] : [])", replace: "...[]" }] },
] });
