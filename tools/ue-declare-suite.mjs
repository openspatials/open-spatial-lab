#!/usr/bin/env node
// tools/ue-declare-suite.mjs
//
// Builds, packs (--shared-runtime=declare-host-runtime/0.7.1, strictly < 50 KB per widget), and signs
// the DW-12 five-widget rubber-canvas suite into src/fixtures/extension-host/declare/suite/:
//   1. room-poll-rc   (Room poll, icon: info)
//   2. menu-board     (Menu board, icon: food)
//   3. schedule-card  (Schedule card, icon: music)
//   4. harbor-ticket  (Harbor ticket, icon: ticket)
//   5. direction-sign (Direction sign, icon: map)
//
// TEST KEY ONLY: uses a deterministic test Ed25519 seed for reproducible local verification fixtures.
import { execFileSync } from "node:child_process";
import { createHash, createPrivateKey, createPublicKey } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { delimiter, dirname, extname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { carrierManifest } from "../src/fixtures/extension-host/carrier.mjs";
import { readCarrierManifest } from "../web/wow-extension-manifest-adapter.mjs";

const CODE_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const SUITE_DIR = join(CODE_ROOT, "src", "fixtures", "extension-host", "declare", "suite");
const CARRIERS_DIR = join(SUITE_DIR, "carriers");
const PACK_SCRIPT = join(CODE_ROOT, "tools", "ue-declare-pack.mjs");
const SHARED_RUNTIME = "declare-host-runtime/0.7.1";
const MAX_SHARED_BYTES = 50 * 1024; // 50 KiB = 51,200 bytes (DW-14/DW-12 incremental cap)

const TEST_SEED = Buffer.from("5f4e3d2c1b0a99887766554433221100a1b2c3d4e5f60718293a4b5c6d7e8f90", "hex");
const privateKey = createPrivateKey({
  key: Buffer.concat([Buffer.from("302e020100300506032b657004220420", "hex"), TEST_SEED]),
  format: "der",
  type: "pkcs8",
});
const key = { privateKey, publicKey: createPublicKey(privateKey) };

const WIDGETS = [
  {
    id: "room-poll-rc",
    file: "room-poll-rc.declare",
    nodeId: 1,
    position: [-2.4, 0, -2.4],
    glance: { line1: "Room poll", line2: "Panels in Declare?", icon: "info", action: "Vote" },
    purpose: "show the rubber-canvas room poll widget",
    rubberCanvas: {
      levels: { glasses: ["mark", "glance", "detail"], headset: ["mark", "glance", "step", "detail"], page: ["glance", "step", "detail"] },
      parts: [{ id: "ring", carryOver: ["mark", "glance", "step", "detail"] }, { id: "actions", carryOver: ["step", "detail"] }],
      sentences: { glance: ["Panels in Declare?"], detail: ["Panels in Declare for the next release?"] },
      bindings: [{ key: "yes", kind: "rolling-count" }, { key: "later", kind: "rolling-count" }],
      people: [],
      fillsView: { minClearancePx: 48, anchor: "bottom-left" },
      gestures: { primary: "select", dismiss: "escape" },
    },
  },
  {
    id: "menu-board",
    file: "menu-board.declare",
    nodeId: 2,
    position: [-1.2, 0, -2.5],
    glance: { line1: "Menu board", line2: "Harbor counter · until 21:00", icon: "food", action: "Order" },
    purpose: "show the harbor coffee and pastry menu board",
    rubberCanvas: {
      levels: { glasses: ["mark", "glance", "detail"], headset: ["mark", "glance", "step", "detail"], page: ["glance", "step", "detail"] },
      parts: [{ id: "ring", carryOver: ["mark", "glance", "step", "detail"] }, { id: "queue-bar", carryOver: ["step", "detail"] }],
      sentences: { glance: ["Harbor counter · until 21:00"], detail: ["Hot drinks and fresh harbor pastries."] },
      bindings: [{ key: "orders", kind: "rolling-count" }],
      people: [],
      fillsView: { minClearancePx: 48, anchor: "bottom-left" },
      gestures: { primary: "select", dismiss: "escape" },
    },
  },
  {
    id: "schedule-card",
    file: "schedule-card.declare",
    nodeId: 3,
    position: [0.0, 0, -2.6],
    glance: { line1: "Schedule card", line2: "19:30 Lantern launch", icon: "music", action: "Times" },
    purpose: "show the evening harbor event schedule",
    rubberCanvas: {
      levels: { glasses: ["mark", "glance", "detail"], headset: ["mark", "glance", "step", "detail"], page: ["glance", "step", "detail"] },
      parts: [{ id: "ring", carryOver: ["mark", "glance", "step", "detail"] }, { id: "timeline", carryOver: ["step", "detail"] }],
      sentences: { glance: ["19:30 Lantern launch"], detail: ["Tonight at Lamplight Harbor · 3 sessions."] },
      bindings: [{ key: "slotIndex", kind: "spring-step" }],
      people: [],
      fillsView: { minClearancePx: 48, anchor: "bottom-left" },
      gestures: { primary: "select", dismiss: "escape" },
    },
  },
  {
    id: "harbor-ticket",
    file: "harbor-ticket.declare",
    nodeId: 4,
    position: [1.2, 0, -2.5],
    glance: { line1: "Harbor ticket", line2: "Lantern Ferry · Pier 4", icon: "ticket", action: "Pass" },
    purpose: "show the local harbor ferry entry pass",
    rubberCanvas: {
      levels: { glasses: ["mark", "glance", "detail"], headset: ["mark", "glance", "step", "detail"], page: ["glance", "step", "detail"] },
      parts: [{ id: "ring", carryOver: ["mark", "glance", "step", "detail"] }, { id: "pass", carryOver: ["step", "detail"] }],
      sentences: { glance: ["Lantern Ferry · Pier 4"], detail: ["Boards 20:00 – 20:25 · Gate B."] },
      bindings: [{ key: "guests", kind: "rolling-count" }, { key: "checkedIn", kind: "spring-toggle" }],
      people: [],
      fillsView: { minClearancePx: 48, anchor: "bottom-left" },
      gestures: { primary: "select", dismiss: "escape" },
    },
  },
  {
    id: "direction-sign",
    file: "direction-sign.declare",
    nodeId: 5,
    position: [2.4, 0, -2.4],
    glance: { line1: "Direction sign", line2: "East Pier · 40 m ahead", icon: "map", action: "Guide" },
    purpose: "show harbor landmark directions and step-free routes",
    rubberCanvas: {
      levels: { glasses: ["mark", "glance", "detail"], headset: ["mark", "glance", "step", "detail"], page: ["glance", "step", "detail"] },
      parts: [{ id: "ring", carryOver: ["mark", "glance", "step", "detail"] }, { id: "compass", carryOver: ["step", "detail"] }],
      sentences: { glance: ["East Pier · 40 m ahead"], detail: ["Step-free boardwalk and landmark routes."] },
      bindings: [{ key: "destIndex", kind: "spring-step" }, { key: "guiding", kind: "spring-toggle" }],
      people: [],
      fillsView: { minClearancePx: 48, anchor: "bottom-left" },
      gestures: { primary: "select", dismiss: "escape" },
    },
  },
];

function isFile(p) {
  try { return existsSync(p) && statSync(p).isFile(); } catch { return false; }
}

function resolveDeclarec() {
  for (const envName of ["OSL_DECLAREC", "DECLAREC"]) {
    if (process.env[envName] && isFile(process.env[envName])) return resolve(process.env[envName]);
  }
  for (const dir of String(process.env.PATH || "").split(delimiter)) {
    for (const bin of ["declarec", "declarec.mjs"]) {
      const c = join(dir, bin);
      if (isFile(c)) return c;
    }
  }
  throw new Error("declarec not found; set OSL_DECLAREC or place declarec on PATH");
}

function runDeclarec(declarecPath, sourceFile, rawDir) {
  const args = [sourceFile, "-o", rawDir, "--render=dom", "--kernel=js"];
  const isNode = [".mjs", ".js", ".cjs"].includes(extname(declarecPath).toLowerCase());
  execFileSync(isNode ? process.execPath : declarecPath, isNode ? [declarecPath, ...args] : args, {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  });
}

async function main() {
  const declarecPath = resolveDeclarec();
  mkdirSync(CARRIERS_DIR, { recursive: true });
  const tmpRaw = join(SUITE_DIR, ".tmp-raw");
  const report = [];
  const worldNodes = [
    {
      id: 0,
      label: "declare-dw12-suite-world",
      children: WIDGETS.map((w) => w.nodeId),
      localTransform: [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1],
    },
  ];

  for (const w of WIDGETS) {
    const srcFile = join(SUITE_DIR, w.file);
    const rawDir = join(tmpRaw, w.id);
    rmSync(rawDir, { recursive: true, force: true });
    mkdirSync(rawDir, { recursive: true });
    runDeclarec(declarecPath, srcFile, rawDir);

    const bundleName = `${w.id}.shared.declare-ui.js`;
    const bundlePath = join(SUITE_DIR, bundleName);
    const packOut = execFileSync(process.execPath, [PACK_SCRIPT, `--shared-runtime=${SHARED_RUNTIME}`, rawDir, bundlePath], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    });
    const packed = JSON.parse(packOut);
    if (packed.bytes >= MAX_SHARED_BYTES) {
      throw new Error(`${bundleName}: ${packed.bytes} bytes exceeds DW-14/DW-12 50 KiB cap (${MAX_SHARED_BYTES})`);
    }
    const bytes = readFileSync(bundlePath);
    const integrity = `sha256-${createHash("sha256").update(bytes).digest("base64")}`;
    if (integrity !== packed.integrity) throw new Error(`${bundleName}: integrity mismatch`);

    const manifest = carrierManifest({
      key,
      id: `urn:uuid:dw12-suite-${w.id}`,
      facetId: `urn:osl:dw12-suite:facet:${w.id}`,
      subject: `urn:osl:dw12-suite:world-node:${w.id}`,
      module: {
        url: `../${bundleName}`,
        integrity,
        binding: "declare-ui/0",
        runtime: SHARED_RUNTIME,
      },
      attach: { kind: "world-node" },
      requests: [{ capability: "ue.ui.panel", purpose: w.purpose }],
      issuedAt: "2026-12-01T00:00:00.000Z",
      expiresAt: "2027-12-01T00:00:00.000Z",
      glance: w.glance,
      rubberCanvas: w.rubberCanvas,
    });
    const carrierText = `${JSON.stringify(manifest, null, 2)}\n`;
    const check = await readCarrierManifest({
      manifestUrl: `http://127.0.0.1/fixtures/extension-host/declare/suite/carriers/${w.id}.json`,
      nodeId: w.nodeId,
      fetch: async () => ({ ok: true, status: 200, text: async () => carrierText }),
    });
    if (!check.ok || !check.extensions.length || !check.extensions[0].ok) {
      throw new Error(`carrier validation failed for ${w.id}: ${JSON.stringify(check)}`);
    }
    writeFileSync(join(CARRIERS_DIR, `${w.id}.json`), carrierText);

    const [x, y, z] = w.position;
    worldNodes.push({
      id: w.nodeId,
      label: w.id,
      parent: 0,
      children: [],
      localTransform: [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, x, y, z, 1],
      webofworlds_extension: {
        universal_extension_manifests: [{ url: `carriers/${w.id}.json` }],
      },
    });
    report.push({ id: w.id, bundle: bundleName, bytes: packed.bytes, integrity, runtime: SHARED_RUNTIME });
  }
  rmSync(tmpRaw, { recursive: true, force: true });

  const world = {
    spatialID: "declare-dw12-suite-world",
    title: "DW-12 Five Signed Rubber-Canvas Widgets",
    _note: "DW-12 test world: five signed Declare widgets sharing the host-pinned Declare v0.7.1 runtime (< 50 KB each) on the approved rubber-canvas theme. TEST KEY ONLY.",
    root: 0,
    nodes: worldNodes,
  };
  writeFileSync(join(SUITE_DIR, "declare-world-suite.json"), `${JSON.stringify(world, null, 2)}\n`);
  console.log(JSON.stringify({ ok: true, sharedRuntime: SHARED_RUNTIME, widgets: report }, null, 2));
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
