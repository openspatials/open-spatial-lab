#!/usr/bin/env node
// tools/ue-declare-fixture.mjs
//
// Writes the Declare widget's test world: the packed module (tools/ue-declare-pack.mjs output), one signed carrier
// manifest that declares it as a Universal Extension (binding declare-ui/0, the profile's facet shape) and a world with
// one node that points to that carrier. TEST KEY ONLY: the Ed25519 key comes from a fixed test seed written below, so
// the fixture is the same on every run; it is not a signing key for anything real.
//
//   node tools/ue-declare-fixture.mjs <packed-module.js>
// Writes src/fixtures/extension-host/declare/{room-poll.declare-ui.js, carriers/room-poll.json, declare-world.json}, and
// a second carrier for the same module that asks for two surfaces of its own beside the
// card, carriers/room-poll-surfaces.json, with its world declare-world-surfaces.json: a wide bent panel fixed beside the
// node, and a small panel kept in front of the viewer (low left). The Thursday world and carrier are unchanged.
import { copyFileSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createHash, createPrivateKey, createPublicKey } from "node:crypto";
import { fileURLToPath } from "node:url";
import { carrierManifest } from "../src/fixtures/extension-host/carrier.mjs";

const TEST_SEED = Buffer.from("cc7fed68393d0f137fbc0a85221d2e792ae3fefb2ab10da3372984f32517a194", "hex");
const privateKey = createPrivateKey({ key: Buffer.concat([Buffer.from("302e020100300506032b657004220420", "hex"), TEST_SEED]), format: "der", type: "pkcs8" });
const key = { privateKey, publicKey: createPublicKey(privateKey) };

const input = process.argv[2];
if (!input) { console.error("usage: node tools/ue-declare-fixture.mjs <packed-module.js>"); process.exit(2); }
const out = fileURLToPath(new URL("../src/fixtures/extension-host/declare/", import.meta.url));
mkdirSync(`${out}carriers`, { recursive: true });
copyFileSync(input, `${out}room-poll.declare-ui.js`);
const bytes = readFileSync(`${out}room-poll.declare-ui.js`);
const integrity = `sha256-${createHash("sha256").update(bytes).digest("base64")}`;

const manifest = carrierManifest({
  key,
  id: "urn:uuid:7b1e4c0a-declare-room-poll-test",
  facetId: "urn:osl:declare-test:facet:room-poll",
  subject: "urn:osl:declare-test:world-node:room-poll",
  module: { url: "../room-poll.declare-ui.js", integrity, binding: "declare-ui/0" },
  attach: { kind: "world-node" },
  requests: [{ capability: "ue.ui.panel", purpose: "show the room poll" }],
  issuedAt: "2026-12-01T00:00:00.000Z",
  expiresAt: "2027-12-01T00:00:00.000Z",
  glance: { line1: "Room poll", line2: "Panels in Declare?", icon: "info", action: "Vote" },
});
writeFileSync(`${out}carriers/room-poll.json`, `${JSON.stringify(manifest, null, 2)}\n`);

// The same widget, its own surfaces asked for in the signed carrier (DW-09).
const SURFACES = [
  { name: "wall", anchor: "node", offset: [2.3, 1.5, -0.6], width: 1.6, facing: "fixed", curve: 2.4 },
  { name: "wrist", anchor: "viewer", offset: [-0.26, -0.12, -0.7], width: 0.2 },
];
const withSurfaces = carrierManifest({
  key,
  id: "urn:uuid:7b1e4c0a-declare-room-poll-surfaces-test",
  facetId: "urn:osl:declare-test:facet:room-poll-surfaces",
  subject: "urn:osl:declare-test:world-node:room-poll-surfaces",
  module: { url: "../room-poll.declare-ui.js", integrity, binding: "declare-ui/0" },
  attach: { kind: "world-node" },
  requests: [{ capability: "ue.ui.panel", purpose: "show the room poll" }],
  issuedAt: "2026-12-01T00:00:00.000Z",
  expiresAt: "2027-12-01T00:00:00.000Z",
  glance: { line1: "Room poll", line2: "On three surfaces", icon: "info", action: "Vote" },
  surfaces: SURFACES,
});
writeFileSync(`${out}carriers/room-poll-surfaces.json`, `${JSON.stringify(withSurfaces, null, 2)}\n`);

const identity = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];
const world = {
  spatialID: "declare-widget-test-world",
  title: "Declare widget test world",
  _note: "Declare widget test world: one node carries a signed carrier manifest whose extension facet declares a Declare widget (binding declare-ui/0). Test key only.",
  root: 0,
  nodes: [
    { id: 0, label: "declare-widget-test-world", children: [1], localTransform: identity },
    {
      id: 1, label: "room-poll", parent: 0, children: [],
      localTransform: [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, -1.5, 0, -2, 1],
      webofworlds_extension: { universal_extension_manifests: [{ url: "carriers/room-poll.json" }] },
    },
  ],
};
writeFileSync(`${out}declare-world.json`, `${JSON.stringify(world, null, 2)}\n`);
const surfacesWorld = {
  ...world,
  spatialID: "declare-widget-surfaces-world",
  title: "Declare widget surfaces world",
  _note: "Declare surfaces test world: the Declare test world whose one node carries a signed carrier (test key) that asks for two surfaces of its own beside the card: a wide bent panel fixed beside the node and a small panel kept in front of the viewer. Opened only by URL; it is not in the worlds list.",
  nodes: world.nodes.map((node) => (node.id === 1 ? { ...node, webofworlds_extension: { universal_extension_manifests: [{ url: "carriers/room-poll-surfaces.json" }] } } : node)),
};
writeFileSync(`${out}declare-world-surfaces.json`, `${JSON.stringify(surfacesWorld, null, 2)}\n`);
console.log(JSON.stringify({ integrity, bytes: bytes.length, carrier: `${out}carriers/room-poll.json`, world: `${out}declare-world.json`,
  surfacesCarrier: `${out}carriers/room-poll-surfaces.json`, surfacesWorld: `${out}declare-world-surfaces.json`,
  testKeySpki: manifest.signature.publicKeySpkiB64 }, null, 2));
