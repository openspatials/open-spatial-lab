// Conformance kit checks for presence-sync/1 across neutral ENGINE/net/,
// world-server /presence WebSocket relay, web transport & quarantine, and
// in-place "visitors" Scene sync for all 3 modular body providers across Three.js & Filament.
//   node src/presence-sync-kit-check.mjs

import assert from "node:assert/strict";
import crypto from "node:crypto";
import { createRequire } from "node:module";
import { existsSync, readFileSync, realpathSync } from "node:fs";
import net from "node:net";
import { dirname, join, resolve } from "node:path";
import { register } from "node:module";
import { fileURLToPath } from "node:url";
import { nodeChecks } from "../tools/behavior/node-checks.mjs";

register("../tools/renderer/node-fixture-loader.mjs", import.meta.url);
const THREE = await import("three");
const require = createRequire(import.meta.url);

const CODE = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const ENGINE = "../runtime/scene-core/public/";

const {
  BODY_KIND_TO_SCENE_REP,
  DEFAULT_INTEREST_POLICY,
  DEFAULT_INTERPOLATION_CONFIG,
  DEFAULT_LIFECYCLE_CONFIG,
  DEFAULT_VISITOR_ID_POLICY,
  PRESENCE_SYNC_SCHEMA,
  buildPresenceCapabilities,
  isUnitQuat,
  validateExpressionDelta,
  validateInterpolationConfig,
  validatePoseSnapshot,
  validateVisitorIdPolicy,
} = await import(`${ENGINE}net/presence-contract.mjs`);
const {
  createUplinkRateLimiter,
  packExpressionDelta,
  packPoseSnapshot,
  packSmallestThreeQuat,
  quatAngularDistanceRad,
  unpackPoseSnapshot,
  unpackSmallestThreeQuat,
} = await import(`${ENGINE}net/pose-quantizer.mjs`);
const {
  createInterpolationBuffer,
  resolveVisitorOverlap,
  slerpQuat,
} = await import(`${ENGINE}net/interpolation-buffer.mjs`);
const {
  createLifecycleRegistry,
  evaluateCrowdInterest,
  selectLodTier,
  validateInterestManagement,
} = await import(`${ENGINE}net/interest-policy.mjs`);
const {
  assertVisitorsWriterBoundary,
  createPresenceClient,
} = await import(`${ENGINE}net/presence-client.mjs`);

const { createScene } = await import(`${ENGINE}scene/scene.mjs`);
const { createRenderAdapterRegistry } = await import(`${ENGINE}render-adapter/registry.mjs`);
const {
  createGlbBodyProvider,
  createProceduralBodyProvider,
  PROCEDURAL_BODY_PRESETS,
  createRagdollSplatBodyProvider,
  sha256DigestSRI,
} = await import(`${ENGINE}process/bodies/index.mjs`);

const { createLivePresenceTransport } = await import("../web/live-adapter-presence-transport.mjs");
const { createVisitorsLayerPeerSync } = await import("../web/peer-avatar-presentation.mjs");
const { createServer } = require("../runtime/world-server/src/server.js");

const { check, finish } = nodeChecks("presence-sync-kit");

function locatePresenceDocsDir() {
  const candidates = [
    process.env.PRESENCE_SPEC_DIR,
    resolve(CODE, "docs", "engine", "presence-and-networking"),
    resolve(CODE, "..", "..", "..", "docs", "engine", "presence-and-networking"),
  ].filter(Boolean);
  const nm = join(CODE, "node_modules");
  if (existsSync(nm)) {
    candidates.push(resolve(realpathSync(nm), "..", "..", "..", "..", "docs", "engine", "presence-and-networking"));
  }
  return candidates.find((dir) => existsSync(join(dir, "presence-sync-1.schema.json"))) ?? null;
}

const PRESENCE_DOCS_DIR = locatePresenceDocsDir();

const IDENTITY_TRANSFORM = Object.freeze({ translation: [0, 0, 0], rotation: [0, 0, 0, 1], scale: [1, 1, 1] });
const WORLD_GREY = Object.freeze({
  model: "classic",
  colorSpace: "linear",
  diffuseColor: [0.45, 0.48, 0.52],
  emissiveColor: [0, 0, 0],
  ambientIntensity: 0.25,
  specularColor: [0, 0, 0],
  shininess: 0.2,
  transparency: 0,
  doubleSided: false,
});

function makeWorldFloorScene() {
  const scene = createScene();
  scene.addLayer({
    kind: "content",
    role: "world",
    visible: true,
    placement: IDENTITY_TRANSFORM,
    source: { uri: "kit:presence-sync-world", format: "kit" },
    navigation: null,
    environment: null,
    entities: [{
      id: "world-floor",
      name: "world-floor",
      parent: null,
      transform: IDENTITY_TRANSFORM,
      components: { mesh: { primitives: [{ geometry: "floor-box", material: "floor-grey" }] } },
      source: null,
      extras: {},
    }],
    assets: {
      geometries: { "floor-box": { type: "box", size: [12, 0.1, 12] } },
      materials: { "floor-grey": WORLD_GREY },
      textures: {},
      images: {},
    },
  }, { name: "world" });
  return scene;
}

class HeadlessThreeRenderer {
  constructor() {
    this.domElement = { style: {}, parentNode: null };
    this.shadowMap = {};
    this.draws = 0;
    this.target = null;
    this.color = new THREE.Color(0);
  }
  getContext() { return {}; }
  setPixelRatio() {}
  setSize() {}
  render() { this.draws += 1; }
  dispose() { this.disposed = true; }
  getRenderTarget() { return this.target; }
  setRenderTarget(t) { this.target = t; }
  getClearColor(c) { return c.copy(this.color); }
  getClearAlpha() { return 1; }
  setClearColor(c) { this.color.copy(c); }
}

const HEADLESS_THREE = { ...THREE, WebGLRenderer: HeadlessThreeRenderer };
const createCanvas = () => ({
  width: 64,
  height: 64,
  getContext: (kind) => (kind === "2d" ? {
    font: "", textBaseline: "", fillStyle: "",
    measureText: (s) => ({ width: Math.max(8, String(s).length * 24) }),
    clearRect() {}, fillText() {},
  } : null),
});
const makeContainer = (width = 800, height = 600) => ({
  clientWidth: width,
  clientHeight: height,
  children: [],
  appendChild(node) { this.children.push(node); return node; },
  removeChild(node) { this.children = this.children.filter((n) => n !== node); return node; },
});

function buildAllThreeBodyBundles() {
  const glbBytes = readFileSync(join(CODE, "web/assets/actionforge/characters/amy/amy.glb"));
  const glbProvider = createGlbBodyProvider();
  const glbRes = glbProvider.provide(
    {
      avatarId: "visitor-amy",
      bodyKind: "glb-body",
      roleSet: "vrm-humanoid/1",
      glbSource: {
        modelRef: {
          uri: "assets/actionforge/characters/amy/amy.glb",
          digestSRI: sha256DigestSRI(glbBytes),
          mediaType: "model/gltf-binary",
          bytes: glbBytes.byteLength,
        },
      },
    },
    { seed: 7, targetHeight_m: 1.66 },
    { glbBytes },
  );

  const procProvider = createProceduralBodyProvider();
  const procRes = procProvider.provide(
    {
      avatarId: "visitor-proc",
      bodyKind: "procedural-body",
      roleSet: "vrm-humanoid/1",
      proceduralParams: { ...PROCEDURAL_BODY_PRESETS["tall-swimmer"], subdivisionLevel: 0 },
    },
    { seed: 11 },
  );
  // Append canonical expression morphTargets alongside any procedural body morphs.
  const procBundle = structuredClone(procRes.sceneAvatar);
  const gKey = procBundle.generatedMeshKey;
  const gAsset = procBundle.assets.geometries[gKey];
  const posLen = gAsset.attributes.POSITION.length;
  const happyDelta = new Float32Array(posLen);
  const aaDelta = new Float32Array(posLen);
  happyDelta[1] = 0.02;
  aaDelta[1] = -0.02;
  const existingTargets = Array.isArray(gAsset.morphTargets) ? gAsset.morphTargets : [];
  const existingWeights = gAsset.morphWeights ? Array.from(gAsset.morphWeights) : existingTargets.map(() => 0);
  gAsset.morphTargets = [
    ...existingTargets,
    { name: "happy", POSITION: happyDelta },
    { name: "aa", POSITION: aaDelta },
  ];
  gAsset.morphWeights = Float32Array.from([...existingWeights, 0, 0]);

  const splatProvider = createRagdollSplatBodyProvider();
  const splatRes = splatProvider.provide(
    {
      avatarId: "visitor-splat",
      bodyKind: "ragdoll-splat-body",
      roleSet: "vrm-humanoid/1",
      ragdollSplatSource: {
        splatAssetRef: {
          uri: "assets/splats/visitor-splat.ksplat",
          digestSRI: sha256DigestSRI("splat:visitor-splat"),
          mediaType: "application/octet-stream",
          bytes: 2048,
        },
        splatFormat: "ksplat",
        ragdollRigRef: {
          uri: "assets/splats/visitor-splat.ragdoll.json",
          digestSRI: sha256DigestSRI("rig:visitor-splat"),
          mediaType: "application/json",
          bytes: 512,
        },
        bindingKind: "rigid-proxies",
        totalMass_kg: 70,
      },
    },
    { seed: 19 },
  );

  return { glbBundle: glbRes.sceneAvatar, procBundle, splatBundle: splatRes.sceneAvatar };
}

/** Minimal RFC6455 loopback client implementing the browser WebSocket event surface on 127.0.0.1. */
function createLoopbackWebSocket(urlString, headers = {}) {
  const parsed = new URL(urlString);
  const listeners = new Map();
  const client = {
    readyState: 0,
    addEventListener(type, fn) {
      if (!listeners.has(type)) listeners.set(type, []);
      listeners.get(type).push(fn);
    },
    send(text) {
      const payload = Buffer.from(String(text), "utf8");
      const mask = crypto.randomBytes(4);
      let hdr;
      if (payload.length < 126) {
        hdr = Buffer.alloc(2);
        hdr[1] = 0x80 | payload.length;
      } else if (payload.length < 65536) {
        hdr = Buffer.alloc(4);
        hdr[1] = 0x80 | 126;
        hdr.writeUInt16BE(payload.length, 2);
      } else {
        hdr = Buffer.alloc(10);
        hdr[1] = 0x80 | 127;
        hdr.writeUInt32BE(0, 2);
        hdr.writeUInt32BE(payload.length, 6);
      }
      hdr[0] = 0x81;
      const masked = Buffer.from(payload);
      for (let i = 0; i < masked.length; i += 1) masked[i] ^= mask[i % 4];
      sock.write(Buffer.concat([hdr, mask, masked]));
    },
    close() {
      client.readyState = 3;
      try {
        sock.write(Buffer.from([0x88, 0x80, 0, 0, 0, 0]));
        sock.end();
      } catch {}
    },
  };

  function emit(type, event) {
    for (const fn of listeners.get(type) || []) fn(event);
  }

  let upgraded = false;
  let buf = Buffer.alloc(0);
  const key = crypto.randomBytes(16).toString("base64");
  const sock = net.connect(Number(parsed.port), parsed.hostname, () => {
    const extra = Object.entries(headers).map(([k, v]) => `${k}: ${v}\r\n`).join("");
    sock.write(
      `GET ${parsed.pathname}${parsed.search} HTTP/1.1\r\n` +
      `Host: ${parsed.host}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n` +
      `Sec-WebSocket-Key: ${key}\r\nSec-WebSocket-Version: 13\r\n${extra}\r\n`,
    );
  });

  sock.on("data", (chunk) => {
    buf = Buffer.concat([buf, chunk]);
    if (!upgraded) {
      const idx = buf.indexOf("\r\n\r\n");
      if (idx < 0) return;
      const head = buf.slice(0, idx).toString("utf8");
      buf = buf.slice(idx + 4);
      if (!head.startsWith("HTTP/1.1 101")) {
        client.readyState = 3;
        emit("error", { message: head.split("\r\n")[0] });
        emit("close", { code: 1006, head });
        sock.destroy();
        return;
      }
      upgraded = true;
      client.readyState = 1;
      emit("open", {});
    }
    while (buf.length >= 2) {
      const opcode = buf[0] & 0x0f;
      let len = buf[1] & 0x7f;
      let at = 2;
      if (len === 126) {
        if (buf.length < 4) return;
        len = buf.readUInt16BE(2);
        at = 4;
      } else if (len === 127) {
        if (buf.length < 10) return;
        len = Number(buf.readBigUInt64BE(2));
        at = 10;
      }
      if (buf.length < at + len) return;
      const payload = buf.slice(at, at + len);
      buf = buf.slice(at + len);
      if (opcode === 0x8) {
        client.readyState = 3;
        emit("close", { code: payload.length >= 2 ? payload.readUInt16BE(0) : 1000 });
        sock.destroy();
        return;
      }
      if (opcode === 0x1) emit("message", { data: payload.toString("utf8") });
    }
  });
  sock.on("close", () => {
    if (client.readyState !== 3) {
      client.readyState = 3;
      emit("close", { code: 1006 });
    }
  });
  sock.on("error", (err) => emit("error", err));
  return client;
}

function waitUntil(predicate, timeoutMs = 2000, label = "condition") {
  return new Promise((resolvePromise, reject) => {
    const start = Date.now();
    const timer = setInterval(() => {
      try {
        const res = predicate();
        if (res) {
          clearInterval(timer);
          resolvePromise(res);
          return;
        }
      } catch (e) {
        clearInterval(timer);
        reject(e);
        return;
      }
      if (Date.now() - start > timeoutMs) {
        clearInterval(timer);
        reject(new Error(`Timeout after ${timeoutMs}ms waiting for ${label}`));
      }
    }, 10);
  });
}

function validateJsFixtureDocument(doc) {
  const faults = [];
  if (doc.schema !== PRESENCE_SYNC_SCHEMA) faults.push("schema-mismatch");
  const sessionMode = doc.sessionMode;
  const tKind = doc.transport?.kind;
  const origins = doc.transport?.origins || [];
  if (sessionMode === "live-world") {
    if (tKind === "broadcast-channel" || origins.some((o) => String(o).startsWith("broadcast-channel"))) {
      faults.push("broadcast-channel-live-leak");
    }
    if (doc.transport?.localPreviewOnly !== false || doc.transport?.crossMachineVisible !== true || doc.transport?.authMode === "local-preview-none") {
      faults.push("broadcast-channel-live-leak");
    }
  } else if (sessionMode === "local-preview") {
    if (tKind !== "broadcast-channel" || doc.capabilities?.features?.liveMultiMachine?.status !== "unavailable") {
      faults.push("local-preview-mismatch");
    }
  }
  const interpCheck = validateInterpolationConfig(doc.interpolation);
  if (!interpCheck.ok) faults.push("invalid-interpolation");
  const imCheck = validateInterestManagement(doc.interestManagement);
  if (!imCheck.ok) faults.push(imCheck.fault || "unbounded-crowd-rate-or-radius");
  const priv = doc.privacy || {};
  if (priv.targetLayerOnly !== "visitors" || priv.viewerPoseLeakedToExtensions !== false || priv.viewerPoseLeakedToExternalOrigins !== false) {
    faults.push("cross-layer-write-violation");
  }
  const idCheck = validateVisitorIdPolicy(priv.visitorIdPolicy, (doc.events || []).map((e) => e.sessionVisitorId));
  if (!idCheck.ok) faults.push(idCheck.fault || "unconsented-permanent-id-correlation");
  if (doc.lifecyclePolicy?.preventHeartbeatResurrection !== true) {
    faults.push("departed-visitor-resurrection");
  }
  let lastIdx = -1;
  let lastRev = -1;
  for (const ev of doc.events || []) {
    if (ev.eventIndex <= lastIdx || ev.serverRevision < lastRev) faults.push("non-monotonic-event-order");
    lastIdx = ev.eventIndex;
    lastRev = ev.serverRevision;
    if (ev.payload?.poseSnapshot) {
      const pRes = validatePoseSnapshot(ev.payload.poseSnapshot);
      if (!pRes.ok) faults.push(pRes.fault || "invalid-pose-snapshot");
    }
    if (ev.payload?.expressionDelta) {
      const eRes = validateExpressionDelta(ev.payload.expressionDelta);
      if (!eRes.ok) faults.push(eRes.fault || "invalid-expression-delta");
    }
  }
  for (const write of doc.sceneWrites || []) {
    if (write.targetLayer !== "visitors" || write.layerRole !== "application" || write.sourceFormat !== "application" || write.writerKind !== "application" || write.writerId !== "app:visitors" || write.worldRebuilds !== 0) {
      faults.push("cross-layer-write-violation");
    }
  }
  if (doc.expectedFinalState?.worldRebuildCount !== 0) faults.push("world-rebuild-violation");
  return faults;
}

await check(
  "quantization-slerp-dead-reckoning-and-separation",
  "Smallest-three 10/12-bit + float32 quantization, sparse expression deltas, <= 30Hz cap, bounded dead-reckoning, snap/smoothing, and separation hold",
  () => {
    const yawQ = [0, Math.sin(0.55), 0, Math.cos(0.55)];
    for (const bits of [10, 12]) {
      const packed = packSmallestThreeQuat(yawQ, bits);
      const unpacked = unpackSmallestThreeQuat(packed, bits);
      assert.ok(isUnitQuat(unpacked, 1e-4));
      assert.ok(quatAngularDistanceRad(yawQ, unpacked) < (bits === 12 ? 0.001 : 0.003));
    }

    const p0 = packPoseSnapshot({
      capturedAt_ms: 1000,
      bodyKind: "glb-body",
      jointSubsetMode: "full-humanoid-15",
      root: { position_m: [1.0, 0, -2.0], velocity_mps: [1.2, 0, 0], yaw_rad: 0.4, turnRate_radps: 0.2, grounded: true, gait: "walk", jumpPhase: "none", posture: "kinematic" },
      jointLocalRotations: { hips: [0, 0, 0, 1], head: yawQ },
    }, null, { quaternionEncoding: "smallest-three-10bit" });
    assert.equal(p0.frameKind, "keyframe");

    const pDelta = packPoseSnapshot({
      capturedAt_ms: 1050,
      bodyKind: "glb-body",
      jointSubsetMode: "full-humanoid-15",
      root: { position_m: [1.06, 0, -2.0], velocity_mps: [1.2, 0, 0], yaw_rad: 0.41, turnRate_radps: 0.2, grounded: true, gait: "walk", jumpPhase: "none", posture: "kinematic" },
      jointLocalRotations: { hips: [0, 0, 0, 1], head: [0, Math.sin(0.551), 0, Math.cos(0.551)] },
    }, p0);
    assert.equal(pDelta.frameKind, "delta");
    assert.equal(pDelta.jointLocalRotations, undefined, "sub-deadband joints omitted cleanly");
    const restored = unpackPoseSnapshot(pDelta, unpackPoseSnapshot(p0));
    assert.ok(isUnitQuat(restored.jointLocalRotations.head));

    const expr1 = packExpressionDelta({ capturedAt_ms: 1050, presetWeights: { happy: 0.72 }, visemeWeights: { aa: 0.85 }, lookAt: { yaw_deg: 12, pitch_deg: -4 } });
    assert.ok(expr1 && expr1.payload.schemaRef === "avatar-expression/1");
    assert.equal(packExpressionDelta({ capturedAt_ms: 1070, presetWeights: { happy: 0.722 } }, expr1.nextState), null, "sub-deadband expression suppressed");

    const limiter = createUplinkRateLimiter({ maxPacketsPerSecond: 30 });
    assert.equal(limiter.canSend(1000), true);
    limiter.markSent(1000);
    assert.equal(limiter.canSend(1010), false);
    assert.equal(limiter.canSend(1035), true);

    const interp = createInterpolationBuffer({ ...DEFAULT_INTERPOLATION_CONFIG, bufferDelay_ms: 80, maxExtrapolation_ms: 150, snapThreshold_m: 1.5 });
    assert.equal(interp.pushSnapshot("v1", p0, { seq: 1, receivedAt_ms: 1000 }).accepted, true);
    const p1 = packPoseSnapshot({
      capturedAt_ms: 1100,
      bodyKind: "glb-body",
      jointSubsetMode: "full-humanoid-15",
      root: { position_m: [1.12, 0, -2.0], velocity_mps: [1.2, 0, 0], yaw_rad: 0.44, turnRate_radps: 0, grounded: true, gait: "walk", jumpPhase: "none", posture: "kinematic" },
      jointLocalRotations: { hips: [0, 0, 0, 1], head: [0, 0, 0, 1] },
    }, p0);
    assert.equal(interp.pushSnapshot("v1", p1, { seq: 2, receivedAt_ms: 1100 }).accepted, true);
    const mid = interp.sampleVisitor("v1", 1130); // renderTime = 1050 -> halfway
    assert.equal(mid.mode, "interpolated");
    assert.ok(Math.abs(mid.position_m[0] - 1.06) < 0.02);

    // Bounded extrapolation clamped strictly at maxExtrapolation_ms (150ms => max +0.18m beyond 1.12)
    const held = interp.sampleVisitor("v1", 1700);
    assert.equal(held.mode, "clamped-hold");
    assert.ok(Math.abs(held.authoritativePosition_m[0] - (1.12 + 1.2 * 0.15)) < 0.02);

    // Non-finite / zero quaternion guard
    assert.equal(interp.pushSnapshot("v1", { ...p0, root: { ...p0.root, position_m: [NaN, 0, 0] } }, { seq: 3 }).accepted, false);
    assert.equal(interp.pushSnapshot("v1", { ...p0, jointLocalRotations: { hips: [0, 0, 0, 0] } }, { seq: 3 }).accepted, false);

    // Shortest-arc slerp test
    const sq = slerpQuat([0, 0, 0, 1], [0, 0, 0, -1], 0.5);
    assert.ok(isUnitQuat(sq));
    const sep = resolveVisitorOverlap([0.1, 0, 0], [0, 0, 0], 0.5);
    assert.equal(sep.separated, true);
    assert.ok(Math.hypot(sep.position_m[0], sep.position_m[2]) >= 0.499);
  },
);

await check(
  "loopback-two-client-ws-relay-tombstone-auth-and-lod",
  "Two-client WS /presence loopback relay supports auth, pairwise IDs, quantized pose + expression sync, WebRTC signaling, LOD culling, tombstone anti-resurrection, and TTL reap",
  async () => {
    const built = createServer("a", { bind_port: 0, http_port: 0, event_auth: { tokens: ["presence-secret-token"] } });
    await new Promise((resolveListen) => built.server.listen(0, "127.0.0.1", resolveListen));
    const port = built.server.address().port;
    const baseUrl = `ws://127.0.0.1:${port}/presence`;

    const eventsA = [];
    const eventsB = [];
    const transportA = await createLivePresenceTransport({
      sessionMode: "live-world",
      transportMode: "world-server-ws",
      urlOverride: baseUrl,
      authToken: "presence-secret-token",
      worldOrigin: "https://world-a.example",
      baseIdentity: "alice",
      bodyKind: "glb-body",
      displayName: "Alice",
      createWebSocket: (u) => createLoopbackWebSocket(u),
      onEvent: (ev) => eventsA.push(ev),
    });
    const transportB = await createLivePresenceTransport({
      sessionMode: "live-world",
      transportMode: "world-server-ws",
      urlOverride: baseUrl,
      authToken: "presence-secret-token",
      worldOrigin: "https://world-a.example",
      baseIdentity: "bob",
      bodyKind: "procedural-body",
      displayName: "Bob",
      createWebSocket: (u) => createLoopbackWebSocket(u),
      onEvent: (ev) => eventsB.push(ev),
    });

    try {
      // Negative control: invalid token closes stream with 1008
      const badSock = createLoopbackWebSocket(baseUrl);
      const badClosed = await new Promise((res) => {
        badSock.addEventListener("open", () => badSock.send(JSON.stringify({ type: "auth", token: "wrong-token" })));
        badSock.addEventListener("close", (ev) => res(ev));
      });
      assert.equal(badClosed.code, 1008);

      transportA.connect({ position_m: [0, 0, 0], requestedTtl_ms: 10000 });
      await waitUntil(() => eventsA.some((e) => e.kind === "hello"), 2000, "Alice hello");
      const aliceId = transportA.client.sessionVisitorId;
      assert.ok(aliceId.startsWith("pw-"), "pairwise id minted cleanly");

      transportB.connect({ position_m: [4, 0, 0], requestedTtl_ms: 1500 });
      await waitUntil(() => eventsB.some((e) => e.kind === "hello") && eventsA.some((e) => e.kind === "join"), 2000, "Bob join seen by Alice");
      const bobId = transportB.client.sessionVisitorId;
      assert.notEqual(aliceId, bobId);

      // Step 10 outbound pose + expression from Bob -> relayed via server /presence -> Alice Step 2 networkMirrorStates
      const outB = transportB.stepNetworkOut(Date.now(), {
        bodyKind: "procedural-body",
        jointSubsetMode: "full-humanoid-15",
        root: { position_m: [4.2, 0, 0.5], velocity_mps: [0.5, 0, 0], yaw_rad: 0.25, turnRate_radps: 0, grounded: true, gait: "walk", jumpPhase: "none", posture: "kinematic" },
        jointLocalRotations: { hips: [0, 0, 0, 1], head: [0, Math.sin(0.1), 0, Math.cos(0.1)] },
      }, { presetWeights: { happy: 0.8 }, visemeWeights: { aa: 0.7 }, lookAt: { yaw_deg: 5, pitch_deg: 0 } }, { force: true });
      assert.equal(outB.sent, true);

      await waitUntil(() => eventsA.some((e) => e.kind === "pose-keyframe") && eventsA.some((e) => e.kind === "expression-delta"), 2000, "Alice receives Bob pose & expression");
      const stepInA = transportA.stepNetworkIn(Date.now() + 90, [0, 0, 0]);
      assert.equal(stepInA.networkMirrorStates.length, 1);
      assert.equal(stepInA.networkMirrorStates[0].bodyKind, "procedural-body");
      assert.equal(stepInA.networkMirrorStates[0].assignedLodTier, "high");
      assert.ok(stepInA.networkMirrorStates[0].expressionState.presetWeights.happy > 0.7);

      // Verify monotonic serverRevision
      const revs = eventsA.filter((e) => typeof e.serverRevision === "number").map((e) => e.serverRevision);
      for (let i = 1; i < revs.length; i += 1) assert.ok(revs[i] >= revs[i - 1], "serverRevision must be monotonic");

      // WebRTC DataChannel signaling + fast-path channel attach check
      transportA.sendRtcSignal("rtc-offer", bobId, { sdp: "stub-offer-sdp" });
      await waitUntil(() => eventsB.some((e) => e.kind === "rtc-offer" && e.fromVisitorId === aliceId), 2000, "Bob receives rtc-offer");
      const rtcSentFrames = [];
      const rtcCaps = transportA.attachRtcDataChannel(bobId, {
        readyState: "open",
        addEventListener() {},
        send(json) { rtcSentFrames.push(JSON.parse(json)); },
        close() {},
      });
      assert.equal(rtcCaps.webRtcDataChannel.status, "supported");

      // Interest update -> move Alice 60m away so Bob is culled
      transportA.sendInterestUpdate([60, 0, 0]);
      await waitUntil(() => eventsA.some((e) => e.kind === "interest-update" && e.payload?.culledIds?.includes(bobId)), 2000, "interest-update culls distant peer");

      // Bob leaves cleanly -> server + client tombstones block stale pose/heartbeat resurrection!
      transportB.dispose("explicit-leave");
      await waitUntil(() => eventsA.some((e) => e.kind === "leave" && e.sessionVisitorId === bobId), 2000, "Alice sees Bob leave");
      const serverTombSock = createLoopbackWebSocket(baseUrl);
      const tombReject = await new Promise((resolveTomb, rejectTomb) => {
        const timer = setTimeout(() => rejectTomb(new Error("tombstone rejection timeout")), 2000);
        serverTombSock.addEventListener("open", () => {
          serverTombSock.send(JSON.stringify({ type: "auth", token: "presence-secret-token" }));
          serverTombSock.send(JSON.stringify({
            schema: PRESENCE_SYNC_SCHEMA,
            kind: "join",
            sessionVisitorId: bobId,
            payload: { bodyKind: "glb-body", sceneRepresentation: "skinned-mesh" },
          }));
        });
        serverTombSock.addEventListener("message", (ev) => {
          const parsed = JSON.parse(ev.data);
          if (parsed.kind === "tombstone-rejected") {
            clearTimeout(timer);
            resolveTomb(parsed);
          }
        });
      });
      serverTombSock.close();
      assert.equal(tombReject.reason, "departed_recently");
      assert.ok(built.presenceWs.getMetrics().blockedResurrections >= 1);

      const staleRes = transportA.client.onRemoteMessage({
        schema: PRESENCE_SYNC_SCHEMA,
        kind: "heartbeat",
        sessionVisitorId: bobId,
        serverRevision: 999,
      }, Date.now());
      assert.equal(staleRes.ok, false);
      assert.equal(staleRes.tombstoned, true);
      assert.ok(transportA.client.getState(Date.now()).blockedResurrections >= 1);

      // Server TTL stale reap check (Charlie joins with 1000ms TTL, sends no heartbeats -> reaped cleanly)
      const eventsC = [];
      const transportC = await createLivePresenceTransport({
        sessionMode: "live-world",
        transportMode: "world-server-ws",
        urlOverride: baseUrl,
        authToken: "presence-secret-token",
        worldOrigin: "https://world-a.example",
        baseIdentity: "charlie",
        bodyKind: "ragdoll-splat-body",
        displayName: "Charlie",
        createWebSocket: (u) => createLoopbackWebSocket(u),
        onEvent: (ev) => eventsC.push(ev),
      });
      transportC.connect({ position_m: [2, 0, 0], requestedTtl_ms: 1000 });
      await waitUntil(() => eventsC.some((e) => e.kind === "hello"), 2000, "Charlie hello");
      const charlieId = transportC.client.sessionVisitorId;
      await waitUntil(() => eventsA.some((e) => e.kind === "reap" && e.sessionVisitorId === charlieId), 3000, "Alice sees Charlie TTL reap");
      transportC.dispose();

      // Pairwise world crossing ID rotation check
      const prevAId = transportA.client.sessionVisitorId;
      const rotatedId = transportA.crossWorld("https://world-b.example", "alice");
      assert.notEqual(rotatedId, prevAId);
    } finally {
      transportA.dispose();
      transportB.dispose();
      await built.closeAll();
    }
  },
);

await check(
  "visitors-layer-all-3-bodies-three-and-filament-zero-rebuilds",
  "All 3 body providers (glb-body, procedural-body, ragdoll-splat-body) mount, pose, morph, cull, and remove on 'visitors' with 0 world rebuilds in Three.js and Filament",
  async () => {
    const { glbBundle, procBundle, splatBundle } = buildAllThreeBodyBundles();

    const registry = createRenderAdapterRegistry(HEADLESS_THREE, {
      ownX3d: { createCanvas },
      filament: { createCanvas },
    });

    // 1. Three.js OwnX3dRenderAdapter verification
    const threeScene = makeWorldFloorScene();
    const threeAdapter = registry["own-x3d"].adapter;
    threeAdapter.mount(makeContainer(800, 600), { frameLoop: false });
    await threeAdapter.ready();
    threeAdapter.attachScene(threeScene);
    threeAdapter.syncScene();

    const syncWritesThree = [];
    const syncThree = createVisitorsLayerPeerSync({ scene: threeScene, onWrite: (w) => syncWritesThree.push(w) });
    // First syncScene after initial empty visitors layer addition establishes the Three view with world + visitors layer
    threeAdapter.syncScene();
    const threeViewRef = threeAdapter._view;
    assert.ok(threeViewRef);

    syncThree.mountVisitor("v-glb", { bodyKind: "glb-body", sceneBundle: glbBundle, position_m: [1, 0, -2], yaw_rad: 0.3 });
    syncThree.mountVisitor("v-proc", { bodyKind: "procedural-body", sceneBundle: procBundle, position_m: [3, 0, -2], yaw_rad: 0 });
    syncThree.mountVisitor("v-splat", { bodyKind: "ragdoll-splat-body", sceneBundle: splatBundle, position_m: [-2, 0, -2], yaw_rad: 0 });
    threeAdapter.syncScene();
    assert.equal(threeAdapter._view, threeViewRef, "Adding all 3 body visitors must stay in-place without rebuilding view");
    assert.deepEqual(syncThree.entityIds().sort(), ["visitor::v-glb", "visitor::v-proc", "visitor::v-splat"]);

    syncThree.syncVisitorState({
      visitorId: "v-glb",
      assignedLodTier: "high",
      position_m: [1.5, 0, -2.5],
      yaw_rad: 0.7,
      jointLocalRotations: { head: [0, Math.sin(0.2), 0, Math.cos(0.2)] },
    });
    syncThree.syncVisitorState({
      visitorId: "v-proc",
      assignedLodTier: "high",
      position_m: [3.2, 0, -2.2],
      yaw_rad: 0.1,
      jointLocalRotations: { spine: [0, 0, Math.sin(0.1), Math.cos(0.1)] },
      expressionState: { presetWeights: { happy: 0.75, aa: 0.5 }, visemeWeights: {}, lookAt: null },
    });
    const splatProxies = {};
    for (const [pid, entry] of Object.entries(splatBundle.initialPose.proxyTransforms)) {
      splatProxies[pid] = {
        role: entry.role,
        position_m: [entry.position_m[0] + 0.2, entry.position_m[1], entry.position_m[2]],
        rotation: [0, 0, 0, 1],
        scale: [...entry.scale],
      };
    }
    syncThree.syncVisitorState({
      visitorId: "v-splat",
      assignedLodTier: "mid",
      position_m: [-1.8, 0, -2.0],
      yaw_rad: 0.2,
      jointLocalRotations: {},
      proxyTransforms: splatProxies,
    });
    threeAdapter.syncScene();
    assert.equal(threeAdapter._view, threeViewRef, "Pose + MORPH_WEIGHTS + splat updates must not rebuild view");
    assert.ok(syncWritesThree.some((w) => w.op === "writeGeometry" && w.attribute === "MORPH_WEIGHTS" && w.worldRebuilds === 0));
    const procGeomLive = threeScene.asset("visitors", "geometries", `v::v-proc::${procBundle.generatedMeshKey}`);
    const happyIdx = procGeomLive.morphTargets.findIndex((mt) => mt.name === "happy");
    const aaIdx = procGeomLive.morphTargets.findIndex((mt) => mt.name === "aa");
    assert.ok(happyIdx >= 0 && aaIdx >= 0);
    assert.ok(procGeomLive.morphWeights[happyIdx] > 0.7 && procGeomLive.morphWeights[aaIdx] > 0.4, "Scene morphWeights must update in place");
    assert.ok(procGeomLive.morphWeights[0] > 0, "Existing body morph weight preserved");

    // Cull + uncull + remove cleanly
    syncThree.syncVisitorState({ visitorId: "v-splat", assignedLodTier: "culled" });
    threeAdapter.syncScene();
    assert.deepEqual(syncThree.entityIds().sort(), ["visitor::v-glb", "visitor::v-proc"]);
    syncThree.syncVisitorState({ visitorId: "v-splat", assignedLodTier: "mid", position_m: [-1.8, 0, -2.0], yaw_rad: 0.2, jointLocalRotations: {}, proxyTransforms: splatProxies });
    threeAdapter.syncScene();
    assert.deepEqual(syncThree.entityIds().sort(), ["visitor::v-glb", "visitor::v-proc", "visitor::v-splat"]);
    syncThree.removeVisitor("v-glb");
    syncThree.removeVisitor("v-proc");
    syncThree.removeVisitor("v-splat");
    threeAdapter.syncScene();
    assert.equal(threeAdapter._view, threeViewRef, "Cull/remove must preserve Three view with 0 rebuilds");
    assert.equal(syncThree.entityIds().length, 0);
    syncThree.dispose();
    threeAdapter.dispose();

    // 2. Filament verification via render-adapter registry (worldRebuilds === 0)
    const filScene = makeWorldFloorScene();
    const filAdapter = registry.filament.adapter;
    filAdapter.mount(makeContainer(800, 600), { frameLoop: false });
    await filAdapter.ready();
    filAdapter.attachScene(filScene);
    const syncFil = createVisitorsLayerPeerSync({ scene: filScene });
    filAdapter.syncScene();
    assert.equal(filAdapter.exportAdapterState().lifecycle.worldRebuilds, 0);

    syncFil.mountVisitor("v-glb", { bodyKind: "glb-body", sceneBundle: glbBundle, position_m: [0, 0, -2] });
    syncFil.mountVisitor("v-proc", { bodyKind: "procedural-body", sceneBundle: procBundle, position_m: [2, 0, -2] });
    syncFil.mountVisitor("v-splat", { bodyKind: "ragdoll-splat-body", sceneBundle: splatBundle, position_m: [-2, 0, -2] });
    filAdapter.syncScene();
    assert.equal(filAdapter.exportAdapterState().lifecycle.worldRebuilds, 0, "Filament mounting 3 visitors must trigger 0 rebuilds");

    syncFil.syncVisitorState({
      visitorId: "v-proc",
      assignedLodTier: "high",
      position_m: [2.4, 0, -2.1],
      yaw_rad: 0.4,
      jointLocalRotations: { head: [0, Math.sin(0.15), 0, Math.cos(0.15)] },
      expressionState: { presetWeights: { happy: 0.9, aa: 0.4 }, visemeWeights: {}, lookAt: null },
    });
    syncFil.syncVisitorState({
      visitorId: "v-glb",
      assignedLodTier: "high",
      position_m: [0.3, 0, -2.1],
      yaw_rad: 0.1,
      jointLocalRotations: {},
    });
    syncFil.syncVisitorState({
      visitorId: "v-splat",
      assignedLodTier: "low",
      position_m: [-2.1, 0, -2.0],
      yaw_rad: 0,
      jointLocalRotations: {},
      proxyTransforms: splatProxies,
    });
    filAdapter.syncScene();
    assert.equal(filAdapter.exportAdapterState().lifecycle.worldRebuilds, 0);
    // Filament reports articulated-splat truthfully as unavailable + notDrawn
    const notDrawnPaths = (filAdapter.sceneRoot?.userData?.notDrawn || []).map((x) => x.key);
    assert.ok(notDrawnPaths.some((k) => k.includes("v::v-splat::")), "Filament logs articulated-splat cleanly in notDrawn");

    syncFil.removeVisitor("v-glb");
    syncFil.removeVisitor("v-proc");
    syncFil.removeVisitor("v-splat");
    filAdapter.syncScene();
    assert.equal(filAdapter.exportAdapterState().lifecycle.worldRebuilds, 0);
    syncFil.dispose();
    filAdapter.dispose();
    filAdapter.resourceLedger.assertCleanDisposal();
  },
);

await check(
  "local-preview-quarantine-privacy-and-cross-layer-guards",
  "BroadcastChannel is quarantined to local-preview (liveMultiMachine unavailable), unconsented/hardware IDs and cross-layer writes refuse",
  async () => {
    await assert.rejects(
      () => createLivePresenceTransport({ sessionMode: "live-world", transportMode: "broadcast-channel-local-preview" }),
      (err) => err.fault === "broadcast-channel-live-leak",
    );

    const previewMsgs = [];
    const previewTransport = await createLivePresenceTransport({
      sessionMode: "local-preview",
      createBroadcastChannel: () => ({
        postMessage(msg) { previewMsgs.push(msg); },
        close() {},
      }),
    });
    const previewConn = previewTransport.connect();
    assert.equal(previewConn.capabilities.liveMultiMachine.status, "unavailable");
    assert.equal(previewConn.capabilities.broadcastChannelLocalPreview.status, "supported");
    previewTransport.stepNetworkOut(1000, {
      bodyKind: "glb-body",
      jointSubsetMode: "full-humanoid-15",
      root: { position_m: [0, 0, 0], velocity_mps: [0, 0, 0], yaw_rad: 0, turnRate_radps: 0, grounded: true, gait: "idle", jumpPhase: "none", posture: "kinematic" },
    }, null, { force: true });
    assert.equal(previewMsgs.length, 1);
    previewTransport.dispose();

    // Unconsented persistent & hardware ID refusals
    const unconsented = validateVisitorIdPolicy({
      mode: "consented-persistent",
      rotatesOnWorldCrossing: false,
      exposesGlobalAccountId: true,
      exposesHardwareOrDeviceId: false,
      permanentCorrelationConsent: { granted: false },
    }, ["acct-global-alice"]);
    assert.equal(unconsented.ok, false);
    assert.equal(unconsented.fault, "unconsented-permanent-id-correlation");

    const hwRefusal = validateVisitorIdPolicy(DEFAULT_VISITOR_ID_POLICY, ["hw-mac-0011223344"]);
    assert.equal(hwRefusal.ok, false);
    assert.equal(hwRefusal.fault, "unconsented-permanent-id-correlation");

    // Cross-layer write refusal
    assert.throws(
      () => assertVisitorsWriterBoundary({ layer: "world", writerKind: "application", writerId: "app:visitors" }),
      (err) => err.fault === "cross-layer-write-violation",
    );
    assert.throws(
      () => assertVisitorsWriterBoundary({ layer: "visitors", writerKind: "extension", writerId: "ext:hud" }),
      (err) => err.fault === "cross-layer-write-violation",
    );

    // Crowd interest + lifecycle registry visibility TTL transition
    const reg = createLifecycleRegistry(DEFAULT_LIFECYCLE_CONFIG);
    reg.join("pw-peer-1", 1000, { visibilityState: "visible" });
    reg.setVisibility("pw-peer-1", "hidden", 2000);
    assert.equal(reg.reapStale(15000).length, 0, "hidden-tab 30s TTL survives at 15s");
    assert.deepEqual(reg.reapStale(35000), ["pw-peer-1"], "hidden-tab 30s TTL reaped at 35s");

    const crowd = evaluateCrowdInterest({
      localPosition_m: [0, 0, 0],
      visitors: [
        { visitorId: "v-near", position_m: [2, 0, 0] },
        { visitorId: "v-mid", position_m: [18, 0, 0] },
        { visitorId: "v-far", position_m: [80, 0, 0] },
      ],
      policy: DEFAULT_INTEREST_POLICY,
    });
    assert.equal(crowd.visible.length, 2);
    assert.deepEqual(crowd.culled.map((c) => c.visitorId), ["v-far"]);
    assert.equal(selectLodTier(13.5, "high", DEFAULT_INTEREST_POLICY), "high", "hysteresis prevents flicker inside 3m margin");
  },
);

await check(
  "presence-docs-fixtures-parity",
  "All 5 positive and 6 negative presence-sync/1 fixtures pass/reject for their expected faults in JS contract validation",
  () => {
    if (!PRESENCE_DOCS_DIR) {
      throw new Error("docs/engine/presence-and-networking fixture directory not found");
    }
    const positiveFiles = [
      "fixture-presence-live-ws-two-visitors.json",
      "fixture-presence-webrtc-hybrid-crowd-lod.json",
      "fixture-presence-pairwise-portal-crossing-and-reap.json",
      "fixture-presence-ragdoll-splat-and-procedural-peers.json",
      "fixture-presence-local-preview-broadcast-channel.json",
    ];
    for (const f of positiveFiles) {
      const doc = JSON.parse(readFileSync(join(PRESENCE_DOCS_DIR, f), "utf8"));
      const faults = validateJsFixtureDocument(doc);
      assert.deepEqual(faults, [], `positive fixture ${f} reported unexpected faults: ${faults}`);
    }

    const negativeExpected = [
      ["bad-presence-broadcast-channel-live-leak.json", "broadcast-channel-live-leak"],
      ["bad-presence-cross-layer-write.json", "cross-layer-write-violation"],
      ["bad-presence-unbounded-crowd-rate.json", "unbounded-crowd-rate-or-radius"],
      ["bad-presence-permanent-id-correlation.json", "unconsented-permanent-id-correlation"],
      ["bad-presence-non-finite-pose-quaternion.json", "non-finite-pose-quaternion"],
      ["bad-presence-heartbeat-resurrection.json", "departed-visitor-resurrection"],
    ];
    for (const [f, expectedFault] of negativeExpected) {
      const doc = JSON.parse(readFileSync(join(PRESENCE_DOCS_DIR, f), "utf8"));
      const faults = validateJsFixtureDocument(doc);
      assert.ok(faults.includes(expectedFault), `negative fixture ${f} expected ${expectedFault}, got ${JSON.stringify(faults)}`);
    }
  },
);

await finish({
  checkFile: "src/presence-sync-kit-check.mjs",
  faults: [
    {
      statement: "quantization-slerp-dead-reckoning-and-separation",
      name: "unclamped dead-reckoning beyond maxExtrapolation_ms",
      expect: /authoritativePosition_m|AssertionError/,
      edits: [{
        file: "runtime/scene-core/public/net/interpolation-buffer.mjs",
        find: "const clampedExtrap_ms = Math.min(cfg.maxExtrapolation_ms, over_ms);",
        replace: "const clampedExtrap_ms = over_ms;",
      }],
    },
    {
      statement: "local-preview-quarantine-privacy-and-cross-layer-guards",
      name: "live-world permits broadcast-channel-local-preview leak",
      expect: /Missing expected rejection|broadcast-channel-live-leak/,
      edits: [
        {
          file: "web/live-adapter-presence-transport.mjs",
          find: 'if (sessionMode === "live-world" && transportMode === "broadcast-channel-local-preview") {',
          replace: 'if (false && sessionMode === "live-world" && transportMode === "broadcast-channel-local-preview") {',
        },
        {
          file: "runtime/scene-core/public/net/presence-client.mjs",
          find: 'if (sessionMode === "live-world" && transportMode === "broadcast-channel-local-preview") {',
          replace: 'if (false && sessionMode === "live-world" && transportMode === "broadcast-channel-local-preview") {',
        },
      ],
    },
    {
      statement: "loopback-two-client-ws-relay-tombstone-auth-and-lod",
      name: "server tombstone guard disabled on /presence join",
      expect: /departed_recently|AssertionError|timeout/,
      edits: [{
        file: "runtime/world-server/src/runtime-presence-ws.js",
        find: "if (payload.rejoin !== true && requestedId && isTombstoned(requestedId, nowMs))",
        replace: "if (false && payload.rejoin !== true && requestedId && isTombstoned(requestedId, nowMs))",
      }],
    },
    {
      statement: "visitors-layer-all-3-bodies-three-and-filament-zero-rebuilds",
      name: "MORPH_WEIGHTS skipped in visitors layer sync",
      expect: /Scene morphWeights must update in place/,
      edits: [{
        file: "web/peer-avatar-presentation.mjs",
        find: 'writer.writeGeometry(mg.key, "MORPH_WEIGHTS", weights);',
        replace: "// omitted MORPH_WEIGHTS write",
      }],
    },
  ],
});
