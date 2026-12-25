// Extensions in a Web of Worlds world, in a web page: the test world (src/fixtures/extension-host/world/) is built with
// buildWowScene, drawn with Three.js, and mounted with mountWowExtensions, each extension in its own module Web Worker.
// One check per case, read from the page's console as each case ends.
//
// One Chrome for Testing (headless, puppeteer-core) and one in-process static server on 127.0.0.1. The server answers
// on OSL_UE_MOUNT_BROWSER_PORT (default 18351) and on a second, free port, the second origin of the cross-origin case.
// It serves the Lab page's routes (web/ at the root, /vendor/scene-core/, /vendor-three-examples/), the extension host
// at /vendor/extension-host/ and the fixtures at /fixtures/extension-host/. The browser and the server are always
// closed, including on failure.
//
// The Step 5a cases mount extension-world-5a.json five times with the page's localStorage (see the page script). Their
// network requests go to the check's test server (fixtures/extension-host/net-server.mjs) on another free port, with
// CORS headers for the page's origin; the server puts that origin in place of the world file's 127.0.0.1:18353.
//
// One case mounts a node that declares its extension through a signed carrier manifest
// (`webofworlds_extension.universal_extension_manifests`); the check signs the carrier (fixtures/extension-host/carrier.mjs)
// and serves it at /__ue-carrier/box-carrier.json. Another (manifest-signed-by) requests a prompted token and reads the
// "Signed by" line of its consent dialog.
//
// Lazy start (quiet discovery, Lab packet QD-1): a mount pass starts nothing at world load; every case that runs an
// extension selects it first (selectAll, as a visitor's click on each glance would).
//
// One case (panel-card-shown) mounts the panel test world (extension-world-panel.json, ue:host@0.3.0) with this page's
// document and draws its panel board with renderPanelHost: selecting coffee-stand shows its card in the host frame.
//
// One case moves a node through the host's node list: no test module calls node-set-transform, so the check page
// gives the mount the node fields a node-set-transform leaves (position, rotation, scale) for the Box node.
import { createHash } from "node:crypto";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { nodeChecks } from "../tools/behavior/node-checks.mjs";
import { missingSandbox, runWith } from "../tools/check-needs.mjs";
import { findBrowser } from "../tools/find-browser.mjs";
import { startNetServer } from "./fixtures/extension-host/net-server.mjs";
import { sleep, startServers, stopBrowser, stopServer } from "./fixtures/extension-host/check-server.mjs";
import { carrierManifest, newCarrierKey } from "./fixtures/extension-host/carrier.mjs";
import { UE_TEST_MODULES } from "./fixtures/extension-host/test-modules.mjs";
import { integrityOf } from "../runtime/extension-host/extension-host.mjs";

const { check, finish } = nodeChecks("wow-extension-mount-browser");
runWith(await missingSandbox());
const PORT = Number(process.env.OSL_UE_MOUNT_BROWSER_PORT) || 18351;
const PAGE = "/__ue-mount-check.html";
const RESULT_MARK = "ue-mount-case ";
const DONE_MARK = "ue-mount-done";
const STALL_MS = 30000;
const TOTAL_MS = 150000;
// Headless screenshots of the consent dialog and the Extensions panel, when OSL_UE_MOUNT_SHOT_DIR names a folder.
const SHOT_DIR = process.env.OSL_UE_MOUNT_SHOT_DIR || "";
const oneLine = (error) => String((error && error.message) || error).replace(/\s+/g, " ").trim();

const PAGE_HTML = `<!doctype html>
<html><head><meta charset="utf-8"><title>Extension mount check</title>
<script type="importmap">{"imports":{"three":"/vendor/scene-core/vendor/three/three.module.js","#scene-description":"/vendor/scene-core/scene-description.mjs","#universal-manifest":"/vendor/universal-manifest/universal-manifest.mjs","#um-lab-evaluator":"/vendor/universal-manifest/lab-evaluator.mjs","#um-status":"/vendor/universal-manifest/umstatus.mjs","#um-qd":"/vendor/universal-manifest/umqd.mjs","#um-qdsdk":"/vendor/universal-manifest/qdsdk.mjs"}}</script>
</head><body style="margin:0;background:#0b1020"><script type="module" src="/__ue-mount-check.mjs"></script></body></html>
`;

// The page. Workers are counted by wrapping Worker before the host is imported.
const PAGE_SCRIPT = `
const RESULT = ${JSON.stringify(RESULT_MARK)}, DONE = ${JSON.stringify(DONE_MARK)};
const results = [];
const oneLine = (error) => String((error && error.message) || error).replace(/\\s+/g, " ").trim();
const report = (id, ok, detail) => {
  const result = { id, ok, detail: String(detail || "") };
  results.push(result);
  console.log(RESULT + JSON.stringify(result));
};
const run = async (id, fn) => { try { await fn(); report(id, true, ""); } catch (error) { report(id, false, oneLine(error)); } };
const assert = (value, message) => { if (!value) throw new Error(message); };
const sleep = (ms) => new Promise((done) => setTimeout(done, ms));

const live = new Set();
const NativeWorker = globalThis.Worker;
globalThis.Worker = class CountedWorker extends NativeWorker {
  constructor(url, options) { super(url, options); live.add(this); }
  terminate() { live.delete(this); return super.terminate(); }
};

const THREE = await import("three");
const { buildWowScene } = await import("/wow-scene.mjs");
const { mountWowExtensions } = await import("/wow-extension-mount.mjs");
const { loadExtension } = await import("/vendor/extension-host/extension-host.mjs");

const WORLD_PATH = "/fixtures/extension-host/world/extension-world.json";
const second = new URLSearchParams(location.search).get("second");
const worldUrl = new URL(WORLD_PATH, location.href).href;
const built = buildWowScene(await (await fetch(worldUrl)).json(), THREE, { source: "ue-mount-check", width: 480, height: 320 });

let frames = 0, drawing = true, renderer = null, rendererError = null, view = built;
try {
  renderer = new THREE.WebGLRenderer({ antialias: false });
  renderer.setSize(480, 320);
  document.body.append(renderer.domElement);
} catch (error) { rendererError = oneLine(error); }
const draw = () => {
  if (!drawing) return;
  if (renderer) { renderer.render(view.scene, view.camera); frames += 1; }
  requestAnimationFrame(draw);
};
requestAnimationFrame(draw);

// Each load is recorded with its node's label, the grant it was given and the extension it gave back.
const labels = new WeakMap();
const learn = (scene) => { for (const node of scene.extension_nodes) for (const v of node.validations) if (v.ok) labels.set(v.effective, node.label); };
learn(built);
const calls = [];
const moved = new Map();
const wrapped = async (args) => {
  const extension = await loadExtension(args);
  const label = labels.get(args.declaration) || "?";
  calls.push({ label, grant: [...(args.grant || [])], extension });
  if (label !== "ue-box") return extension;
  return new Proxy(extension, {
    get(target, key) {
      if (key === "nodes") return target.nodes.map((node) => (moved.has(node.composed) ? { ...node, ...moved.get(node.composed) } : node));
      const value = Reflect.get(target, key);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
};
const fetched = [];
const countingFetch = (url, init) => { fetched.push(String(url)); return fetch(url, init); };
const loadGltf = async (url) => {
  const response = await fetch(url);
  if (!response.ok) throw new Error("HTTP " + response.status + " for " + url);
  throw new Error("the check page loads no glTF");
};

const groupOf = (scene, label) => scene.extension_nodes.find((node) => node.label === label).group;
const findUnder = (root, test) => { let hit = null; root.traverse((object) => { if (!hit && test(object)) hit = object; }); return hit; };
const countUnder = (root, test) => { let n = 0; root.traverse((object) => { if (test(object)) n += 1; }); return n; };
const round = (values) => values.map((v) => Math.round(v * 1e4) / 1e4);
const worldPos = (object) => { object.updateWorldMatrix(true, false); return round(object.getWorldPosition(new THREE.Vector3()).toArray()); };
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
// Selects every extension of a mount pass that waits for selection, as clicks on their glances would.
const selectAll = (result) => Promise.all(result.records.map((record) => result.select(record)));

let mounted = null, mountError = null;
try {
  mounted = await mountWowExtensions(built.extension_nodes, THREE, { loadExtension: wrapped, worldUrl, pageOrigin: location.origin, loadGltf, fetch: countingFetch });
  await selectAll(mounted);
} catch (error) { mountError = oneLine(error); }
const mustMount = () => assert(mounted && !mountError, "the mount pass threw: " + mountError);
const recordOf = (label) => mounted.records.find((record) => record.label === label);

await run("ext-mount-rp1", async () => {
  mustMount();
  const stool = findUnder(groupOf(built, "rp1-stool"), (o) => o.name === "ue-node:Stool");
  assert(stool, "no ue-node:Stool under the rp1-stool node group (" + JSON.stringify(recordOf("rp1-stool") && { status: recordOf("rp1-stool").status, stage: recordOf("rp1-stool").stage, error: recordOf("rp1-stool").error }) + ")");
  assert(stool.userData.reference === "assets/Stool.glb", "the Stool's reference is " + stool.userData.reference);
});

await run("ext-mount-ue-core", async () => {
  mustMount();
  const group = groupOf(built, "ue-box");
  const box = findUnder(group, (o) => o.name === "ue-node:Box");
  assert(box, "no ue-node:Box under the ue-box node group");
  const at = worldPos(box), node = worldPos(group);
  assert(same(at, node), "the Box is at " + JSON.stringify(at) + ", the ue-box node at " + JSON.stringify(node));
  assert(same(node, [-1.5, 0.5, -1]), "the ue-box node is not at its composed position: " + JSON.stringify(node));
});

await run("ext-integrity-visible", async () => {
  mustMount();
  const record = recordOf("bad-hash");
  assert(record && record.status === "refused" && record.stage === "integrity", "bad-hash was not refused at integrity: " + JSON.stringify(record && { status: record.status, stage: record.stage }));
  const call = calls.find((item) => item.label === "bad-hash");
  assert(call && call.extension.sandbox === null, "bad-hash started a worker");
  const marker = findUnder(groupOf(built, "bad-hash"), (o) => o.userData && o.userData.ueStage === "integrity");
  assert(marker && /^ue-refused:integrity:bad-hash/.test(marker.name), "no marker labeled integrity under bad-hash: " + (marker && marker.name));
});

await run("ext-consent-pending", async () => {
  mustMount();
  const record = recordOf("wants-panel");
  assert(record && record.status === "mounted", "wants-panel did not run: " + JSON.stringify(record && { status: record.status, stage: record.stage, error: record.error }));
  assert(findUnder(groupOf(built, "wants-panel"), (o) => o.name === "ue-node:Box"), "wants-panel made no box");
  const call = calls.find((item) => item.label === "wants-panel");
  assert(call.grant.includes("ue.ui.panel"), "ue.ui.panel, a host policy token, was not granted: " + JSON.stringify(call.grant));
  assert(!call.grant.includes("ue.input.pointer"), "ue.input.pointer was granted: " + JSON.stringify(call.grant));
  const pending = mounted.needs_consent.find((item) => item.label === "wants-panel");
  assert(pending && pending.tokens.includes("ue.input.pointer") && !pending.tokens.includes("ue.ui.panel"), "the mount summary does not list wants-panel as needing consent for ue.input.pointer alone: " + JSON.stringify(pending));
  const listed = built.render_summary.extensions.needs_consent.find((item) => item.label === "wants-panel");
  assert(listed && listed.tokens.includes("ue.input.pointer") && /needs consent/.test(listed.note), "render_summary.extensions does not list wants-panel as needing consent");
});

await run("ext-transform-follows", async () => {
  mustMount();
  const box = findUnder(groupOf(built, "ue-box"), (o) => o.name === "ue-node:Box");
  assert(box, "no ue-node:Box under the ue-box node group");
  moved.set(box.userData.composed, { position: [0.25, 1.75, 0], rotation: [0, 0, 0, 1], scale: [1, 1, 1] });
  await sleep(500);
  assert(same(round(box.position.toArray()), [0.25, 1.75, 0]), "the object did not move after node-set-transform: it is at " + JSON.stringify(round(box.position.toArray())));
});

await run("ext-world-survives", async () => {
  mustMount();
  const record = recordOf("runaway");
  assert(record && record.status === "failed" && record.stage === "init", "runaway was not shown as failed at init: " + JSON.stringify(record && { status: record.status, stage: record.stage }));
  assert(findUnder(groupOf(built, "runaway"), (o) => o.userData && o.userData.ueStage === "init"), "no marker labeled init under runaway");
  assert(findUnder(built.scene, (o) => o.name === "ue-node:Stool") && findUnder(built.scene, (o) => o.name === "ue-node:Box"), "the other nodes do not render");
  assert(renderer, "no WebGL renderer: " + rendererError);
  const before = frames;
  await sleep(700);
  assert(frames - before >= 5, "the page drew " + (frames - before) + " frames in 700 ms");
});

await run("ext-unmount-clean", async () => {
  mustMount();
  assert(live.size > 0, "no extension worker was alive before unmount()");
  await mounted.unmount();
  await sleep(300);
  assert(live.size === 0, live.size + " extension workers are still alive after unmount()");
  const left = countUnder(built.scene, (o) => /^ue-node:/.test(o.name));
  assert(left === 0, left + " ue-node: objects remain after unmount()");
});

await run("ext-cross-origin-refused", async () => {
  assert(second, "no second origin");
  const otherUrl = "http://127.0.0.1:" + second + WORLD_PATH;
  const other = buildWowScene(await (await fetch(otherUrl)).json(), THREE, { source: "ue-mount-check-other" });
  learn(other);
  await fetch("/__ue-requests?reset=1");
  fetched.length = 0;
  const result = await mountWowExtensions(other.extension_nodes, THREE, { loadExtension: wrapped, worldUrl: otherUrl, pageOrigin: location.origin, loadGltf, fetch: countingFetch });
  const atOrigin = result.refused.filter((record) => record.stage === "origin").length;
  const served = await (await fetch("/__ue-requests")).json();
  const marker = findUnder(groupOf(other, "ue-box"), (o) => o.userData && o.userData.ueStage === "origin");
  await result.unmount();
  assert(atOrigin === 5 && result.mounted.length === 0 && result.failed.length === 0,
    "refused at stage origin: " + atOrigin + " of 5 (mounted " + result.mounted.length + ", failed " + result.failed.length + "); fetched " + fetched.length + " module(s)");
  assert(fetched.length === 0 && served.modules === 0, "fetched " + fetched.length + " module(s); the server answered " + served.modules + " module request(s)");
  assert(marker && /^ue-refused:origin:ue-box/.test(marker.name), "no marker labeled origin under ue-box");
});


// ---- An extension declared by a signed carrier manifest ----
await run("manifest-extension-runs", async () => {
  const I = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];
  const carrierWorld = { spatialID: "ue-carrier-check", root: 0, nodes: [
    { id: 0, label: "root", children: [1], localTransform: I },
    { id: 1, label: "carried-box", parent: 0, localTransform: [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 2, 0, 1, 1],
      webofworlds_extension: { universal_extension_manifests: [{ url: "box-carrier.json" }] } },
  ] };
  const carrierWorldUrl = new URL("/__ue-carrier/world.json", location.href).href;
  const scene = buildWowScene(carrierWorld, THREE, { source: "ue-mount-check-carrier" });
  const result = await mountWowExtensions(scene.extension_nodes, THREE, { loadExtension: wrapped, worldUrl: carrierWorldUrl, pageOrigin: location.origin, loadGltf, fetch: countingFetch });
  await selectAll(result);
  const found = result.records.find((item) => item.label === "carried-box");
  const record = found ? { status: found.status, stage: found.stage, error: found.error } : null;
  const group = groupOf(scene, "carried-box");
  const box = findUnder(group, (o) => o.name === "ue-node:Box");
  const at = box ? worldPos(box) : null, node = worldPos(group);
  await result.unmount();
  assert(record && record.status === "mounted", "the carrier's extension did not run: " + JSON.stringify(record || "no record"));
  assert(box, "no ue-node:Box under the carried-box node group");
  assert(same(at, node) && same(node, [2, 0, 1]), "the Box is at " + JSON.stringify(at) + ", the carried-box node at " + JSON.stringify(node));
});


// ---- The consent dialog of a carrier extension: its "Signed by" line on the ? detail screen (subject and key fingerprint, as text) ----
await run("manifest-signed-by", async () => {
  const expected = await (await fetch("/__ue-carrier/signed-by-expected.json", { cache: "no-store" })).json();
  const I = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];
  const signedWorld = { spatialID: "ue-signed-by-check", root: 0, nodes: [
    { id: 0, label: "root", children: [1], localTransform: I },
    { id: 1, label: "signed-box", parent: 0, localTransform: I,
      webofworlds_extension: { universal_extension_manifests: [{ url: "signed-by-carrier.json" }] } },
  ] };
  const signedWorldUrl = new URL("/__ue-carrier/signed-by-world.json", location.href).href;
  const scene = buildWowScene(signedWorld, THREE, { source: "ue-mount-check-signed-by" });
  const result = await mountWowExtensions(scene.extension_nodes, THREE, { loadExtension: wrapped, worldUrl: signedWorldUrl, pageOrigin: location.origin, loadGltf, fetch: countingFetch, document });
  await selectAll(result);
  const found = result.records.find((item) => item.label === "signed-box");
  const record = found ? { status: found.status, stage: found.stage, error: found.error } : null;
  let dialog = null;
  for (const end = performance.now() + 6000; !dialog && performance.now() < end;) {
    dialog = document.querySelector('[data-qd-prompt-card="true"][data-ue-extension^="signed-box#"]');
    if (!dialog) await sleep(50);
  }
  const detailBtn = dialog && dialog.querySelector('[data-qd-detail-toggle="true"]');
  if (detailBtn) detailBtn.click();
  const line = dialog ? dialog.querySelector('[data-qd-signed-by="true"]') : null;
  const seen = line ? { text: line.textContent, elements: line.querySelectorAll("*").length, markup: line.querySelectorAll("i, b, img, script").length } : null;
  const notNow = dialog && dialog.querySelector('[data-qd-not-now="true"]');
  if (notNow) notNow.click();
  await result.unmount();
  assert(record && record.status === "mounted", "the carrier's extension did not run: " + JSON.stringify(record || "no record"));
  assert(dialog, "no consent dialog was shown for the carrier extension");
  assert(seen, 'the dialog has no "Signed by" line: ' + JSON.stringify(dialog.textContent));
  const want = "Signed by: " + expected.subject + " key " + expected.fingerprint;
  assert(seen.text === want, 'the "Signed by" line is ' + JSON.stringify(seen.text) + ", not " + JSON.stringify(want));
  assert(seen.elements === 2 && seen.markup === 0, 'the "Signed by" line holds ' + seen.elements + " element(s), " + seen.markup + " from the subject's markup");
});

// ---- Step 5a & QD-4 engage: first-use question, three states, network fetch, storage and pointer input ----
const { renderExtensionsPanel } = await import("/wow-extension-consent.mjs");
const { SHARING_STORAGE_PREFIX, buildWhoKnowsPanel } = await import("/wow-extension-sharing.mjs");
const { attachExtensionPointer } = await import("/wow-extension-pointer.mjs");
const WORLD_5A = "/fixtures/extension-host/world/extension-world-5a.json";
const WORLD_ENGAGE = "/__ue-qd4/world-engage.json";
const net = new URLSearchParams(location.search).get("net");
const shots = new URLSearchParams(location.search).get("shots") === "1";
const FETCH_TOKEN = "ue.network.fetch:" + net;
const netSeen = async () => (await fetch(net + "/__seen", { cache: "no-store" })).json();
const netReset = () => fetch(net + "/__reset", { cache: "no-store" });
const waitFor = async (test, ms) => { const end = performance.now() + (ms || 4000); for (;;) { const value = await test(); if (value || performance.now() > end) return value; await sleep(50); } };
const shot = async (name) => {
  if (!shots) return;
  window.__ueShotTaken = false;
  console.log("ue-mount-shot " + name);
  await waitFor(() => window.__ueShotTaken, 10000);
};
const clearConsentStorage = () => {
  for (const key of Object.keys(localStorage)) {
    if (key.startsWith("ue-grants:") || key.startsWith("ue-storage:") || key.startsWith(SHARING_STORAGE_PREFIX)) localStorage.removeItem(key);
  }
};
clearConsentStorage();
const world5a = await (await fetch(WORLD_5A, { cache: "no-store" })).json();
const world5aUrl = new URL(WORLD_5A, location.href).href;
const worldEngage = await (await fetch(WORLD_ENGAGE, { cache: "no-store" })).json();
const worldEngageUrl = new URL(WORLD_ENGAGE, location.href).href;
const facts = {};
const failures = {};
const note = (id, error) => { if (!failures[id]) failures[id] = oneLine(error); };

async function mountPass(world, { url = world5aUrl, select = true, now = undefined } = {}) {
  const scene = buildWowScene(world, THREE, { source: "ue-mount-check-5a", width: 480, height: 320 });
  learn(scene);
  view = scene;
  const result = await mountWowExtensions(scene.extension_nodes, THREE, {
    loadExtension: wrapped, worldUrl: url, pageOrigin: location.origin, loadGltf, fetch: countingFetch, document, storage: localStorage,
    ...(now ? { now } : {}),
  });
  if (select) await selectAll(result);
  const pointer = renderer ? attachExtensionPointer({ THREE, camera: scene.camera, scene: scene.scene, canvas: renderer.domElement, mounted: result }) : null;
  return {
    scene, mounted: result, pointer,
    extension: (label) => { const record = result.records.find((item) => item.label === label); return record && record.extension; },
    record: (label) => result.records.find((item) => item.label === label),
    async end() { if (pointer) pointer.dispose(); await result.unmount(); },
  };
}
const dialogs = () => [...document.querySelectorAll('[data-qd-prompt-card="true"], [data-testid="ue-consent-dialog"]')];
const labelOf = (dialog) => String(dialog.getAttribute("data-ue-extension") || "").replace(/#\\d+$/, "");
const inspect = (dialog) => {
  const detailBtn = dialog.querySelector('[data-qd-detail-toggle="true"]');
  const detailBox = dialog.querySelector('[data-qd-detail-screen="true"]');
  const wasHidden = detailBox ? detailBox.hidden : true;
  if (detailBtn && detailBox && detailBox.hidden) detailBtn.click();
  const info = {
    isQdCard: dialog.getAttribute("data-qd-prompt-card") === "true",
    capability: dialog.getAttribute("data-qd-capability") || "",
    question: (dialog.querySelector('[data-qd-question="true"]') || {}).textContent || "",
    questionChildren: dialog.querySelector('[data-qd-question="true"]') ? dialog.querySelector('[data-qd-question="true"]').querySelectorAll("*").length : 0,
    purpose: (dialog.querySelector('[data-qd-purpose="true"]') || {}).textContent || "",
    showsAddress: detailBox ? detailBox.getAttribute("data-shows-address") : null,
    buttons: [...dialog.querySelectorAll('[data-qd-allow="true"], [data-qd-not-now="true"], [data-qd-detail-toggle="true"]')].map((b) => b.textContent),
    elements: dialog.querySelectorAll("img, script, iframe, svg").length,
    text: dialog.textContent,
  };
  if (detailBtn && detailBox && wasHidden && !detailBox.hidden) detailBtn.click();
  return info;
};
// Answers the QD-4 first-use dialogs as they come, one at a time.
// plan[label](dialog) returns "allow", "always", "always:1d", "never", "not-now", or "escape".
async function answerDialogs(plan, quietMs) {
  const seen = {};
  const wanted = Object.keys(plan);
  for (;;) {
    const dialog = await waitFor(() => dialogs().find((item) => !item.__ueAnswered), quietMs || 4000);
    if (!dialog) break;
    dialog.__ueAnswered = true;
    const label = labelOf(dialog);
    seen[label] = inspect(dialog);
    const choose = plan[label] || (() => "not-now");
    const action = await choose(dialog);
    if (action === "escape") {
      dialog.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    } else if (action === "always" || action.startsWith("always:")) {
      const detailBtn = dialog.querySelector('[data-qd-detail-toggle="true"]');
      const detailBox = dialog.querySelector('[data-qd-detail-screen="true"]');
      if (detailBtn && detailBox && detailBox.hidden) detailBtn.click();
      const preset = action.includes(":") ? action.split(":")[1] : "30d";
      const sel = dialog.querySelector('[data-qd-preset-select="true"]');
      if (sel) { sel.value = preset; sel.dispatchEvent(new Event("change", { bubbles: true })); }
      const btn = dialog.querySelector('[data-qd-always="true"]');
      if (btn) btn.click();
    } else if (action === "never") {
      const detailBtn = dialog.querySelector('[data-qd-detail-toggle="true"]');
      const detailBox = dialog.querySelector('[data-qd-detail-screen="true"]');
      if (detailBtn && detailBox && detailBox.hidden) detailBtn.click();
      const btn = dialog.querySelector('[data-qd-never="true"]');
      if (btn) btn.click();
    } else if (action === "allow") {
      const btn = dialog.querySelector('[data-qd-allow="true"]') || dialog.querySelector('[data-ue-action="allow"]');
      if (btn) btn.click();
    } else {
      const btn = dialog.querySelector('[data-qd-not-now="true"]') || dialog.querySelector('[data-ue-action="deny"]');
      if (btn) btn.click();
    }
    if (wanted.every((name) => seen[name])) { await sleep(150); if (!dialogs().some((item) => !item.__ueAnswered)) break; }
  }
  return seen;
}
const logOf = (extension) => (extension ? [...extension.log] : []);
const fetchLines = (extension) => logOf(extension).filter((line) => line.startsWith("fetch "));
const fetchResults = (extension) => (extension ? extension.events.filter((item) => item.event && item.event.type === "fetch") : []);
const pointerEvents = (extension) => (extension ? extension.events.filter((item) => item.event && item.event.type === "pointer") : []);
async function clickNode(pass, label) {
  const group = groupOf(pass.scene, label);
  const node = await waitFor(() => { const hit = findUnder(group, (o) => /^ue-node:/.test(o.name)); return hit && hit.children.some((child) => child.userData && child.userData.ueResource) ? hit : null; }, 4000);
  assert(node, "no ue-node: object with its model under " + label);
  const center = new THREE.Box3().setFromObject(node).getCenter(new THREE.Vector3());
  const ndc = center.clone().project(pass.scene.camera);
  const canvas = renderer.domElement, rect = canvas.getBoundingClientRect();
  const x = rect.left + ((ndc.x + 1) / 2) * rect.width, y = rect.top + ((1 - ndc.y) / 2) * rect.height;
  const init = { clientX: x, clientY: y, bubbles: true, pointerId: 1, pointerType: "mouse", isPrimary: true, button: 0 };
  canvas.dispatchEvent(new PointerEvent("pointermove", init));
  canvas.dispatchEvent(new PointerEvent("pointerdown", init));
  canvas.dispatchEvent(new PointerEvent("pointerup", init));
  canvas.dispatchEvent(new MouseEvent("click", init));
  await sleep(300);
  return [x, y];
}
const otherPointerEvents = (pass) => ["fetcher", "storage-user"].flatMap((label) => pointerEvents(pass.extension(label)).map(() => label));

// Pass A: fetcher and storage-user ask at first use; pointer-listener asks only when its node is clicked!
try {
  await netReset();
  const A = await mountPass(world5a);
  facts.A = { mounted: A.mounted.mounted.map((record) => record.label) };
  const seen = await answerDialogs({
    fetcher: async () => {
      await waitFor(() => fetchLines(A.extension("fetcher")).includes("fetch -2"), 3000);
      facts.A.fetchWhileOpen = fetchLines(A.extension("fetcher"));
      await shot("consent-dialog-fetcher");
      return "not-now";
    },
    "storage-user": () => "escape",
  }, 1500);
  facts.A.seen = seen;
  facts.A.pointerAskedAtStart = !!seen["pointer-listener"];
  await sleep(1200);
  facts.A.fetchAfterDeny = fetchLines(A.extension("fetcher"));
  facts.A.resultsAfterDeny = fetchResults(A.extension("fetcher")).length;
  facts.A.netAfterDeny = (await netSeen()).length;
  facts.A.scriptRan = globalThis.__ueConsentScriptRan;
  try {
    facts.A.clickedAt = await clickNode(A, "pointer-listener");
    facts.A.pointerWithoutGrant = pointerEvents(A.extension("pointer-listener")).map((item) => item.event.event);
    const pSeen = await answerDialogs({ "pointer-listener": () => "not-now" }, 2000);
    facts.A.pointerAskedOnClick = !!pSeen["pointer-listener"];
  } catch (error) { note("ext-pointer-events", error); }
  await A.end();
} catch (error) { for (const id of ["ext-consent-prompt", "ext-consent-text-safe", "ext-pointer-events"]) note(id, error); }

// Pass B: fetcher is set to Always (30d), storage-user is Allow (this visit), pointer-listener asks on click -> Allow -> second click arrives.
try {
  await netReset();
  const B = await mountPass(world5a);
  facts.B = {};
  facts.B.seen = await answerDialogs({ fetcher: () => "always", "storage-user": () => "allow" }, 2000);
  const fetcher = B.extension("fetcher");
  facts.B.okResult = await waitFor(() => fetchResults(fetcher).find((item) => item.event.status === 200 && !item.event.error), 6000);
  facts.B.okResult = facts.B.okResult ? facts.B.okResult.event : null;
  facts.B.fetchLines = fetchLines(fetcher);
  try {
    await clickNode(B, "pointer-listener");
    const pSeen = await answerDialogs({ "pointer-listener": () => "allow" }, 2000);
    facts.B.pointerAsked = !!pSeen["pointer-listener"];
    await clickNode(B, "pointer-listener");
    facts.B.pointer = pointerEvents(B.extension("pointer-listener")).map((item) => ({ attachment: item.attachment, event: item.event.event, node: item.event.node, point: item.event.point }));
    facts.B.pointerAttachment = B.record("pointer-listener").attachment.index;
    facts.B.others = otherPointerEvents(B);
  } catch (error) { note("ext-pointer-events", error); }
  facts.B.storedWorld = localStorage.getItem(SHARING_STORAGE_PREFIX + world5aUrl);
  facts.B.fetcherKey = B.record("fetcher").qd_placement_key;
  await B.end();
} catch (error) { for (const id of ["ext-consent-prompt", "ext-consent-remembered", "ext-pointer-events"]) note(id, error); }

// Pass C: a reload. The fetcher's Always (30d) grant was kept: no dialog, and its fetch goes through.
try {
  await netReset();
  const C = await mountPass(world5a);
  facts.C = { seen: await answerDialogs({ "storage-user": () => "not-now" }, 1500) };
  const result = await waitFor(() => fetchResults(C.extension("fetcher")).find((item) => item.event.status === 200 && !item.event.error), 6000);
  facts.C.ok = !!result;
  facts.C.fetchLines = fetchLines(C.extension("fetcher"));
  await C.end();
} catch (error) { note("ext-consent-remembered", error); }

// Pass D: a reload with another module.integrity for the fetcher (the same module with one custom section added).
try {
  const original = new Uint8Array(await (await fetch("/fixtures/extension-host/world/fetcher.wasm")).arrayBuffer());
  const extra = [0x00, 0x03, 0x02, 0x76, 0x32];
  const changed = new Uint8Array(original.length + extra.length);
  changed.set(original); changed.set(extra, original.length);
  let binary = ""; for (const byte of changed) binary += String.fromCharCode(byte);
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", changed));
  let hash = ""; for (const byte of digest) hash += String.fromCharCode(byte);
  const world = JSON.parse(JSON.stringify(world5a));
  const declaration = world.nodes.find((node) => node.label === "fetcher").webofworlds_extension.universal_extensions[0];
  declaration.module.url = "data:application/wasm;base64," + btoa(binary);
  declaration.module.integrity = "sha256-" + btoa(hash);
  const D = await mountPass(world);
  facts.D = { status: D.record("fetcher").status, seen: await answerDialogs({ fetcher: () => "not-now", "storage-user": () => "not-now" }, 3000) };
  await D.end();
} catch (error) { note("ext-consent-remembered", error); }

// Pass E: a reload; the fetcher runs with its Always grant, and Withdraw in the Extensions panel takes it back.
try {
  await netReset();
  const E = await mountPass(world5a);
  facts.E = { seen: await answerDialogs({ "storage-user": () => "not-now" }, 1500) };
  const fetcher = E.extension("fetcher");
  const inFlight = await waitFor(async () => (await netSeen()).some((record) => record.path === "/slow" && !record.completed && !record.aborted), 4000);
  facts.E.inFlight = !!inFlight;
  const panel = renderExtensionsPanel({ document, mounted: E.mounted });
  document.body.append(panel.element);
  await sleep(100);
  facts.E.panelRows = [...panel.element.querySelectorAll("[data-ue-extension]")].map((row) => ({
    extension: row.getAttribute("data-ue-extension"), state: (row.querySelector("[data-ue-state]") || {}).textContent,
    tokens: (row.querySelector(".ue-extension-tokens") || {}).textContent,
  }));
  await shot("extensions-panel");
  const row = panel.element.querySelector('[data-ue-extension^="fetcher#"]');
  const button = row && row.querySelector("[data-ue-withdraw]");
  assert(button, "the Extensions panel has no Withdraw button for the fetcher");
  // The hardest moment for a withdrawal, forced: the click comes right after the page has told the extension that its
  // timer fired. The extension makes its next call before it can know of the click. What counts is what leaves the page.
  const realFetch = window.fetch, left = [];
  window.fetch = (input, init) => { const url = String(input && input.url || input); if (url.startsWith(net) && !url.includes("/__")) left.push(url); return realFetch.call(window, input, init); };
  const post = Worker.prototype.postMessage;
  let before = null;
  Worker.prototype.postMessage = function (message, ...rest) {
    post.call(this, message, ...rest);
    if (before !== null || !message || !message.op || !JSON.stringify(message.args || {}).includes('"timer"')) return;
    before = fetchLines(fetcher).length;
    left.length = 0;
    button.click();
  };
  assert(await waitFor(() => before !== null, 4000), "the fetcher's timer did not fire, so nothing was withdrawn");
  Worker.prototype.postMessage = post;
  await sleep(50);
  const resultsAt = fetchResults(fetcher).length;
  await sleep(1900);
  facts.E.after = fetchLines(fetcher).slice(before);
  facts.E.left = left.slice();
  window.fetch = realFetch;
  facts.E.resultsAfter = fetchResults(fetcher).length - resultsAt;
  facts.E.slow = (await netSeen()).filter((record) => record.path === "/slow");
  facts.E.storedAfter = localStorage.getItem(SHARING_STORAGE_PREFIX + world5aUrl);
  facts.E.fetcherKey = E.record("fetcher").qd_placement_key;
  panel.close();
  await E.end();
} catch (error) { note("ext-consent-withdraw", error); }

const mustFacts = (id, ...names) => { if (failures[id]) throw new Error(failures[id]); for (const name of names) assert(facts[name], "pass " + name + " did not run"); };

await run("ext-consent-prompt", async () => {
  mustFacts("ext-consent-prompt", "A", "B");
  const dialog = facts.A.seen && facts.A.seen.fetcher;
  assert(dialog && dialog.isQdCard, "no QD-4 question was shown for the fetcher (" + JSON.stringify(Object.keys(facts.A.seen || {})) + ")");
  const purpose = world5a.nodes.find((node) => node.label === "fetcher").webofworlds_extension.universal_extensions[0].purposes[FETCH_TOKEN];
  assert(dialog.question === "Fetcher will know someone is here.", "the fetcher's question is " + JSON.stringify(dialog.question));
  assert(dialog.purpose === purpose, "the fetcher's detail shows the purpose " + JSON.stringify(dialog.purpose));
  assert((facts.A.fetchWhileOpen || []).includes("fetch -2"), "while the dialog was open the fetch returned " + JSON.stringify(facts.A.fetchWhileOpen));
  assert(facts.A.fetchAfterDeny.length > 0 && facts.A.fetchAfterDeny.every((line) => line === "fetch -2"), "after Not now the fetches returned " + JSON.stringify(facts.A.fetchAfterDeny));
  assert(facts.A.resultsAfterDeny === 0 && facts.A.netAfterDeny === 0, "after Not now " + facts.A.resultsAfterDeny + " fetch results arrived and the test server saw " + facts.A.netAfterDeny + " requests");
  assert(facts.B.seen && facts.B.seen.fetcher, "no QD-4 question was shown for the fetcher in pass B");
  assert(facts.B.okResult && facts.B.okResult.status === 200 && facts.B.okResult.body === "slow", "after Allow the fetch did not succeed: " + JSON.stringify(facts.B.okResult) + " " + JSON.stringify(facts.B.fetchLines));
});

await run("ext-consent-text-safe", async () => {
  mustFacts("ext-consent-text-safe", "A");
  const dialog = facts.A.seen && facts.A.seen["storage-user"];
  assert(dialog && dialog.isQdCard, "no QD-4 question was shown for the storage user");
  const declared = world5a.nodes.find((node) => node.label === "storage-user").webofworlds_extension.universal_extensions[0].purposes["ue.storage.local"];
  assert(dialog.purpose === declared, "the purpose does not show as its text: " + JSON.stringify(dialog.purpose));
  assert(dialog.elements === 0, "the purpose made " + dialog.elements + " element(s) in the dialog");
  assert(facts.A.scriptRan === undefined, "the purpose's markup ran a script");
});

await run("ext-consent-remembered", async () => {
  mustFacts("ext-consent-remembered", "B", "C", "D");
  const storedMap = facts.B.storedWorld ? JSON.parse(facts.B.storedWorld) : null;
  const record = storedMap && storedMap[facts.B.fetcherKey + "::" + FETCH_TOKEN];
  assert(record && record.decision === "share" && record.expiresAt - record.grantedAt === 30 * 24 * 3600 * 1000, "the remembered sharing record is " + JSON.stringify(record));
  assert(!(facts.C.seen && facts.C.seen.fetcher), "the reload showed the fetcher's dialog again");
  assert(facts.C.ok, "after the reload the fetch did not go through: " + JSON.stringify(facts.C.fetchLines));
  assert(facts.D.status === "mounted", "the fetcher with the changed module.integrity did not run: " + facts.D.status);
  assert(facts.D.seen && facts.D.seen.fetcher && facts.D.seen.fetcher.capability === FETCH_TOKEN, "a changed module.integrity did not show the dialog again");
});

await run("ext-consent-withdraw", async () => {
  mustFacts("ext-consent-withdraw", "E");
  assert(!(facts.E.seen && facts.E.seen.fetcher), "pass E showed the fetcher's dialog; its Always grant was not remembered");
  assert(facts.E.inFlight, "no request of the fetcher was in flight before Withdraw");
  assert(facts.E.panelRows.length === 3, "the Extensions panel lists " + facts.E.panelRows.length + " extensions");
  const refusedFrom = facts.E.after.indexOf("fetch -2");
  assert(refusedFrom !== 0, "no call was waiting at the click, so the race was not forced: " + JSON.stringify(facts.E.after));
  assert(refusedFrom >= 0 && facts.E.after.slice(refusedFrom).every((line) => line === "fetch -2"), "after Withdraw the fetches returned " + JSON.stringify(facts.E.after) + "; Withdraw took effect only on reload");
  assert(facts.E.left.length === 0, facts.E.left.length + " new request(s) left the page after Withdraw: " + JSON.stringify(facts.E.left));
  assert(facts.E.slow.some((record) => record.aborted), "Withdraw did not abort the request in flight: " + JSON.stringify(facts.E.slow));
  assert(facts.E.resultsAfter === 0, facts.E.resultsAfter + " fetch results reached the fetcher after Withdraw");
  const afterMap = facts.E.storedAfter ? JSON.parse(facts.E.storedAfter) : {};
  assert(!afterMap[facts.E.fetcherKey + "::" + FETCH_TOKEN], "the Always grant was still stored after Withdraw: " + JSON.stringify(afterMap));
});

await run("ext-pointer-events", async () => {
  mustFacts("ext-pointer-events", "A", "B");
  assert(!facts.A.pointerAskedAtStart, "pointer-listener asked at start instead of on first click");
  assert(Array.isArray(facts.A.pointerWithoutGrant) && facts.A.pointerWithoutGrant.length === 0, "without ue.input.pointer the listener got pointer events: " + JSON.stringify(facts.A.pointerWithoutGrant));
  assert(facts.A.pointerAskedOnClick, "no first-use question was shown when pointer-listener's node was clicked");
  assert(facts.B.pointerAsked, "no first-use question for pointer-listener in pass B");
  const clicks = (facts.B.pointer || []).filter((item) => item.event === "click");
  assert(clicks.length === 1, "the click on the listener's node reached it " + clicks.length + " time(s): " + JSON.stringify(facts.B.pointer));
  assert(clicks[0].attachment === facts.B.pointerAttachment && typeof clicks[0].node === "number" && Array.isArray(clicks[0].point) && clicks[0].point.length === 3, "the click event is " + JSON.stringify(clicks[0]));
  assert(facts.B.others.length === 0, "pointer events reached other extensions: " + JSON.stringify(facts.B.others));
});

// ---- QD-4 engage checks 1 to 5: first use, plain text with no address, this visit, always until, never ----
let firstUseInspect = null;
await run("engage-at-first-use", async () => {
  clearConsentStorage();
  await netReset();
  const pass = await mountPass(worldEngage, { url: worldEngageUrl, select: false });
  try {
    const rec = pass.record("timer-fetcher");
    await pass.mounted.select(rec);
    assert(rec.status === "mounted", "timer-fetcher did not start: " + rec.status + " " + rec.error);
    await sleep(150);
    assert(dialogs().length === 0, "the question showed at start before the timer fetched");
    const dialog = await waitFor(() => dialogs()[0], 2500);
    assert(dialog, "no question showed when timer-fetcher made its first fetch");
    firstUseInspect = inspect(dialog);
    // QD-3A2 keyboard check on the question card: focus ring visible + Escape acts as Not now.
    const allowBtn = dialog.querySelector('[data-qd-allow="true"]');
    const detailBtn = dialog.querySelector('[data-qd-detail-toggle="true"]');
    assert(allowBtn && detailBtn, "missing Allow or ? button on question");
    detailBtn.focus();
    const detailFocusOutline = getComputedStyle(detailBtn).outlineStyle;
    assert(detailFocusOutline && detailFocusOutline !== "none", "the ? button has no visible focus mark: " + detailFocusOutline);
    dialog.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    await sleep(100);
    assert(dialogs().length === 0, "Escape did not dismiss the question as Not now");
    await sleep(800);
    assert(dialogs().length === 0, "after Not now the question asked again in the same visit");
    assert((await netSeen()).length === 0, "after Escape (Not now) a request still reached the test server");
  } finally {
    await pass.end();
  }
});

await run("engage-text", async () => {
  assert(firstUseInspect && firstUseInspect.isQdCard, "no QD-4 question was inspected in engage-at-first-use");
  assert(firstUseInspect.question === "Gate 12 Coffee will know someone is here.", "the question sentence is " + JSON.stringify(firstUseInspect.question));
  assert(firstUseInspect.questionChildren === 0, "the question heading is not plain text");
  assert(firstUseInspect.buttons.includes("Allow") && firstUseInspect.buttons.includes("Not now") && firstUseInspect.buttons.includes("?"), "buttons are " + JSON.stringify(firstUseInspect.buttons));
  assert(firstUseInspect.showsAddress === "false", "detail screen showsAddress is " + JSON.stringify(firstUseInspect.showsAddress));
  assert(!/https?:\\/\\//i.test(firstUseInspect.text), "the question or detail screen leaked a URL scheme: " + JSON.stringify(firstUseInspect.text));
  const netHost = new URL(net).hostname;
  assert(!firstUseInspect.text.includes(netHost) && !firstUseInspect.text.includes("ue.network.fetch:"), "the question or detail screen leaked the address or raw token: " + JSON.stringify(firstUseInspect.text));
});

await run("engage-this-visit", async () => {
  clearConsentStorage();
  await netReset();
  const p1 = await mountPass(worldEngage, { url: worldEngageUrl });
  try {
    const seen1 = await answerDialogs({ "timer-fetcher": () => "allow" }, 3000);
    assert(seen1["timer-fetcher"], "pass 1 showed no question for timer-fetcher");
    const ok1 = await waitFor(() => fetchResults(p1.extension("timer-fetcher")).find((item) => item.event.status === 200 && !item.event.error), 5000);
    assert(ok1, "after Allow the fetch did not go through");
  } finally {
    await p1.end();
  }
  // A new page session MUST ask again because Allow is for this visit only.
  await netReset();
  const p2 = await mountPass(worldEngage, { url: worldEngageUrl });
  try {
    const dialog2 = await waitFor(() => dialogs().find((item) => labelOf(item) === "timer-fetcher"), 2500);
    assert(dialog2, "the Allow answer was kept across page sessions instead of asking again");
    assert((await netSeen()).length === 0, "the next visit contacted the maker before asking again");
    const notNow = dialog2.querySelector('[data-qd-not-now="true"]');
    assert(notNow, "the next visit did not offer Not now for timer-fetcher");
    notNow.click();
    await sleep(800);
    assert((await netSeen()).length === 0, "the next visit reused Allow after Not now");
  } finally {
    await p2.end();
  }
});

await run("engage-always-until", async () => {
  clearConsentStorage();
  await netReset();
  let fakeNow = Date.now();
  const clock = () => fakeNow;
  const p1 = await mountPass(worldEngage, { url: worldEngageUrl, now: clock });
  try {
    const seen1 = await answerDialogs({ "timer-fetcher": () => "always:1d" }, 3000);
    assert(seen1["timer-fetcher"], "pass 1 showed no question for timer-fetcher");
    const ok1 = await waitFor(() => fetchResults(p1.extension("timer-fetcher")).find((item) => item.event.status === 200 && !item.event.error), 5000);
    assert(ok1, "after Always (1 day) the fetch did not succeed");
  } finally {
    await p1.end();
  }
  // Before 1 day passes: kept across sessions with no question.
  const p2 = await mountPass(worldEngage, { url: worldEngageUrl, now: clock });
  try {
    const ok2 = await waitFor(() => fetchResults(p2.extension("timer-fetcher")).find((item) => item.event.status === 200 && !item.event.error), 5000);
    assert(ok2, "within 1 day the Always grant did not let the fetch through");
    assert(dialogs().length === 0, "within 1 day a second session asked again");
  } finally {
    await p2.end();
  }
  // Move the clock past 1 day: asks again!
  fakeNow += 24 * 60 * 60 * 1000 + 5000;
  const p3 = await mountPass(worldEngage, { url: worldEngageUrl, now: clock });
  try {
    const dialog3 = await waitFor(() => dialogs()[0], 2500);
    assert(dialog3, "after the 1 day end date elapsed the extension did not ask again (no end date applied)");
    const notNow = dialog3.querySelector('[data-qd-not-now="true"]');
    if (notNow) notNow.click();
  } finally {
    await p3.end();
  }
});

await run("engage-never", async () => {
  clearConsentStorage();
  await netReset();
  const p1 = await mountPass(worldEngage, { url: worldEngageUrl });
  try {
    const seen1 = await answerDialogs({ "timer-fetcher": () => "never" }, 3000);
    assert(seen1["timer-fetcher"], "pass 1 showed no question for timer-fetcher");
    await sleep(900);
    assert((await netSeen()).length === 0, "after Never in this world a request reached the test server");
  } finally {
    await p1.end();
  }
  // Reload: Never in this world shows NO question, refuses the call, and can be changed on the Who knows page.
  const p2 = await mountPass(worldEngage, { url: worldEngageUrl });
  try {
    await waitFor(() => fetchLines(p2.extension("timer-fetcher")).includes("fetch -2"), 2500);
    await sleep(300);
    assert(dialogs().length === 0, "after reload Never in this world was forgotten and showed a question");
    assert((await netSeen()).length === 0, "after reload Never in this world allowed a request");
    const wk = buildWhoKnowsPanel(document, {
      worldUrl: worldEngageUrl,
      sharingStore: p2.mounted.sharingStore,
      activeRecords: p2.mounted.whoKnowsEntries ? p2.mounted.whoKnowsEntries() : [],
      savedChoices: p2.mounted.savedChoices ? p2.mounted.savedChoices() : [],
      onChangeChoice: (rec, decision, preset) => p2.mounted.setChoice({ ...rec, decision, preset }),
      onForgetWorld: () => p2.mounted.forgetWorld(),
    });
    document.body.append(wk.element);
    const select = wk.element.querySelector('[data-qd-choice-select="true"]');
    assert(select && select.value === "deny", "the Who knows page did not list the Never choice: " + (select && select.value));
    select.value = "ask";
    select.dispatchEvent(new Event("change", { bubbles: true }));
    wk.element.remove();
  } finally {
    await p2.end();
  }
  // Reload after changing Never back to Ask every time: asks again!
  const p3 = await mountPass(worldEngage, { url: worldEngageUrl });
  try {
    const dialog3 = await waitFor(() => dialogs()[0], 2500);
    assert(dialog3, "after changing Never to Ask on Who knows, reload did not ask again");
    const notNow = dialog3.querySelector('[data-qd-not-now="true"]');
    if (notNow) notNow.click();
  } finally {
    await p3.end();
  }
});

// ---- Panels (ue:host@0.3.0): the panel test world, with this page's document ----
const { renderPanelHost } = await import("/wow-extension-panel.mjs");
await run("panel-card-shown", async () => {
  const WORLD_PANEL = "/fixtures/extension-host/world/extension-world-panel.json";
  const panelWorldUrl = new URL(WORLD_PANEL, location.href).href;
  const scene = buildWowScene(await (await fetch(WORLD_PANEL, { cache: "no-store" })).json(), THREE, { source: "ue-mount-check-panel" });
  learn(scene);
  const result = await mountWowExtensions(scene.extension_nodes, THREE, { loadExtension: wrapped, worldUrl: panelWorldUrl, pageOrigin: location.origin, loadGltf, fetch: countingFetch, document });
  const host = renderPanelHost({ document, board: result.panels });
  document.body.append(host.element);
  try {
    await host.ready();
    assert(!host.shown(), "a panel shows before any selection: " + JSON.stringify(host.shown()));
    const record = result.records.find((item) => item.label === "coffee-stand");
    await result.select(record);
    assert(record.status === "mounted", "coffee-stand did not run: " + JSON.stringify({ status: record.status, stage: record.stage, error: record.error }));
    const key = record.label + "#" + record.index;
    await waitFor(async () => { await host.ready(); return host.shown(); }, 4000);
    await host.ready();
    const shown = host.shown();
    assert(shown && shown.size === "card" && shown.key === key, "the card is not shown: " + JSON.stringify(shown) + "; log " + JSON.stringify(result.panels.logOf(key)) + "; extension log " + JSON.stringify(record.extension && record.extension.log));
    const rect = host.frame.getBoundingClientRect(), outer = host.element.getBoundingClientRect();
    assert(rect.width === 320 && rect.height === 200, "the card is " + rect.width + " by " + rect.height);
    assert(rect.left >= outer.left && rect.right <= outer.right && rect.top >= outer.top && rect.bottom <= outer.bottom, "the card is not inside the host frame");
    const text = host.frame.contentDocument.body.textContent;
    assert(/Coffee stand/.test(text) && /Two cups in the queue/.test(text), "the card shows " + JSON.stringify(text));
    const label = host.element.querySelector('[data-testid="ue-panel-label"]').textContent;
    assert(label === "Coffee stand", "the host frame's label is " + JSON.stringify(label));
    await shot("panel-card");
  } finally {
    host.dispose();
    await result.unmount();
  }
});

// ---- The world (Lab packet QD-3B): a world read into a Scene by the Web of Worlds importer; the mount writes its own
// layer, "extensions", and takes select events for it. A renderer (the Three.js module's adapter) draws that Scene for
// the repaint case, unmounted. Select events are made here as Interaction gives them: { type, ref, point, uv, ... }.
const { createScene } = await import("/vendor/scene-core/scene/scene.mjs");
const { graphToLayer } = await import("/vendor/scene-core/import/wow/to-scene.mjs");
const { OwnX3dRenderAdapter } = await import("/vendor/scene-core/render/three/own-x3d-render-adapter.mjs");
const { readExtensionNodes } = await import("/wow-extension-mount.mjs");
const { CARD_FRAME_CONTROLS, WORLD_CARD } = await import("/wow-extension-world-panel.mjs");
async function sceneWorld(path) {
  const url = new URL(path, location.href).href;
  const { layer } = graphToLayer(await (await fetch(path, { cache: "no-store" })).json(), { name: "world", uri: url, mode: "report" });
  const scene = createScene();
  scene.addLayer(layer, { name: "world" });
  const nodes = readExtensionNodes({ ...scene.layer("world"), entities: scene.find({ layer: "world" }).map((ref) => scene.get(ref)).filter((entity) => !entity.id.includes("/")) });
  for (const node of nodes) for (const v of node.validations) if (v.ok) labels.set(v.effective, node.label);
  return { scene, nodes, url };
}
const ext = (id) => ({ layer: "extensions", id });
const idsOf = (scene) => (scene.layers().includes("extensions") ? scene.find({ layer: "extensions" }).map((ref) => ref.id) : []);
const changesOf = (scene, since, kind, id) => { const list = scene.changes(since); return (list === "all" ? [] : list).filter((change) => change.kind === kind && (!id || (change.ref && change.ref.id === id))); };
const selectOn = (id, uv) => ({ type: "select", ref: ext(id), point: [0, 0, 0], ...(uv ? { uv, primitive: 0 } : {}), distance: 1 });
const pixelAt = (image, x, y) => { const at = (y * image.width + x) * 4; return [image.pixels[at], image.pixels[at + 1], image.pixels[at + 2]]; };
const brightIn = (image, x0, x1, y0, y1, least) => { for (let y = y0; y < y1; y += 1) for (let x = x0; x < x1; x += 1) if (pixelAt(image, x, y)[0] >= least) return true; return false; };
const includes = [];
const includeStub = async (entity) => { includes.push({ id: entity.id, uri: entity.components.include && entity.components.include.uri }); return { entities: [], assets: {} }; };

const panelWorld = await sceneWorld("/fixtures/extension-host/world/extension-world-panel.json");
const worldRevision = panelWorld.scene.revision;
const worldFetchesBefore = fetched.length;
let world = null, worldError = null;
try {
  world = await mountWowExtensions(panelWorld.nodes, THREE, { loadExtension: wrapped, worldUrl: panelWorld.url, pageOrigin: location.origin, loadGltf, fetch: countingFetch, document, scene: panelWorld.scene, include: includeStub });
} catch (error) { worldError = oneLine(error); }
const mustWorld = () => assert(world && !worldError, "the mount pass with a Scene threw: " + worldError);
const coffee = () => world.records.find((record) => record.label === "coffee-stand");
const keyOfRecord = (record) => record.label + "#" + record.index;

await run("world-glance-mark", async () => {
  mustWorld();
  for (const record of world.records.filter((item) => item.selectable)) {
    const key = keyOfRecord(record), id = "ue-glance:" + key;
    assert(idsOf(panelWorld.scene).includes(id), "no glance mark entity for " + key + " in the extensions layer: " + JSON.stringify(idsOf(panelWorld.scene)));
    assert(changesOf(panelWorld.scene, worldRevision, "entity-added", id).length === 1, "the glance mark of " + key + " was not recorded as entity-added once");
    const entity = panelWorld.scene.get(ext(id));
    assert(entity.attach && entity.attach.layer === "world" && entity.attach.id === record.node.carrier_ref.id, "the mark of " + key + " is not attached to its node: " + JSON.stringify(entity.attach));
    assert(entity.components.billboard && entity.components.billboard.axis === null && entity.components.sensor && entity.components.sensor.type === "select", "the mark of " + key + " does not face the viewer or is not selectable: " + JSON.stringify(entity.components));
    const glance = record.validation.effective.glance || { line1: record.label, line2: "Extension" };
    assert(JSON.stringify(entity.extras.ue.lines) === JSON.stringify([glance.line1, glance.line2]), "the mark of " + key + " holds " + JSON.stringify(entity.extras.ue.lines));
    const image = panelWorld.scene.asset("extensions", "images", id);
    assert(brightIn(image, 52, 220, 12, 32, 170), "the mark of " + key + " has no first line painted");
    assert(brightIn(image, 52, 220, 36, 54, 120), "the mark of " + key + " has no second line painted");
  }
  assert(world.records.filter((item) => item.selectable).length === 2, "the panel world has " + world.records.filter((item) => item.selectable).length + " glances, not 2");
  assert(fetched.length === worldFetchesBefore, "the marks fetched " + JSON.stringify(fetched.slice(worldFetchesBefore)));
  await shot("world-glance-marks");
});

await run("world-glance-select", async () => {
  mustWorld();
  const record = coffee(), other = world.records.find((item) => item.label === "camera-card");
  const id = "ue-glance:" + keyOfRecord(record);
  const before = fetched.length;
  for (const pick of [{ ref: ext(id), point: [0, 0, 0], distance: 1 }, { type: "press", ref: ext(id) }, { type: "enter", ref: ext(id) }]) {
    const did = world.selectEvent(pick);
    assert(!did, "a pick that is not a select did something: " + JSON.stringify(pick));
  }
  await sleep(300);
  assert(record.status === "not-started" && fetched.length === before, "a pick that is not a select started coffee-stand: status " + record.status + ", fetches " + JSON.stringify(fetched.slice(before)));
  assert(world.selectEvent(selectOn(id, [0.5, 0.5])), "the select on the mark did nothing");
  await waitFor(() => record.status !== "starting" && record.status !== "not-started", 8000);
  assert(record.status === "mounted", "coffee-stand did not run after the select on its mark: " + record.status + " at " + record.stage + ": " + record.error);
  assert(other.status === "not-started", "the select on coffee-stand's mark started camera-card: " + other.status);
  assert(world.panels.selected === keyOfRecord(record), "the page panel does not show coffee-stand: " + world.panels.selected);
});

let renderer3 = null;
await run("world-card-repaint", async () => {
  mustWorld();
  const record = coffee(), key = keyOfRecord(record), id = "ue-card:" + key;
  await waitFor(async () => { await world.world.card.ready(); return world.world.card.shown(); }, 6000);
  assert(world.world.card.shown(), "no card surface after coffee-stand's panel-set");
  renderer3 = new OwnX3dRenderAdapter(THREE, { createCanvas: () => document.createElement("canvas") });
  renderer3.attachScene(panelWorld.scene);
  renderer3.syncScene();
  const objectOf = () => { let found = null; renderer3.sceneRoot.traverse((object) => { if (!found && object.userData.ref && object.userData.ref.layer === "extensions" && object.userData.ref.id === id) found = object; }); return found; };
  const view = renderer3._view, first = objectOf();
  assert(first, "the renderer drew no object for the card");
  const since = panelWorld.scene.revision;
  world.panels.receive(key, { kind: "panel-set", size: "card", document: '<div style="height: 200px; background-color: #18d018">Second</div>' });
  await waitFor(async () => { await world.world.card.ready(); return changesOf(panelWorld.scene, since, "image", id).length; }, 4000);
  await world.world.card.ready();
  renderer3.syncScene();
  const images = changesOf(panelWorld.scene, since, "image", id).length;
  const removed = changesOf(panelWorld.scene, since, "entity-removed", id).length, added = changesOf(panelWorld.scene, since, "entity-added", id).length;
  assert(!removed && !added, "the card entity was removed and added again: " + removed + " removed, " + added + " added");
  assert(images === 1, "the second panel-set made " + images + " image change(s), not 1");
  assert(renderer3._view === view && objectOf() === first, "the renderer rebuilt the card's object for the repaint (view " + (renderer3._view === view ? "kept" : "rebuilt") + ")");
});

await run("world-card-close", async () => {
  mustWorld();
  const record = coffee(), key = keyOfRecord(record), id = "ue-card:" + key;
  assert(world.world.card.shown(), "no card to close");
  const since = panelWorld.scene.revision;
  const [x, y, w, h] = CARD_FRAME_CONTROLS.close;
  assert(world.selectEvent(selectOn(id, [(x + w / 2) / WORLD_CARD.width, (y + h / 2) / (WORLD_CARD.height + WORLD_CARD.header)])), "the select on close did nothing");
  await waitFor(async () => { await world.world.card.ready(); return !world.world.card.shown(); }, 4000);
  assert(changesOf(panelWorld.scene, since, "entity-removed", id).length === 1, "close did not remove the card's entity");
  let kept = true;
  try { panelWorld.scene.asset("extensions", "images", id); } catch { kept = false; }
  assert(!kept, "the card's image is still in the Scene after close");
  assert(world.panels.selected === null, "the page panel still shows " + world.panels.selected + " after close in the world");
});

await run("world-card-hostile", async () => {
  mustWorld();
  const record = coffee(), key = keyOfRecord(record), id = "ue-card:" + key;
  await world.select(record);
  await waitFor(async () => { await world.world.card.ready(); return world.world.card.shown(); }, 4000);
  const since = panelWorld.scene.revision;
  world.panels.receive(key, { kind: "panel-set", size: "card", document: '<div style="height: 200px; background-color: #d01818">Reduced</div><script>window.__ranHostile = 1</script>' });
  await waitFor(async () => { await world.world.card.ready(); return changesOf(panelWorld.scene, since, "image", id).length; }, 4000);
  const card = world.panels.cardOf(key);
  assert(card && card.refused, "the hostile card was not refused: " + JSON.stringify(card && { parts: !!card.parts, refused: card.refused }));
  const image = panelWorld.scene.asset("extensions", "images", id);
  const plain = pixelAt(image, 300, 200), want = [20, 26, 38];
  assert(plain.every((value, at) => Math.abs(value - want[at]) <= 3), "the surface shows " + JSON.stringify(plain) + " at (300, 200), not the host's plain card " + JSON.stringify(want));
  assert(!window.__ranHostile, "the hostile document ran");
});

await run("ext-objects-in-scene", async () => {
  const boxWorld = await sceneWorld(WORLD_PATH);
  const since = boxWorld.scene.revision;
  const result = await mountWowExtensions(boxWorld.nodes, THREE, { loadExtension: wrapped, worldUrl: boxWorld.url, pageOrigin: location.origin, loadGltf, fetch: countingFetch, document, scene: boxWorld.scene, include: includeStub });
  try {
    const record = result.records.find((item) => item.label === "ue-box");
    const includedBefore = includes.length;
    assert(!includes.length || includes.every((item) => !/ue-box/.test(item.id)), "an include of ue-box resolved before it started: " + JSON.stringify(includes));
    await result.select(record);
    assert(record.status === "mounted", "ue-box did not run: " + record.status + " at " + record.stage + ": " + record.error);
    const nodeIds = idsOf(boxWorld.scene).filter((id) => id.startsWith("ue-node:ue-box#") && !id.includes("/"));
    assert(nodeIds.length === 1, "no ue-node entity for Box under ue-box in the extensions layer: " + JSON.stringify(idsOf(boxWorld.scene)));
    const node = boxWorld.scene.get(ext(nodeIds[0])), container = boxWorld.scene.get(ext(node.parent));
    assert(container.attach && container.attach.id === record.node.carrier_ref.id, "the Box is not under the carrying node: " + JSON.stringify(container.attach));
    const hostNode = record.extension.nodes.find((item) => String(item.composed) === String(node.extras.ue.composed));
    const modelUri = hostNode && hostNode.reference ? new URL(hostNode.reference, boxWorld.url).href : null;
    assert(modelUri && node.components.include && node.components.include.uri === modelUri, "the Box has no include of its model " + modelUri + ": " + JSON.stringify(node.components));
    assert(includes.length > includedBefore, "the Box's model was not resolved after start");
    const at = boxWorld.scene.worldMatrix(ext(nodeIds[0])).slice(12, 15), carrier = boxWorld.scene.worldMatrix(record.node.carrier_ref).slice(12, 15);
    assert(same(round(at), round(carrier.map((v, i) => v + node.transform.translation[i]))), "the Box is at " + JSON.stringify(round(at)) + ", not under its node at " + JSON.stringify(round(carrier)));
    const mark = boxWorld.scene.revision;
    // A position no earlier case gave this composed id (the Three case's move stays in the moved map).
    moved.set(node.extras.ue.composed, { position: [0.5, 2.25, 0.5], rotation: [0, 0, 0, 1], scale: [1, 1, 1] });
    result.sync();
    const writes = changesOf(boxWorld.scene, mark, "entity", nodeIds[0]);
    assert(writes.length === 1 && writes[0].component === "transform", "the node update is " + JSON.stringify(writes));
    moved.delete(node.extras.ue.composed);
    await result.unmount();
    assert(changesOf(boxWorld.scene, since, "entity-removed", nodeIds[0]).length === 1 || !boxWorld.scene.layers().includes("extensions"), "unmount left the Box in the Scene");
    assert(!idsOf(boxWorld.scene).length, "unmount left " + JSON.stringify(idsOf(boxWorld.scene)));
  } finally { await result.unmount(); }
});

if (renderer3) renderer3.dispose();
if (world) await world.unmount();

drawing = false;
window.__ueMountResults = results;
console.log(DONE);
`;

// The carrier of manifest-extension-runs: box-maker.wasm anchored to node 1, signed with a key made for this run.
const BOX_CARRIER = carrierManifest({
  key: newCarrierKey(), subject: "urn:osl:check:world-node:carried-box",
  module: { url: "/fixtures/extension-host/world/box-maker.wasm", integrity: "sha256-J+MEtqq8G4EwEbY5a6uiiQeUFTAXd9T4aSX6AiMsHqk=", binding: "ue-core/0" },
  attach: { kind: "world-node", anchor: "1" },
  requests: [{ capability: "ue.console.log", purpose: "log what it draws" }, { capability: "ue.scene.nodes", purpose: "draw the box" }],
});

// The carrier of manifest-signed-by: it requests a prompted token, so the mount shows its consent dialog. The subject
// holds markup, which the dialog must show as text. The fingerprint the dialog must show is computed here, apart from
// the Lab code: SHA-256 of the key's SPKI DER bytes, the first 16 hexadecimal characters in groups of four.
const SIGNED_BY_KEY = newCarrierKey();
const SIGNED_BY_SUBJECT = "urn:osl:check:world-node:signed-by<i>x</i>";
const SIGNED_BY_CARRIER = carrierManifest({
  key: SIGNED_BY_KEY, subject: SIGNED_BY_SUBJECT,
  module: { url: "/fixtures/extension-host/world/storage-user.wasm", integrity: "sha256-TX9uK+tiLOEoCoJMP+b1qDjK7TmKBg5iYe4FhhJQ+bI=", binding: "ue-core/0" },
  attach: { kind: "world-node", anchor: "1" },
  requests: [{ capability: "ue.console.log", purpose: "log" }, { capability: "ue.storage.local", purpose: "keep signed notes" }],
});
const SIGNED_BY_FINGERPRINT = createHash("sha256").update(SIGNED_BY_KEY.publicKey.export({ type: "spki", format: "der" })).digest("hex").slice(0, 16).match(/.{4}/g).join(" ");

const TIMER_FETCHER_BYTES = UE_TEST_MODULES.ueTimerFetcher({ every: 600 });
const TIMER_FETCHER_INTEGRITY = await integrityOf(TIMER_FETCHER_BYTES);
const engageWorld = (netOrigin) => ({
  spatialID: "extension-qd4-engage-world",
  title: "Extension QD-4 engage world",
  root: 0,
  nodes: [
    { id: 0, label: "extension-qd4-engage-world", children: [1], localTransform: [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1] },
    {
      id: 1, parent: 0, label: "timer-fetcher", children: [],
      localTransform: [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, -2, 1],
      webofworlds_extension: {
        universal_extensions: [{
          module: { url: "/__ue-qd4/timer-fetcher.wasm", integrity: TIMER_FETCHER_INTEGRITY, binding: "ue-core/0" },
          interface: "ue:host@0.2.0",
          attach: { kind: "world-node" },
          requests: ["ue.console.log", "ue.data.read", "ue.clock.timer", `ue.network.fetch:${netOrigin}`],
          purposes: { [`ue.network.fetch:${netOrigin}`]: "Fetch today's coffee wait time." },
          limits: {},
          data: { fetch: { url: `${netOrigin}/slow`, method: "GET", headers: [], body: null } },
          glance: { line1: "Gate 12 Coffee", line2: "Live menu", icon: "food", action: "Open" },
        }],
      },
    },
  ],
});

/** The static server (fixtures/extension-host/check-server.mjs), with this check's page. */
const startCheckServers = (netOrigin) => startServers({ port: PORT, netOrigin, pages: {
  [PAGE]: { type: ".html", body: PAGE_HTML },
  "/__ue-mount-check.mjs": { type: ".mjs", body: PAGE_SCRIPT },
  "/__ue-carrier/box-carrier.json": { type: ".json", body: JSON.stringify(BOX_CARRIER) },
  "/__ue-carrier/signed-by-carrier.json": { type: ".json", body: JSON.stringify(SIGNED_BY_CARRIER) },
  "/__ue-carrier/signed-by-expected.json": { type: ".json", body: JSON.stringify({ subject: SIGNED_BY_SUBJECT, fingerprint: SIGNED_BY_FINGERPRINT }) },
  "/__ue-qd4/timer-fetcher.wasm": { type: ".wasm", body: TIMER_FETCHER_BYTES },
  "/__ue-qd4/world-engage.json": { type: ".json", body: JSON.stringify(engageWorld(netOrigin)) },
} });

/** Runs the page once. Resolves { results: Map(id -> { id, ok, detail }), problem }, never rejects. */
async function runPage() {
  const results = new Map();
  const pageErrors = [];
  let servers = [], netServer = null, browser = null, problem = null;
  try {
    netServer = await startNetServer({ allowOrigin: `http://127.0.0.1:${PORT}` });
    servers = await startCheckServers(netServer.origin);
    const second = servers[1].address().port;
    const { default: puppeteer } = await import("puppeteer-core");
    browser = await puppeteer.launch({ executablePath: findBrowser(), headless: true, args: ["--no-first-run", "--no-default-browser-check"] });
    if (SHOT_DIR) mkdirSync(SHOT_DIR, { recursive: true });
    const page = await browser.newPage();
    await page.setViewport({ width: 1000, height: 700 });
    let done = false;
    let lastAt = Date.now();
    page.on("console", (message) => {
      const text = message.text();
      if (text.startsWith(RESULT_MARK)) {
        const result = JSON.parse(text.slice(RESULT_MARK.length));
        results.set(result.id, result);
        lastAt = Date.now();
      } else if (text === DONE_MARK) done = true;
      else if (text.startsWith("ue-mount-shot ")) {
        const name = text.slice("ue-mount-shot ".length).replace(/[^a-z0-9-]/g, "");
        lastAt = Date.now();
        page.screenshot({ path: join(SHOT_DIR, `ue-step5a-${name}.png`) })
          .catch((error) => pageErrors.push(`screenshot ${name}: ${oneLine(error)}`))
          .finally(() => page.evaluate(() => { window.__ueShotTaken = true; }).catch(() => {}));
      }
    });
    page.on("pageerror", (error) => pageErrors.push(oneLine(error)));
    const query = `second=${second}&net=${encodeURIComponent(netServer.origin)}${SHOT_DIR ? "&shots=1" : ""}`;
    const response = await page.goto(`http://127.0.0.1:${PORT}${PAGE}?${query}`, { waitUntil: "load", timeout: 30000 });
    if (!response || !response.ok()) throw new Error(`the page answered HTTP ${response && response.status()}`);
    const started = Date.now();
    while (!done && Date.now() - lastAt < STALL_MS && Date.now() - started < TOTAL_MS) await sleep(100);
    if (done) {
      const final = await Promise.race([page.evaluate(() => window.__ueMountResults || null), sleep(5000).then(() => null)]);
      if (Array.isArray(final)) for (const result of final) results.set(result.id, result);
    } else {
      problem = `the page did not finish: no case result for ${Math.round((Date.now() - lastAt) / 1000)} s`;
    }
  } catch (error) {
    problem = oneLine(error);
  } finally {
    await stopBrowser(browser);
    for (const server of servers) await stopServer(server);
    if (netServer) await netServer.close();
  }
  if (pageErrors.length) problem = `${problem ? `${problem}; ` : ""}page errors: ${pageErrors.slice(0, 3).join(" | ")}`;
  return { results, problem };
}

const CASES = [
  ["ext-mount-rp1", "An object ue-node:Stool exists under the rp1-stool node group with reference assets/Stool.glb"],
  ["ext-mount-ue-core", "An object ue-node:Box exists under the ue-box node group at the node's composed position"],
  ["ext-integrity-visible", "bad-hash starts no worker, and its marker is labeled integrity"],
  ["ext-cross-origin-refused", "The world loaded from a second origin refuses every extension at stage origin and fetches no module"],
  ["manifest-extension-runs", "A node that points to a valid signed carrier runs its extension, and ue-node:Box appears under the carrying node"],
  ["manifest-signed-by", "A carrier extension that requests a prompted token shows a dialog whose \"Signed by\" line holds the carrier subject and the key fingerprint, as plain text"],
  ["ext-consent-pending", "wants-panel runs and makes its box, ue.ui.panel is granted by host policy, ue.input.pointer is not granted, and the summary lists it as needing consent"],
  ["ext-transform-follows", "A node-set-transform from an extension moves its object"],
  ["ext-world-survives", "runaway is ended by the watchdog and shown as failed at init; the other nodes render and the page draws frames"],
  ["ext-unmount-clean", "After unmount() no extension worker is alive and no ue-node: object remains"],
  ["ext-consent-prompt", "The fetcher's first-use question shows its plain sentence and purpose behind ?; Not now leaves its fetch at -2, Allow lets it succeed"],
  ["ext-consent-text-safe", "A purpose holding <img src=x onerror=...> shows as text on the ? detail screen: no element is made and nothing runs"],
  ["ext-consent-remembered", "With Always (30 days) a reload grants without a question; a changed module.integrity asks again"],
  ["ext-consent-withdraw", "Withdraw in the Extensions panel makes the next fetch return -2, aborts the request in flight and removes the saved choice"],
  ["ext-pointer-events", "Clicking the pointer listener's node triggers its first-use question; after Allow a click reaches that extension only; without grant no event arrives"],
  ["engage-at-first-use", "An extension that fetches on a timer shows no question at start and one question at its first fetch, with keyboard focus and Escape as Not now"],
  ["engage-text", "The question holds the extension's label and the plain sentence, and holds no address (no scheme, no host name)"],
  ["engage-this-visit", "Allow lets the fetch through for this visit; a new page session asks again"],
  ["engage-always-until", "Always with a 1 day end date is kept across page sessions, and asks again after the date"],
  ["engage-never", "Never in this world shows no question on reload, refuses the call, and can be changed on the Who knows page"],
  ["panel-card-shown", "After its glance is selected, coffee-stand's card shows at 320 by 200 inside the host frame with its text and label; nothing shows before"],
  ["world-glance-mark", "With a Scene, each glance has one entity in the extensions layer, recorded as entity-added, attached to its node, facing the viewer, selectable, its picture holding the glance's two lines"],
  ["world-glance-select", "A select on a glance mark starts that extension and no other; a pick that is not a select starts nothing and fetches nothing"],
  ["world-card-repaint", "A second panel-set makes one image change of the card and no rebuilt object: the entity stays and the renderer keeps its object"],
  ["world-card-close", "Close in the card's host frame removes its entity (entity-removed) and its image, and the page panel closes too"],
  ["world-card-hostile", "A refused card document paints nothing of its own: the surface shows the host's plain card"],
  ["ext-objects-in-scene", "The box an extension draws is a Scene entity under the carrying node, with its model as an include resolved after start; its transform update is an entity change, and unmount removes it"],
];

const { results, problem } = await runPage();
for (const [id, says] of CASES) {
  await check(id, says, () => {
    const result = results.get(id);
    if (!result) throw new Error(`the page reported no result${problem ? ` (${problem})` : ""}`);
    if (!result.ok) throw new Error(result.detail);
  });
}

const MOUNT = "web/wow-extension-mount.mjs";
const ENTITIES = "web/wow-extension-world-entities.mjs";
const WORLD_PANEL = "web/wow-extension-world-panel.mjs";
const HOST = "runtime/extension-host/extension-host.mjs";
const CONSENT = "web/wow-extension-consent.mjs";
const SHARING = "web/wow-extension-sharing.mjs";
await finish({ checkFile: "src/wow-extension-mount-browser-check.mjs", faults: [
  { statement: "ext-mount-rp1", name: "skip the RP1 binding entry in the mount", expect: /no ue-node:Stool/,
    edits: [{ file: MOUNT, find: "  \"rp1-sneeze-call\": RP1_NODES,\n", replace: "" }] },
  { statement: "ext-mount-ue-core", name: "add nodes to the scene root instead of the carrying group", expect: /no ue-node:Box under the ue-box node group/,
    edits: [{ file: ENTITIES, find: "      if (record.group) record.group.add(container);", replace: "      let top = record.group;\n      while (top.parent) top = top.parent;\n      top.add(container);" }] },
  { statement: "ext-integrity-visible", name: "skip the hash check", expect: /bad-hash/,
    edits: [{ file: HOST, find: "if (digest !== declaration.module.integrity)", replace: "if (false)" }] },
  { statement: "ext-cross-origin-refused", name: "drop the origin rule", expect: /refused at stage origin: 0 of 5/,
    edits: [{ file: MOUNT, find: "    if (worldOrigin !== pageOrigin) return refuse(record, \"origin\",", replace: "    if (false) return refuse(record, \"origin\"," }] },
  { statement: "manifest-extension-runs", name: "the mount ignores universal_extension_manifests", expect: /the carrier's extension did not run/,
    edits: [{ file: MOUNT, find: "const carrierRefs = (node) => (Array.isArray(node.manifest_refs) ? node.manifest_refs : []);", replace: "const carrierRefs = (node) => [];" }] },
  { statement: "manifest-signed-by", name: "the detail screen omits the \"Signed by\" line", expect: /the dialog has no "Signed by" line/,
    edits: [{ file: SHARING, find: "  if (carrierSubject && signerFingerprint) {", replace: "  if (false) {" }] },
  { statement: "ext-consent-pending", name: "grant every requested token", expect: /ue\.input\.pointer was granted/,
    edits: [{ file: MOUNT, find: "const grant = requested.filter((token) => granted.has(token));", replace: "const grant = requested;" }] },
  { statement: "ext-transform-follows", name: "ignore node updates", expect: /did not move/,
    edits: [{ file: MOUNT, find: "      else if (changed(object, node)) placeNode(object, node);", replace: "      else if (false) placeNode(object, node);" }] },
  { statement: "ext-world-survives", name: "let a failure throw out of the mount pass (out of select)", expect: /the mount pass threw/,
    edits: [
      { file: MOUNT, find: "    if (!extension || !extension.ok) return failure(record, extension);", replace: "    if (!extension || !extension.ok) throw new Error(`${record.label}: ${extension && extension.error}`);" },
      { file: MOUNT, find: "    record.starting = startOne(record, record.controller.signal).catch((error) => fail(record, \"worker\", oneLine(error))).then(() => {",
        replace: "    record.starting = startOne(record, record.controller.signal).then(() => {" },
    ] },
  { statement: "ext-unmount-clean", name: "skip shutdown() in unmount()", expect: /still alive after unmount/,
    edits: [{ file: MOUNT, find: "      try { await record.extension.shutdown(); } catch {}", replace: "" }] },
  { statement: "ext-consent-prompt", name: "auto-allow every prompted token on first use", expect: /no QD-4 question was shown for the fetcher/,
    edits: [{ file: MOUNT, find: "    const answer = await consent.ask({", replace: "    const answer = { allowed: true, persist: false, decision: \"ask\", preset: \"30d\" } || await consent.ask({" }] },
  { statement: "ext-consent-text-safe", name: "insert the purpose with innerHTML", expect: /does not show as its text|made [1-9]/,
    edits: [{ file: SHARING, find: "  if (purposeText) detailBox.append(el(doc, \"div\", { style: \"margin:6px 0;color:#e2e8f0;\", text: purposeText, attrs: { \"data-qd-purpose\": \"true\" } }));",
      replace: "  if (purposeText) { const p = el(doc, \"div\", { attrs: { \"data-qd-purpose\": \"true\" } }); p.innerHTML = purposeText; detailBox.append(p); }" }] },
  { statement: "ext-consent-remembered", name: "key sharing grants without the module hash", expect: /did not show the dialog again/,
    edits: [{ file: MOUNT, find: "      integrity: effective.module.integrity,", replace: "      integrity: \"\"," }] },
  { statement: "ext-consent-withdraw", name: "withdraw only on reload", expect: /Withdraw took effect only on reload/,
    edits: [{ file: MOUNT, find: "    void applyGrant(record, [...record.host_grant]);\n", replace: "" }] },
  { statement: "ext-consent-withdraw", name: "neither the page nor the host looks at the grant again before it sends", expect: /new request\(s\) left the page after Withdraw/,
    edits: [{ file: MOUNT, find: "if (signal.aborted || !origin || unmounted || !record.grant.includes(capability)) {", replace: "if (signal.aborted || !origin || unmounted) {" },
      { file: "runtime/extension-host/bindings/ue-core.mjs", find: "if (granted(event.attachment, fetchToken(event.url))) start(event);", replace: "start(event);" }] },
  { statement: "ext-pointer-events", name: "send pointer events without the grant", expect: /without ue\.input\.pointer the listener got pointer events/,
    edits: [{ file: MOUNT, find: "    if (!record.grant.includes(POINTER_TOKEN)) {", replace: "    if (false) {" }] },
  { statement: "engage-at-first-use", name: "the question shows at start", expect: /the question showed at start/,
    edits: [{ file: MOUNT, find: "        if (isHidden() && record.extension && typeof record.extension.setPaused === \"function\") record.extension.setPaused(true);",
      replace: "        if (isHidden() && record.extension && typeof record.extension.setPaused === \"function\") record.extension.setPaused(true);\n        for (const token of record.needs_consent) handleFirstUse(record, token);" }] },
  { statement: "engage-text", name: "the token text with its address is shown", expect: /leaked a URL scheme|leaked the address or raw token/,
    edits: [{ file: SHARING, find: "  const heading = el(doc, \"h3\", {",
      replace: "  if (items.length && items[0] && (items[0].capability || typeof items[0] === \"string\")) card.append(el(doc, \"div\", { text: String(items[0].capability || items[0]) }));\n  const heading = el(doc, \"h3\", {" }] },
  { statement: "engage-this-visit", name: "the Allow answer is kept across page sessions", expect: /the Allow answer was kept across page sessions/,
    edits: [{ file: MOUNT, find: "    if (answer.persist && answer.decision === \"share\") {", replace: "    if (answer.allowed) {" }] },
  { statement: "engage-always-until", name: "no end date is applied", expect: /no end date applied/,
    edits: [{ file: SHARING, find: "    const expiresAt = Number.isFinite(expiresAtOverride) ? expiresAtOverride : at + ttlMs;",
      replace: "    const expiresAt = Number.isFinite(expiresAtOverride) ? expiresAtOverride : (preset === \"1d\" ? Number.MAX_SAFE_INTEGER : at + ttlMs);" }] },
  { statement: "engage-never", name: "never is forgotten on reload", expect: /Never in this world was forgotten/,
    edits: [{ file: SHARING, find: "    if (decision === \"ask\") {", replace: "    if (decision === \"ask\" || decision === \"deny\") {" }] },
  { statement: "panel-card-shown", name: "the mount ignores panel-set", expect: /the card is not shown/,
    edits: [{ file: MOUNT, find: "hostLoad({ fetch: trackedFetch, ...args, panel: (event) => panels.receive(key, event) })", replace: "hostLoad({ fetch: trackedFetch, ...args, panel: () => {} })" }] },
  { statement: "world-glance-mark", name: "no entity is added for a glance", expect: /no glance mark entity for/,
    edits: [{ file: MOUNT, find: "    addMarks();\n", replace: "" }] },
  { statement: "world-glance-select", name: "any pick starts it", expect: /a pick that is not a select did something/,
    edits: [{ file: MOUNT, find: "    if (!world || unmounted || !event || event.type !== \"select\" || !event.ref) return false;", replace: "    if (!world || unmounted || !event || !event.ref) return false;" }] },
  { statement: "world-card-repaint", name: "the entity is removed and added again", expect: /the card entity was removed and added again/,
    edits: [{ file: WORLD_PANEL, find: "    if (shownKey !== key) close();", replace: "    close();" }] },
  { statement: "world-card-close", name: "the image is kept", expect: /the card's image is still in the Scene after close/,
    edits: [{ file: ENTITIES, find: "        dropAsset(\"images\", id);\n", replace: "" }] },
  { statement: "world-card-hostile", name: "the reduced document is painted", expect: /the surface shows \[208,24,24\]|the hostile card was not refused/,
    edits: [{ file: "web/wow-extension-panel-filter.mjs", find: "if (!PANEL_ELEMENTS.includes(tag)) refuse(`element ${named(tag)} is not allowed`);", replace: "if (!PANEL_ELEMENTS.includes(tag)) continue;" }] },
  { statement: "ext-objects-in-scene", name: "the mount builds Three.js objects", expect: /no ue-node entity for Box under ue-box/,
    edits: [{ file: MOUNT, find: "  const drawing = scene\n", replace: "  const drawing = false\n" }] },
] });
