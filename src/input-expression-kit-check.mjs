// Conformance checks and planted faults for the device-blind Input System Intent Router
// ("input-intent/1") and Portable Avatar Facial Expressions & 15-Viseme Lipsync Solver
// ("avatar-expression/1") across all 3 modular body providers.
//   node src/input-expression-kit-check.mjs
// Verifies device-blind normalization (desktop, touch, gamepad, WebXR 6DoF/hands, AI glasses BLE,
// carer co-pilot/AAC), focus/lease arbitration, Quiet Discovery zero-hover/zero-gaze-leak and
// biometric consent enforcement, Stage-2 ik.look-at + Stage-4 expr.face-mixer VRM override math
// and 15-viseme lipsync, authored glTF morph targets, provider-blind cross-body Scene parity with
// 0 world rebuilds and 1x GPU disposal, published fixture parity, and source isolation.

import assert from "node:assert/strict";
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { register } from "node:module";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { nodeChecks } from "../tools/behavior/node-checks.mjs";

register("../tools/renderer/node-fixture-loader.mjs", import.meta.url);
const THREE = await import("three");

const CODE = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const ENGINE_DIR = join(CODE, "runtime", "scene-core", "public");

const { OwnX3dRenderAdapter } = await import("../runtime/scene-core/public/x3d/own-x3d-render-adapter.mjs");
const { createScene } = await import("../runtime/scene-core/public/scene/scene.mjs");
const { createSceneView } = await import("../runtime/scene-core/public/render/three/scene-view.mjs");
const { composeTRS } = await import("../runtime/scene-core/public/core/math.mjs");
const {
  createIntentRouter,
  validateInputIntentFrame,
  normalizeRawBrowserEvent,
} = await import("../runtime/scene-core/public/interaction/intent-router.mjs");
const {
  createRestoreStage,
  createBasePoseStage,
  createLookAtStage,
  createExpressionSolver,
  createPoseOutputStage,
  createSolverPipeline,
  compileExpressionProfileFromOuterMesh,
  prepareAvatarExpressionChannels,
  textToVisemeTimeline,
  sampleVisemeTimeline,
  validateAvatarExpressionDoc,
  CANONICAL_18_PRESETS,
  CANONICAL_15_VISEMES,
} = await import("../runtime/scene-core/public/animation/solvers/index.mjs");
const {
  sha256DigestSRI,
  createGlbBodyProvider,
  createProceduralBodyProvider,
  PROCEDURAL_BODY_PRESETS,
  createRagdollSplatBodyProvider,
} = await import("../runtime/scene-core/public/process/bodies/index.mjs");

function locateInputExpressionDocsDir() {
  const candidates = [
    process.env.OSL_INPUT_EXPR_DOCS_DIR,
    resolve(CODE, "docs", "engine", "input-and-expressions"),
    resolve(CODE, "..", "..", "..", "docs", "engine", "input-and-expressions"),
  ].filter(Boolean);
  const nm = join(CODE, "node_modules");
  if (existsSync(nm)) {
    candidates.push(resolve(realpathSync(nm), "..", "..", "..", "..", "docs", "engine", "input-and-expressions"));
  }
  return candidates.find((dir) => existsSync(join(dir, "input-intent-1.schema.json"))) ?? null;
}

const DOCS_DIR = locateInputExpressionDocsDir();

const IDENTITY_TRANSFORM = Object.freeze({
  translation: [0, 0, 0],
  rotation: [0, 0, 0, 1],
  scale: [1, 1, 1],
});

const WORLD_GREY = Object.freeze({
  model: "classic",
  colorSpace: "linear",
  diffuseColor: [0.46, 0.49, 0.54],
  emissiveColor: [0, 0, 0],
  ambientIntensity: 0.25,
  specularColor: [0, 0, 0],
  shininess: 0.2,
  transparency: 0,
  doubleSided: false,
});

function createWorldLayer() {
  return {
    kind: "content",
    source: { uri: "kit:input-expr-world", format: "kit" },
    navigation: null,
    environment: null,
    entities: [
      {
        id: "stage-floor",
        name: "stage-floor",
        parent: null,
        transform: IDENTITY_TRANSFORM,
        components: { mesh: { primitives: [{ geometry: "floor-box", material: "floor-grey" }] } },
        source: null,
        extras: {},
      },
    ],
    assets: {
      geometries: { "floor-box": { type: "box", size: [8, 0.1, 6] } },
      materials: { "floor-grey": WORLD_GREY },
      textures: {},
      images: {},
    },
  };
}

function readCharacterGlb(charName) {
  const glbPath = join(CODE, "web", "assets", "actionforge", "characters", charName, `${charName}.glb`);
  const bytes = readFileSync(glbPath);
  return {
    bytes,
    modelRef: {
      uri: `assets/actionforge/characters/${charName}/${charName}.glb`,
      digestSRI: sha256DigestSRI(bytes),
      mediaType: "model/gltf-binary",
      bytes: bytes.byteLength,
    },
  };
}

function makeRagdollSplatInput(avatarId, bindingKind = "cage-deform", totalMass_kg = 72) {
  return {
    avatarId,
    bodyKind: "ragdoll-splat-body",
    roleSet: "vrm-humanoid/1",
    ragdollSplatSource: {
      splatAssetRef: {
        uri: `assets/splats/${avatarId}.ksplat`,
        digestSRI: sha256DigestSRI(`splat:${avatarId}:${bindingKind}`),
        mediaType: "application/octet-stream",
        bytes: 4096,
      },
      splatFormat: "ksplat",
      ragdollRigRef: {
        uri: `assets/splats/${avatarId}.ragdoll.json`,
        digestSRI: sha256DigestSRI(`rig:${avatarId}:${bindingKind}`),
        mediaType: "application/json",
        bytes: 1024,
      },
      bindingKind,
      totalMass_kg,
    },
  };
}

function drawnObject(view, layer, id) {
  let found = null;
  view.root.traverse((node) => {
    if (!found && node.userData?.ref?.layer === layer && node.userData.ref.id === id) found = node;
  });
  return found;
}

/**
 * Builds a minimal valid binary glTF 2.0 (.glb) in memory with all 15 required humanoid joints
 * plus 3 authored facial morph targets (Fcl_ALL_Joy, Fcl_EYE_Close, Fcl_MTH_A).
 */
function buildSyntheticAuthoredMorphGlb() {
  const jointSpecs = [
    ["hips", -1, [0, 0.94, 0]],
    ["spine", 0, [0, 0.18, 0]],
    ["neck", 1, [0, 0.34, 0]],
    ["head", 2, [0, 0.10, 0]],
    ["leftUpperArm", 1, [0.18, 0.28, 0]],
    ["leftLowerArm", 4, [0.26, 0, 0]],
    ["leftHand", 5, [0.24, 0, 0]],
    ["rightUpperArm", 1, [-0.18, 0.28, 0]],
    ["rightLowerArm", 7, [-0.26, 0, 0]],
    ["rightHand", 8, [-0.24, 0, 0]],
    ["leftUpperLeg", 0, [0.09, -0.04, 0]],
    ["leftLowerLeg", 10, [0, -0.44, 0]],
    ["leftFoot", 11, [0, -0.46, 0]],
    ["rightUpperLeg", 0, [-0.09, -0.04, 0]],
    ["rightLowerLeg", 13, [0, -0.44, 0]],
    ["rightFoot", 14, [0, -0.46, 0]],
  ];

  // World positions of each joint so IBMs are exact translations.
  const worldPos = [];
  for (let i = 0; i < jointSpecs.length; i++) {
    const [, p, t] = jointSpecs[i];
    worldPos.push(p < 0 ? [...t] : [worldPos[p][0] + t[0], worldPos[p][1] + t[1], worldPos[p][2] + t[2]]);
  }

  // 8 vertices forming a torso/foot prism + head/face triangle on joint 3 (head).
  const positions = new Float32Array([
    -0.14, 0.0, 0.04,
     0.14, 0.0, 0.04,
     0.0,  0.94, -0.06,
    -0.06, 1.58, 0.11,
     0.06, 1.58, 0.11,
     0.0,  1.72, 0.12,
  ]);
  const normals = new Float32Array([
    0, 0, 1, 0, 0, 1, 0, 0, -1,
    0, 0, 1, 0, 0, 1, 0, 0, 1,
  ]);
  const joints0 = new Uint16Array([
    12, 0, 0, 0,
    15, 0, 0, 0,
    0,  0, 0, 0,
    3,  0, 0, 0,
    3,  0, 0, 0,
    3,  0, 0, 0,
  ]);
  const weights0 = new Float32Array([
    1, 0, 0, 0,
    1, 0, 0, 0,
    1, 0, 0, 0,
    1, 0, 0, 0,
    1, 0, 0, 0,
    1, 0, 0, 0,
  ]);
  const indices = new Uint16Array([0, 1, 2, 3, 4, 5, 2, 3, 4]);

  // 3 authored morph target POSITION deltas on face vertices 3, 4, 5.
  const targetJoy = new Float32Array([0, 0, 0, 0, 0, 0, 0, 0, 0, -0.012, 0.015, 0.008, 0.012, 0.015, 0.008, 0, 0.004, 0.004]);
  const targetBlink = new Float32Array([0, 0, 0, 0, 0, 0, 0, 0, 0, 0, -0.011, 0.004, 0, -0.011, 0.004, 0, -0.012, 0.003]);
  const targetMouthA = new Float32Array([0, 0, 0, 0, 0, 0, 0, 0, 0, 0, -0.025, 0.010, 0, -0.025, 0.010, 0, -0.005, 0.005]);

  const ibms = new Float32Array(jointSpecs.length * 16);
  for (let i = 0; i < jointSpecs.length; i++) {
    const o = i * 16;
    ibms[o + 0] = 1; ibms[o + 5] = 1; ibms[o + 10] = 1; ibms[o + 15] = 1;
    ibms[o + 12] = -worldPos[i][0];
    ibms[o + 13] = -worldPos[i][1];
    ibms[o + 14] = -worldPos[i][2];
  }

  const chunks = [];
  const bufferViews = [];
  let byteOffset = 0;
  const pushView = (typedArr) => {
    const pad = (4 - (byteOffset % 4)) % 4;
    if (pad > 0) {
      chunks.push(new Uint8Array(pad));
      byteOffset += pad;
    }
    const raw = new Uint8Array(typedArr.buffer, typedArr.byteOffset, typedArr.byteLength);
    const bvIdx = bufferViews.length;
    bufferViews.push({ buffer: 0, byteOffset, byteLength: raw.byteLength });
    chunks.push(raw);
    byteOffset += raw.byteLength;
    return bvIdx;
  };

  const bvPos = pushView(positions);
  const bvNorm = pushView(normals);
  const bvJoints = pushView(joints0);
  const bvWeights = pushView(weights0);
  const bvIdx = pushView(indices);
  const bvJoy = pushView(targetJoy);
  const bvBlink = pushView(targetBlink);
  const bvMouthA = pushView(targetMouthA);
  const bvIbm = pushView(ibms);

  const binPad = (4 - (byteOffset % 4)) % 4;
  if (binPad > 0) {
    chunks.push(new Uint8Array(binPad));
    byteOffset += binPad;
  }
  const binBuf = new Uint8Array(byteOffset);
  let cursor = 0;
  for (const c of chunks) { binBuf.set(c, cursor); cursor += c.byteLength; }

  const nodes = jointSpecs.map(([name, parentIdx, t], idx) => {
    const children = [];
    for (let j = 0; j < jointSpecs.length; j++) {
      if (jointSpecs[j][1] === idx) children.push(j);
    }
    return { name, translation: t, ...(children.length ? { children } : {}) };
  });
  const meshNodeIdx = nodes.length;
  nodes.push({ name: "AuthoredMorphMesh", mesh: 0, skin: 0 });

  const gltf = {
    asset: { version: "2.0" },
    scene: 0,
    scenes: [{ nodes: [0, meshNodeIdx] }],
    nodes,
    skins: [{ inverseBindMatrices: 8, joints: jointSpecs.map((_, idx) => idx) }],
    meshes: [
      {
        name: "HeadAndBody",
        weights: [0, 0, 0],
        extras: { targetNames: ["Fcl_ALL_Joy", "Fcl_EYE_Close", "Fcl_MTH_A"] },
        primitives: [
          {
            mode: 4,
            attributes: { POSITION: 0, NORMAL: 1, JOINTS_0: 2, WEIGHTS_0: 3 },
            indices: 4,
            targets: [{ POSITION: 5 }, { POSITION: 6 }, { POSITION: 7 }],
          },
        ],
      },
    ],
    accessors: [
      { bufferView: bvPos, componentType: 5126, count: 6, type: "VEC3" },
      { bufferView: bvNorm, componentType: 5126, count: 6, type: "VEC3" },
      { bufferView: bvJoints, componentType: 5123, count: 6, type: "VEC4" },
      { bufferView: bvWeights, componentType: 5126, count: 6, type: "VEC4" },
      { bufferView: bvIdx, componentType: 5123, count: 9, type: "SCALAR" },
      { bufferView: bvJoy, componentType: 5126, count: 6, type: "VEC3" },
      { bufferView: bvBlink, componentType: 5126, count: 6, type: "VEC3" },
      { bufferView: bvMouthA, componentType: 5126, count: 6, type: "VEC3" },
      { bufferView: bvIbm, componentType: 5126, count: jointSpecs.length, type: "MAT4" },
    ],
    bufferViews,
    buffers: [{ byteLength: binBuf.byteLength }],
  };

  const jsonRaw = new TextEncoder().encode(JSON.stringify(gltf));
  const jsonPad = (4 - (jsonRaw.byteLength % 4)) % 4;
  const jsonChunk = new Uint8Array(jsonRaw.byteLength + jsonPad);
  jsonChunk.set(jsonRaw, 0);
  jsonChunk.fill(0x20, jsonRaw.byteLength);

  const totalLen = 12 + 8 + jsonChunk.byteLength + 8 + binBuf.byteLength;
  const out = new Uint8Array(totalLen);
  const dv = new DataView(out.buffer);
  dv.setUint32(0, 0x46546c67, true);
  dv.setUint32(4, 2, true);
  dv.setUint32(8, totalLen, true);
  dv.setUint32(12, jsonChunk.byteLength, true);
  dv.setUint32(16, 0x4e4f534a, true);
  out.set(jsonChunk, 20);
  const binOff = 20 + jsonChunk.byteLength;
  dv.setUint32(binOff, binBuf.byteLength, true);
  dv.setUint32(binOff + 4, 0x004e4942, true);
  out.set(binBuf, binOff + 8);
  return out;
}

const { check, finish } = nodeChecks("input-expression-kit");

await check(
  "device-blind-intent-normalization",
  "Desktop, touch, gamepad, WebXR 6DoF/hands, AI glasses BLE, and carer co-pilot/AAC normalize into uniform valid input-intent/1 frames",
  () => {
    const router = createIntentRouter({ moverRef: { layer: "visitors", id: "avatar-hero" } });

    // 1. Desktop keyboard + mouse
    const desktopRes = router.routeFrame({
      dt_s: 1 / 60,
      keyboard: {
        keysDown: ["KeyW", "ShiftLeft"],
        keysPressed: ["Space", "Digit1"],
      },
      mouse: {
        deltaYaw_rad: -0.12,
        pick: {
          ref: { layer: "world", id: "gate-kiosk" },
          layerFormat: "lab-scene",
          phase: "select",
          distance_m: 1.9,
          uv: [0.42, 0.61],
        },
      },
    });
    assert.equal(desktopRes.ok, true, `desktop frame failed: ${JSON.stringify(desktopRes.refused)}`);
    assert.equal(validateInputIntentFrame(desktopRes.frame).ok, true);
    assert.equal(desktopRes.frame.deviceProfile.deviceClass, "desktop-mouse-keyboard");
    assert.equal(desktopRes.frame.deviceProfile.rungIndex, 2);
    const deskMove = desktopRes.frame.controllerIntents.find((i) => i.type === "move_to");
    assert.ok(deskMove && deskMove.gait === "run" && deskMove.direction[1] > 0.99, "desktop WASD+Shift must emit run move_to");
    assert.ok(desktopRes.frame.controllerIntents.some((i) => i.type === "act" && i.name === "jump"), "desktop Space must emit jump");
    assert.ok(desktopRes.frame.expressionIntents.some((e) => e.preset === "happy"), "desktop Digit1 must emit happy expression");
    assert.equal(desktopRes.frame.interactionEvents[0].triggerGesture, "click");

    // 2. Touch virtual-stick + tap
    const touchRes = router.routeFrame({
      dt_s: 1 / 60,
      touch: {
        stick: [0.5, 0.8],
        tapPick: { ref: { layer: "extensions", id: "cafe-card" }, layerFormat: "application", phase: "tap", uv: [0.5, 0.5] },
      },
    });
    assert.equal(touchRes.ok, true);
    assert.equal(touchRes.frame.deviceProfile.deviceClass, "touch-tablet-3d");
    assert.ok(touchRes.frame.controllerIntents.some((i) => i.type === "move_to"), "touch virtual stick must emit move_to");
    assert.equal(touchRes.frame.interactionEvents[0].triggerGesture, "tap");

    // 3. Gamepad stick + D-pad expression
    const gpRes = router.routeFrame({
      dt_s: 1 / 60,
      gamepad: {
        leftStick: [0.0, 0.95],
        rightStick: [0.4, 0.0],
        buttons: { a: true, dpadUp: true, rt: false },
      },
    });
    assert.equal(gpRes.ok, true);
    assert.equal(gpRes.frame.deviceProfile.deviceClass, "desktop-gamepad");
    assert.ok(gpRes.frame.controllerIntents.some((i) => i.type === "move_to" && i.gait === "jog"), "gamepad leftStick must emit jog");
    assert.ok(gpRes.frame.controllerIntents.some((i) => i.type === "face"), "gamepad rightStick must emit face");
    assert.ok(gpRes.frame.expressionIntents.some((e) => e.preset === "happy"), "gamepad dpadUp must emit happy");

    // 4. WebXR 6DoF controller + hand pinch
    const xrRes = router.routeFrame({
      dt_s: 1 / 90,
      xr: {
        teleportTarget: [1.5, 0.0, -3.2],
        squeeze: { pressed: true, holdItem: "boarding-pass", hand: "right" },
        handPinch: { justReleased: true },
        pick: { ref: { layer: "extensions", id: "gate-board" }, layerFormat: "application", distance_m: 2.1, uv: [0.52, 0.44] },
      },
    });
    assert.equal(xrRes.ok, true);
    assert.equal(xrRes.frame.deviceProfile.deviceClass, "webxr-headset");
    assert.equal(xrRes.frame.deviceProfile.rungIndex, 1);
    assert.equal(xrRes.frame.deviceProfile.dof, 6);
    assert.ok(xrRes.frame.controllerIntents.some((i) => i.type === "move_to" && Array.isArray(i.to)), "WebXR teleport must emit move_to");
    assert.ok(xrRes.frame.controllerIntents.some((i) => i.type === "hold" && i.item === "boarding-pass"), "WebXR squeeze must emit hold");
    assert.equal(xrRes.frame.interactionEvents[0].triggerGesture, "xr-pinch-select");

    // 5. AI Glasses BLE/GATT companion (Rung 4) + consented voice command
    const glassRes = router.routeFrame({
      dt_s: 1 / 30,
      glasses: {
        templeTap: "tap",
        activeGlanceRef: { layer: "extensions", id: "coffee-menu" },
        distance_m: 1.4,
        voiceCommand: {
          text: "Hello Spatial World",
          consentGranted: true,
          sensorToken: "sensor.audio.voice.intent",
        },
      },
    });
    assert.equal(glassRes.ok, true);
    assert.equal(glassRes.frame.deviceProfile.deviceClass, "ai-glasses-audio-ble");
    assert.equal(glassRes.frame.deviceProfile.rungIndex, 4);
    assert.equal(glassRes.frame.deviceProfile.companionTransport, "ble-gatt");
    assert.equal(glassRes.frame.interactionEvents[0].triggerGesture, "glasses-tap-confirm");
    assert.ok(glassRes.frame.controllerIntents.some((i) => i.type === "say" && i.text === "Hello Spatial World"));

    // 6. Carer co-pilot / assistive AAC
    const aacRes = router.routeFrame({
      dt_s: 1 / 60,
      coPilot: {
        enabled: true,
        mode: "carer-override",
        actorId: "carer-did-1",
        overrideLocomotion: true,
        moveDirection: [0, 1],
        expressionIntents: [{ preset: "relaxed", weight: 0.9, duration_s: 2.0 }],
      },
    });
    assert.equal(aacRes.ok, true);
    assert.equal(aacRes.frame.coPilot.mode, "carer-override");
    assert.equal(aacRes.frame.controllerIntents[0].priority, 50);

    // 7. Ingress browser/XR event sanitizer strips raw handles
    const cleanEvt = normalizeRawBrowserEvent(
      { type: "pointerdown", offsetX: 360, offsetY: 180, clientX: 999, nativeEvent: {}, preventDefault: () => {} },
      { viewportWidth: 720, viewportHeight: 360 },
    );
    assert.equal(cleanEvt.phase, "press");
    assert.deepEqual(cleanEvt.uv, [0.5, 0.5]);
    assert.ok(cleanEvt.strippedHandleCount >= 3, "normalizeRawBrowserEvent must strip raw DOM keys");
    assert.equal(cleanEvt.clientX, undefined);
    assert.equal(cleanEvt.nativeEvent, undefined);
  },
);

await check(
  "focus-lease-arbitration",
  "Focus/lease arbitrator enforces xr-system-overlay > ui-panel > extension-card > world precedence and locomotion locking",
  () => {
    const router = createIntentRouter();
    assert.equal(router.getFocusArbitration().activeTarget, "world");

    const extLease = router.acquireLease({
      target: "extension",
      ownerId: "ext-menu",
      panelRef: { layer: "extensions", id: "card-1" },
      capturePointer: true,
      allowWorldLocomotion: true,
    });
    assert.equal(extLease.granted, true);
    assert.equal(extLease.focusArbitration.activeTarget, "extension-card");
    assert.deepEqual(extLease.focusArbitration.captureStack, ["extension-card", "world"]);

    const extEnter = router.routeFrame({ dt_s: 1 / 60, keyboard: { keysPressed: ["Enter"], controlId: "order-btn" } });
    assert.equal(extEnter.ok, true);
    assert.equal(extEnter.frame.interactionEvents[0].type, "select");
    assert.equal(extEnter.frame.uiActions[0].kind, "panel-control-activate");

    // Application UI panel with text capture overrides extension-card and blocks WASD locomotion.
    const appLease = router.acquireLease({
      target: "application",
      ownerId: "chat-panel",
      panelRef: { layer: "ui", id: "chat-drawer" },
      captureTextInput: true,
      capturePointer: true,
    });
    assert.equal(appLease.granted, true);
    assert.equal(appLease.focusArbitration.activeTarget, "ui-panel");
    assert.equal(appLease.focusArbitration.textInputCaptured, true);
    assert.equal(appLease.focusArbitration.worldLocomotionAllowed, false);

    const typingFrame = router.routeFrame({
      dt_s: 1 / 60,
      keyboard: { keysDown: ["KeyW", "KeyA"], textCommit: "hello" },
    });
    assert.equal(typingFrame.ok, true);
    assert.equal(typingFrame.frame.controllerIntents.length, 0, "WASD must be blocked while textInputCaptured is true");
    assert.ok(typingFrame.frame.uiActions.some((a) => a.kind === "text-input-commit" && a.textValue === "hello"));

    // XR system overlay preempts everything and always forbids world locomotion.
    const sysLease = router.acquireLease({
      target: "xr-system-overlay",
      ownerId: "os-guardian",
      allowWorldLocomotion: true, // router must still force false for xr-system-overlay
    });
    assert.equal(sysLease.focusArbitration.activeTarget, "xr-system-overlay");
    assert.equal(sysLease.focusArbitration.worldLocomotionAllowed, false, "xr-system-overlay must lock worldLocomotionAllowed");
    assert.deepEqual(sysLease.focusArbitration.captureStack, ["xr-system-overlay", "ui-panel", "extension-card", "world"]);

    const sysFrame = router.routeFrame({ dt_s: 1 / 60, keyboard: { keysDown: ["KeyW"], keysPressed: ["Enter"] } });
    assert.equal(sysFrame.ok, true);
    assert.equal(sysFrame.frame.controllerIntents.length, 0, "xr-system-overlay must block locomotion");
    assert.equal(sysFrame.frame.uiActions[0].kind, "consent-confirm");

    // Release leases cleanly and confirm stack unwinds back to world.
    router.releaseLease(sysLease.leaseId);
    assert.equal(router.getFocusArbitration().activeTarget, "ui-panel");
    router.releaseLease(appLease.leaseId);
    assert.equal(router.getFocusArbitration().activeTarget, "extension-card");
    router.releaseLease(extLease.leaseId);
    assert.equal(router.getFocusArbitration().activeTarget, "world");
    assert.equal(router.getFocusArbitration().worldLocomotionAllowed, true);

    const worldResumed = router.routeFrame({ dt_s: 1 / 60, keyboard: { keysDown: ["KeyW"] } });
    assert.ok(worldResumed.frame.controllerIntents.some((i) => i.type === "move_to"), "locomotion must resume after releasing leases");
  },
);

await check(
  "quiet-discovery-and-biometric-privacy",
  "Quiet Discovery suppresses hover/gaze leaks to extensions, enforces engage consent, gates biometrics, and rejects raw DOM handles",
  () => {
    const router = createIntentRouter({ quietDiscoveryStage: "glance" });

    // Passive hover, move, and gaze-dwell targeting extensions must emit ZERO interactionEvents.
    const passiveRes = router.routeFrame({
      dt_s: 1 / 60,
      mouse: { pick: { ref: { layer: "extensions", id: "shop-card" }, layerFormat: "application", phase: "hover" } },
      touch: { tapPick: { ref: { layer: "extensions", id: "shop-card" }, layerFormat: "application", phase: "move" } },
      xr: { pick: { ref: { layer: "extensions", id: "shop-card" }, layerFormat: "application", phase: "dwell" } },
    });
    assert.equal(passiveRes.ok, true);
    assert.equal(passiveRes.frame.interactionEvents.length, 0, "hover/move/dwell must never reach extensions");
    assert.equal(passiveRes.frame.privacyEnvelope.hoverOrGazeLeaked, false);
    assert.equal(passiveRes.frame.privacyEnvelope.viewerPoseExposedToExtensions, false);
    assert.ok(router.quietDiscoverySuppressedCount >= 3, "quietDiscoverySuppressedCount must increment on suppressed hovers/dwells");

    // Smuggled raw gaze-dwell event targeting extensions must be refused with quiet-discovery-hover-gaze-leak.
    const smuggledRes = router.routeFrame({
      dt_s: 1 / 60,
      rawInteractionEvents: [
        {
          eventId: "bad-dwell",
          type: "proximity-enter",
          targetRef: { layer: "extensions", id: "shop-card" },
          targetLayerFormat: "application",
          triggerGesture: "gaze-dwell",
        },
      ],
    });
    assert.equal(smuggledRes.ok, false);
    assert.equal(smuggledRes.frame.interactionEvents.length, 0);
    assert.ok(smuggledRes.refused.some((r) => r.tag === "quiet-discovery-hover-gaze-leak"), "must refuse smuggled gaze-dwell");

    // Pre-engage external origin contact must be refused.
    const badNet = router.setPrivacyState({
      quietDiscoveryStage: "card",
      networkSideEffect: "consented-maker-direct",
      externalOriginContacted: true,
    });
    assert.equal(badNet.ok, false);
    assert.equal(badNet.tag, "quiet-discovery-hover-gaze-leak");

    // Engage without engageConsentGranted must be refused; with consent it succeeds.
    const badEngage = router.setPrivacyState({
      quietDiscoveryStage: "engage",
      networkSideEffect: "consented-maker-direct",
      externalOriginContacted: true,
      engageConsentGranted: false,
    });
    assert.equal(badEngage.ok, false);
    const goodEngage = router.setPrivacyState({
      quietDiscoveryStage: "engage",
      networkSideEffect: "consented-maker-direct",
      externalOriginContacted: true,
      engageConsentGranted: true,
      targetOrigin: "https://maker.example",
    });
    assert.equal(goodEngage.ok, true);

    // Biometric stream without valid consent / sensor token must be refused.
    const badBio = router.routeFrame({
      dt_s: 1 / 60,
      biometricStreams: [{ signalClass: "eye-gaze", consentGranted: false, sensorToken: "bad-token" }],
    });
    assert.equal(badBio.ok, false);
    assert.ok(badBio.refused.some((r) => r.tag === "unconsented-biometric-sensor"));
    assert.equal(badBio.frame.privacyEnvelope.biometricStreams.length, 0);

    // Consented biometric stream passes cleanly.
    const goodBio = router.routeFrame({
      dt_s: 1 / 60,
      biometricStreams: [{ signalClass: "face-blendshapes", consentGranted: true, sensorToken: "sensor.face.blendshapes.derived" }],
    });
    assert.equal(goodBio.ok, true);
    assert.equal(goodBio.frame.privacyEnvelope.biometricStreams.length, 1);

    // Raw DOM/Three.js handle leak rejected fail-closed.
    const leakRes = router.routeFrame({
      dt_s: 1 / 60,
      strictRejectHandles: true,
      nativeEvent: { clientX: 42 },
    });
    assert.equal(leakRes.ok, false);
    assert.ok(leakRes.refused.some((r) => r.tag === "dom-event-leak"));
  },
);

await check(
  "expression-presets-visemes-and-overrides",
  "Stage-4 expr.face-mixer implements VRM 18-preset overrides, 15-viseme lipsync, ARKit-52 consent gate, and Stage-2 ik.look-at coordination",
  () => {
    assert.equal(CANONICAL_18_PRESETS.length, 18);
    assert.equal(CANONICAL_15_VISEMES.length, 15);

    const procRes = createProceduralBodyProvider().provide(
      { avatarId: "expr-math-proc", bodyKind: "procedural-body", roleSet: "vrm-humanoid/1", proceduralParams: PROCEDURAL_BODY_PRESETS["petite-sprinter"] },
      { seed: 7 },
    );
    const prepared = prepareAvatarExpressionChannels(procRes.sceneAvatar, procRes.outerMesh);

    const pipe = createSolverPipeline([
      createRestoreStage(),
      createBasePoseStage(),
      createLookAtStage({ horizontalLimit_deg: 45, verticalLimit_deg: 25 }),
      createExpressionSolver({ expressionProfile: prepared.expressionProfile }),
      createPoseOutputStage(),
    ]);

    // 1. Exact VRM override math: happy=0.4 (overrideBlink=blend, overrideMouth=blend) + blink=0.2 + aa=0.6 + SS=0.2.
    const step1 = pipe.step(1 / 60, {
      pose: prepared.bundle.initialPose,
      outerMesh: procRes.outerMesh,
      stageInputs: {
        "ik.look-at": { target: [0.45, 1.62, 1.5], frame: "world", weight: 1.0 },
        "expr.face-mixer": {
          inputPresetWeights: { happy: 0.4, blink: 0.2 },
          inputVisemeWeights: { aa: 0.6, SS: 0.2 },
        },
      },
    });
    assert.equal(step1.refused.length, 0, `expression step refused: ${JSON.stringify(step1.refused)}`);
    const doc1 = step1.reports["expr.face-mixer"].expressionDoc;
    assert.equal(validateAvatarExpressionDoc(doc1).ok, true, `invalid expressionDoc: ${JSON.stringify(validateAvatarExpressionDoc(doc1).faults)}`);
    assert.equal(doc1.evaluation.effectivePresetWeights.happy, 0.4);
    assert.equal(doc1.evaluation.effectivePresetWeights.blink, 0.12, "happy=0.4 blend override must scale blink 0.2 -> 0.12");
    assert.equal(doc1.evaluation.effectivePresetWeights.aa, 0.36, "happy=0.4 blend override must scale viseme aa 0.6 -> 0.36");
    assert.equal(doc1.evaluation.effectivePresetWeights.ih, 0.06, "SS=0.2 with happy=0.4 blend must yield ih=0.06");
    assert.equal(doc1.evaluation.effectivePresetWeights.ee, 0.03, "SS=0.2 with happy=0.4 blend must yield ee=0.03");
    assert.ok(doc1.evaluation.stage2LookAtOutput, "Stage-2 ik.look-at output must coordinate into Stage-4 expressionDoc");
    assert.ok(Math.abs(doc1.evaluation.stage2LookAtOutput.yaw_deg) > 1 && Math.abs(doc1.evaluation.stage2LookAtOutput.yaw_deg) <= 45);

    // 2. surprised overrideBlink="block" zeroes blink completely; PP bilabial plosive closes mouth.
    const step2 = pipe.step(1 / 60, {
      pose: prepared.bundle.initialPose,
      outerMesh: procRes.outerMesh,
      stageInputs: {
        "expr.face-mixer": {
          inputPresetWeights: { surprised: 0.9, blink: 0.85 },
          inputVisemeWeights: { PP: 0.8, aa: 0.2 },
        },
      },
    });
    assert.equal(step2.refused.length, 0);
    const eff2 = step2.reports["expr.face-mixer"].expressionDoc.evaluation.effectivePresetWeights;
    assert.equal(eff2.blink, 0, "surprised overrideBlink=block must zero blink");
    assert.equal(eff2.aa ?? 0, 0, "bilabial PP >= 0.5 must close vowel mouth opening");

    // 3. Fail-closed refusals: mutually exclusive emotion sum > 1, viseme sum > 1, out-of-range, unconsented ARKit-52.
    const badEmotion = pipe.step(1 / 60, {
      pose: prepared.bundle.initialPose,
      outerMesh: procRes.outerMesh,
      stageInputs: { "expr.face-mixer": { inputPresetWeights: { happy: 0.7, angry: 0.6 } } },
    });
    assert.ok(badEmotion.refused.some((r) => r.code === "EXCLUSIVE_EMOTION_SUM_EXCEEDED"));

    const badViseme = pipe.step(1 / 60, {
      pose: prepared.bundle.initialPose,
      outerMesh: procRes.outerMesh,
      stageInputs: { "expr.face-mixer": { inputVisemeWeights: { aa: 0.7, O: 0.6 } } },
    });
    assert.ok(badViseme.refused.some((r) => r.code === "VISEME_SUM_EXCEEDED"));

    const badWeight = pipe.step(1 / 60, {
      pose: prepared.bundle.initialPose,
      outerMesh: procRes.outerMesh,
      stageInputs: { "expr.face-mixer": { inputPresetWeights: { happy: 1.4 } } },
    });
    assert.ok(badWeight.refused.some((r) => r.code === "WEIGHT_OUT_OF_RANGE"));

    const unconsentedArkit = pipe.step(1 / 60, {
      pose: prepared.bundle.initialPose,
      outerMesh: procRes.outerMesh,
      stageInputs: { "expr.face-mixer": { arkit52: { enabled: true, activeChannels: { mouthSmileLeft: 0.8, mouthSmileRight: 0.8 } } } },
    });
    assert.ok(unconsentedArkit.refused.some((r) => r.code === "UNCONSENTED_BIOMETRIC"));

    const consentedArkit = pipe.step(1 / 60, {
      pose: prepared.bundle.initialPose,
      outerMesh: procRes.outerMesh,
      stageInputs: {
        "expr.face-mixer": {
          arkit52: {
            enabled: true,
            consentGranted: true,
            sensorToken: "sensor.face.blendshapes.derived",
            activeChannels: { mouthSmileLeft: 0.8, mouthSmileRight: 0.8, jawOpen: 0.5 },
          },
        },
      },
    });
    assert.equal(consentedArkit.refused.length, 0);
    assert.equal(consentedArkit.reports["expr.face-mixer"].expressionDoc.evaluation.effectivePresetWeights.happy, 0.8);

    // 4. Deterministic text-to-15-viseme timeline sampling.
    const tl = textToVisemeTimeline("Hello Spatial World");
    assert.ok(tl.segments.length >= 10 && tl.duration_s > 0.5);
    const sample = sampleVisemeTimeline(tl, 0.25);
    const sSum = Object.values(sample).reduce((a, b) => a + b, 0);
    assert.ok(sSum > 0 && sSum <= 1.0 + 1e-6, "sampled viseme distribution must satisfy sum <= 1.0");
  },
);

await check(
  "glb-authored-morph-targets",
  "GLB body provider parses authored glTF prim.targets into dynamic Scene morphTargets while keeping 0-target GLBs unchanged",
  () => {
    const glbBytes = buildSyntheticAuthoredMorphGlb();
    const provider = createGlbBodyProvider();
    const res = provider.provide(
      {
        avatarId: "authored-morph-test",
        bodyKind: "glb-body",
        roleSet: "vrm-humanoid/1",
        glbSource: {
          modelRef: {
            uri: "fixtures/synthetic/authored-morph.glb",
            digestSRI: sha256DigestSRI(glbBytes),
            mediaType: "model/gltf-binary",
            bytes: glbBytes.byteLength,
          },
        },
      },
      { seed: 3 },
      { glbBytes },
    );
    assert.equal(res.status, "ok", `authored morph GLB failed: ${res.refused}`);
    const geomKey = Object.keys(res.sceneAvatar.assets.geometries)[0];
    const geom = res.sceneAvatar.assets.geometries[geomKey];
    assert.equal(geom.dynamic, true, "authored morph GLB geometry must set dynamic: true");
    assert.deepEqual(
      geom.morphTargets.map((m) => m.name),
      ["Fcl_ALL_Joy", "Fcl_EYE_Close", "Fcl_MTH_A"],
      "authored glTF morphTarget names must be preserved",
    );
    const joyNonZero = geom.morphTargets[0].POSITION.some((v) => Math.abs(v) > 1e-5);
    assert.equal(joyNonZero, true, "authored morphTarget POSITION deltas must be non-zero");

    // Verify prepareAvatarExpressionChannels adopts authored targets without overwriting them.
    const prepared = prepareAvatarExpressionChannels(res.sceneAvatar, res.outerMesh);
    assert.deepEqual(prepared.expressionProfile.morphTargetNames, ["Fcl_ALL_Joy", "Fcl_EYE_Close", "Fcl_MTH_A"]);

    // Verify 0-target GLB (amy.glb) stays unchanged (dynamic: false, no morphTargets).
    const amy = readCharacterGlb("amy");
    const amyRaw = provider.provideSceneAvatar(
      { avatarId: "amy-zero-morph", bodyKind: "glb-body", roleSet: "vrm-humanoid/1", glbSource: { modelRef: amy.modelRef } },
      { seed: 3 },
      { glbBytes: amy.bytes },
    );
    const firstAmyGeom = Object.values(amyRaw.assets.geometries)[0];
    assert.equal(firstAmyGeom.dynamic, false, "0-target GLB must stay dynamic: false");
    assert.equal(firstAmyGeom.morphTargets, undefined, "0-target GLB must not invent morphTargets during provide()");
  },
);

await check(
  "cross-body-expression-parity-in-scene",
  "One input-intent/1 speech+emotion frame drives GLB, procedural, and ragdoll-splat bodies side by side in SceneView with 0 world rebuilds and 1x GPU disposal",
  () => {
    const amy = readCharacterGlb("amy");
    const glbRes = createGlbBodyProvider().provide(
      { avatarId: "parity-glb", bodyKind: "glb-body", roleSet: "vrm-humanoid/1", glbSource: { modelRef: amy.modelRef } },
      { seed: 11, targetHeight_m: 1.68 },
      { glbBytes: amy.bytes },
    );
    const procRes = createProceduralBodyProvider().provide(
      { avatarId: "parity-proc", bodyKind: "procedural-body", roleSet: "vrm-humanoid/1", proceduralParams: PROCEDURAL_BODY_PRESETS["tall-swimmer"] },
      { seed: 11 },
    );
    const splatRes = createRagdollSplatBodyProvider().provide(
      makeRagdollSplatInput("parity-splat", "cage-deform"),
      { seed: 11, targetHeight_m: 1.75 },
    );

    const prepGlb = prepareAvatarExpressionChannels(glbRes.sceneAvatar, glbRes.outerMesh);
    const prepProc = prepareAvatarExpressionChannels(procRes.sceneAvatar, procRes.outerMesh, {
      baseMorphWeights: [0.75, ...new Array(11).fill(0)],
    });
    const prepSplat = prepareAvatarExpressionChannels(splatRes.sceneAvatar, splatRes.outerMesh);

    const placeRoot = (pose, x, y, z) => ({
      ...structuredClone(pose),
      rootMatrix: composeTRS([x, y, z], [0, 0, 0, 1], [1, 1, 1]),
    });

    const eGlb = structuredClone(prepGlb.bundle.entity);
    eGlb.components.skin.pose = placeRoot(eGlb.components.skin.pose, -1.4, 0, 0);
    const eProc = structuredClone(prepProc.bundle.entity);
    eProc.components.skin.pose = placeRoot(eProc.components.skin.pose, 0, 0, 0);
    const eSplat = structuredClone(prepSplat.bundle.entity);
    eSplat.components.splat.pose = placeRoot(eSplat.components.splat.pose, 1.4, 0, 0);

    const scene = createScene();
    scene.addLayer(createWorldLayer(), { name: "world" });
    scene.addLayer(
      {
        kind: "content",
        source: { format: "application" },
        entities: [eGlb, eProc, eSplat],
        assets: {
          skeletons: { ...prepGlb.bundle.assets.skeletons, ...prepProc.bundle.assets.skeletons, ...prepSplat.bundle.assets.skeletons },
          geometries: { ...prepGlb.bundle.assets.geometries, ...prepProc.bundle.assets.geometries, ...prepSplat.bundle.assets.geometries },
          materials: { ...prepGlb.bundle.assets.materials, ...prepProc.bundle.assets.materials },
          textures: { ...prepGlb.bundle.assets.textures },
          images: { ...prepGlb.bundle.assets.images },
          splats: { ...prepSplat.bundle.assets.splats },
        },
      },
      { name: "visitors" },
    );

    const adapter = new OwnX3dRenderAdapter(THREE, {});
    const view = createSceneView(adapter, scene);
    const floorRef = drawnObject(view, "world", "stage-floor");
    const glbGroup = drawnObject(view, "visitors", eGlb.id);
    const procGroup = drawnObject(view, "visitors", eProc.id);
    const splatGroup = drawnObject(view, "visitors", eSplat.id);
    assert.ok(floorRef && glbGroup && procGroup && splatGroup, "all 3 avatars and floor must mount in SceneView");

    // Capture baseline Gaussian splat instanceMatrix transforms before facial cage deformation.
    let splatMesh = null;
    splatGroup.traverse((n) => { if (n.userData?.isGaussianSplatAvatar) splatMesh = n; });
    assert.ok(splatMesh?.instanceMatrix?.array, "splat avatar instanceMatrix missing");
    const splatMatBefore = Float32Array.from(splatMesh.instanceMatrix.array);

    // Route one uniform input-intent/1 frame with happy expression + spoken text.
    const router = createIntentRouter({ moverRef: { layer: "visitors", id: eGlb.id } });
    const routed = router.routeFrame({
      dt_s: 1 / 60,
      keyboard: { keysPressed: ["Digit1"] },
      sayText: "Hello Spatial World",
    });
    assert.equal(routed.ok, true);

    const makePipe = (prep) => createSolverPipeline([
      createRestoreStage(),
      createBasePoseStage(),
      createLookAtStage({ horizontalLimit_deg: 40, verticalLimit_deg: 20 }),
      createExpressionSolver({
        expressionProfile: prep.expressionProfile,
        restCagePositions: prep.restCagePositions,
        cageMorphDeltas: prep.cageMorphDeltas,
      }),
      createPoseOutputStage(),
    ]);

    const pipes = [
      { id: eGlb.id, pose: eGlb.components.skin.pose, outerMesh: glbRes.outerMesh, pipe: makePipe(prepGlb) },
      { id: eProc.id, pose: eProc.components.skin.pose, outerMesh: procRes.outerMesh, pipe: makePipe(prepProc) },
      { id: eSplat.id, pose: eSplat.components.splat.pose, outerMesh: splatRes.outerMesh, pipe: makePipe(prepSplat) },
    ];

    const rev0 = scene.revision;
    for (const item of pipes) {
      const out = item.pipe.step(1 / 60, {
        pose: item.pose,
        outerMesh: item.outerMesh,
        inputIntent: routed.frame,
        stageInputs: {
          "ik.look-at": { target: [0, 1.65, 2.2], frame: "world", weight: 1.0 },
          "expr.face-mixer": { inputVisemeWeights: { aa: 0.85 } },
        },
      });
      assert.equal(out.refused.length, 0, `${item.id} refused: ${JSON.stringify(out.refused)}`);
      const doc = out.reports["expr.face-mixer"].expressionDoc;
      assert.equal(validateAvatarExpressionDoc(doc).ok, true, `${item.id} emitted invalid avatar-expression/1`);
      scene.writePose({ layer: "visitors", id: item.id }, out.completedPose);
      for (const upd of out.geometryUpdates) {
        scene.writeGeometry("visitors", upd.geometryKey, upd.attribute, upd.values);
      }
    }

    assert.equal(view.apply(scene.changes(rev0)), true, "expression updates must apply in place without SceneView rebuild");
    assert.equal(drawnObject(view, "world", "stage-floor"), floorRef, "world floor must not rebuild during expression updates");

    // Verify GLB morphTargetInfluences updated live.
    let glbSkinned = null;
    glbGroup.traverse((n) => { if (n.isSkinnedMesh && Array.isArray(n.morphTargetInfluences) && n.morphTargetInfluences.length > 0) glbSkinned = n; });
    assert.ok(glbSkinned, "GLB skinned mesh with morphTargetInfluences missing");
    assert.ok(Math.max(...glbSkinned.morphTargetInfluences) > 0.3, "GLB expression morphTargetInfluences did not update");

    // Verify procedural body preserved athleticTone at index 0 AND updated facial expression morphs.
    let procSkinned = null;
    procGroup.traverse((n) => { if (n.isSkinnedMesh && Array.isArray(n.morphTargetInfluences) && n.morphTargetInfluences.length > 1) procSkinned = n; });
    assert.ok(procSkinned, "procedural skinned mesh with morphTargetInfluences missing");
    assert.ok(Math.abs(procSkinned.morphTargetInfluences[0] - 0.75) < 1e-4, "procedural athleticTone morph weight at index 0 was clobbered");
    assert.ok(Math.max(...procSkinned.morphTargetInfluences.slice(1)) > 0.3, "procedural expression morph weights did not update");

    // Verify cage-deform Gaussian splat instanceMatrix positions deformed in place from facial cage POSITION update.
    let maxSplatShift = 0;
    const splatMatAfter = splatMesh.instanceMatrix.array;
    for (let i = 0; i < splatMatAfter.length; i += 16) {
      const d = Math.hypot(
        splatMatAfter[i + 12] - splatMatBefore[i + 12],
        splatMatAfter[i + 13] - splatMatBefore[i + 13],
        splatMatAfter[i + 14] - splatMatBefore[i + 14],
      );
      if (d > maxSplatShift) maxSplatShift = d;
    }
    assert.ok(maxSplatShift > 1e-4, `ragdoll-splat cage-deform facial splats did not shift (maxShift=${maxSplatShift})`);

    // Track 1x GPU resource disposal.
    const counts = new Map();
    const track = (obj) => {
      if (!obj || typeof obj.dispose !== "function" || counts.has(obj)) return;
      counts.set(obj, 0);
      const orig = obj.dispose.bind(obj);
      obj.dispose = () => { counts.set(obj, counts.get(obj) + 1); return orig(); };
    };
    view.root.traverse((n) => {
      if (n.geometry) track(n.geometry);
      const mats = Array.isArray(n.material) ? n.material : (n.material ? [n.material] : []);
      for (const m of mats) track(m);
    });
    view.dispose();
    const undisposed = [...counts.values()].filter((c) => c !== 1).length;
    assert.equal(undisposed, 0, `GPU resources must be disposed exactly once; ${undisposed} mismatch`);
  },
);

await check(
  "contract-fixtures-and-schema-parity",
  "All published input-intent/1 and avatar-expression/1 positive fixtures pass and all 5 planted-invalid fixtures are refused with exact fault tags",
  () => {
    assert.ok(DOCS_DIR, "input-and-expressions docs folder not found");
    const readFix = (name) => JSON.parse(readFileSync(join(DOCS_DIR, name), "utf8"));

    for (const posInput of [
      "fixture-input-desktop-and-touch.json",
      "fixture-input-webxr-6dof-and-hands.json",
      "fixture-input-ai-glasses-4rung-ladder.json",
    ]) {
      const res = validateInputIntentFrame(readFix(posInput));
      assert.equal(res.ok, true, `${posInput} failed runtime validation: ${JSON.stringify(res.faults)}`);
    }

    for (const posExpr of [
      "fixture-expression-vrm-and-visemes.json",
      "fixture-expression-procedural-and-splat-fallback.json",
    ]) {
      const res = validateAvatarExpressionDoc(readFix(posExpr));
      assert.equal(res.ok, true, `${posExpr} failed runtime validation: ${JSON.stringify(res.faults)}`);
    }

    const expectedFaults = [
      ["bad-input-dom-pointer-event-leak.json", validateInputIntentFrame, "dom-event-leak"],
      ["bad-input-quiet-discovery-hover-gaze-leak.json", validateInputIntentFrame, "quiet-discovery-hover-gaze-leak"],
      ["bad-input-unconsented-biometric-eye-stream.json", validateInputIntentFrame, "unconsented-biometric-sensor"],
      ["bad-expression-weight-out-of-range.json", validateAvatarExpressionDoc, "weight-out-of-range"],
      ["bad-expression-binary-sum-and-unknown-viseme.json", validateAvatarExpressionDoc, "binary-sum-or-unknown-viseme"],
    ];
    for (const [file, fn, expectedTag] of expectedFaults) {
      const res = fn(readFix(file));
      assert.equal(res.ok, false, `${file} was unexpectedly accepted`);
      assert.ok(
        res.faults.some((f) => f.tag === expectedTag),
        `${file} expected fault tag ${expectedTag}, got ${JSON.stringify(res.faults)}`,
      );
    }
  },
);

await check(
  "source-purity-and-isolation",
  "intent-router.mjs and expression-solver.mjs stay pure: zero THREE/DOM/XR/clock/random/network globals and zero body-provider imports in expression-solver",
  () => {
    const routerSrc = readFileSync(join(ENGINE_DIR, "interaction", "intent-router.mjs"), "utf8");
    const exprSrc = readFileSync(join(ENGINE_DIR, "animation", "solvers", "expression-solver.mjs"), "utf8");
    const forbiddenRuntime = /\b(?:THREE|Date\.now|performance\.now|requestAnimationFrame|Math\.random|fetch|XMLHttpRequest|PointerEvent|KeyboardEvent|TouchEvent|GamepadEvent|XRSession|XRFrame|addEventListener|getGamepads)\b/;
    const nonCommentLines = (s) => s.split("\n").filter((l) => !/^\s*\/\//.test(l)).join("\n");
    assert.equal(forbiddenRuntime.test(nonCommentLines(routerSrc)), false, "intent-router.mjs referenced forbidden global");
    assert.equal(forbiddenRuntime.test(nonCommentLines(exprSrc)), false, "expression-solver.mjs referenced forbidden global");
    assert.equal(/process\/bodies/.test(nonCommentLines(exprSrc)), false, "expression-solver.mjs must not import process/bodies/");
    assert.equal(typeof compileExpressionProfileFromOuterMesh, "function");
  },
);

const fault = (statement, name, file, find, replace, expect) => ({
  statement,
  name,
  expect,
  edits: [{ file, find, replace }],
});

await finish({
  checkFile: "src/input-expression-kit-check.mjs",
  faults: [
    fault(
      "device-blind-intent-normalization",
      "intent router drops Shift run gait on desktop WASD",
      "runtime/scene-core/public/interaction/intent-router.mjs",
      'moveGait = "run";',
      'moveGait = "walk";',
      /desktop WASD\+Shift must emit run move_to/,
    ),
    fault(
      "focus-lease-arbitration",
      "focus arbitrator fails to lock world locomotion on xr-system-overlay",
      "runtime/scene-core/public/interaction/intent-router.mjs",
      '    const worldLocomotionAllowed = activeTarget === "xr-system-overlay"\n      ? false',
      '    const worldLocomotionAllowed = activeTarget === "xr-system-overlay"\n      ? true',
      /worldLocomotionAllowed|xr-system-overlay must block locomotion/,
    ),
    fault(
      "quiet-discovery-and-biometric-privacy",
      "Quiet Discovery fails to suppress passive hover on second-writer layer",
      "runtime/scene-core/public/interaction/intent-router.mjs",
      'if (phase === "hover" || phase === "move" || phase === "dwell" || phase === "gaze-ray") {',
      'if (false && (phase === "hover" || phase === "move" || phase === "dwell" || phase === "gaze-ray")) {',
      /hover\/move\/dwell must never reach extensions|quietDiscoverySuppressedCount/,
    ),
    fault(
      "expression-presets-visemes-and-overrides",
      "expression solver breaks happy blend override on blink and mouth",
      "runtime/scene-core/public/animation/solvers/expression-solver.mjs",
      'else if (pDef.overrideBlink === "blend") blinkMul *= 1 - effW;',
      'else if (pDef.overrideBlink === "blend") blinkMul *= 1.0;',
      /happy=0\.4 blend override must scale blink/,
    ),
    fault(
      "glb-authored-morph-targets",
      "GLB body provider drops authored morphTargets from Scene geometry",
      "runtime/scene-core/public/process/bodies/glb-body/provider.mjs",
      "const hasAuthoredMorphs = Array.isArray(rp.rawMorphTargets) && rp.rawMorphTargets.length > 0;",
      "const hasAuthoredMorphs = false;",
      /authored morph GLB geometry must set dynamic: true/,
    ),
    fault(
      "cross-body-expression-parity-in-scene",
      "expression solver fails to emit POSITION updates for deformed splat facial cage",
      "runtime/scene-core/public/animation/solvers/expression-solver.mjs",
      'attribute: "POSITION",\n              values: deformed,',
      'attribute: "NORMAL",\n              values: deformed,',
      /ragdoll-splat cage-deform facial splats did not shift/,
    ),
    {
      statement: "contract-fixtures-and-schema-parity",
      name: "validateAvatarExpressionDoc stops flagging weight-out-of-range on evaluation weights",
      expect: /bad-expression-weight-out-of-range\.json/,
      edits: [
        {
          file: "runtime/scene-core/public/animation/solvers/expression-solver.mjs",
          find: 'if (!isFiniteNumber(w) || w < 0 || w > 1) faults.push({ tag: "weight-out-of-range", detail: `$.evaluation.${label}[${k}]: ${String(w)} outside [0.0, 1.0]` });',
          replace: 'if (false && (!isFiniteNumber(w) || w < 0 || w > 1)) faults.push({ tag: "weight-out-of-range", detail: `$.evaluation.${label}[${k}]: ${String(w)} outside [0.0, 1.0]` });',
        },
        {
          file: "runtime/scene-core/public/animation/solvers/expression-solver.mjs",
          find: '      faults.push({ tag: "weight-out-of-range", detail: `$.evaluation.inputVisemeWeights[${vName}]: ${String(w)} outside [0.0, 1.0]` });',
          replace: '      faults.push({ tag: "ignored-range", detail: `$.evaluation.inputVisemeWeights[${vName}]: ${String(w)}` });',
        },
        {
          file: "runtime/scene-core/public/animation/solvers/expression-solver.mjs",
          find: '            faults.push({ tag: "weight-out-of-range", detail: `$.evaluation.output.morphWeights[${idx}]: ${String(w)} outside [0.0, 1.0]` });',
          replace: '            faults.push({ tag: "ignored-range", detail: `$.evaluation.output.morphWeights[${idx}]: ${String(w)}` });',
        },
      ],
    },
    fault(
      "source-purity-and-isolation",
      "expression solver imports process/bodies directly",
      "runtime/scene-core/public/animation/solvers/expression-solver.mjs",
      'import { decomposeTRS } from "../../core/math.mjs";',
      'import { decomposeTRS } from "../../core/math.mjs";\nconst _leakBodies = "../../process/bodies/index.mjs";',
      /expression-solver\.mjs must not import process\/bodies\//,
    ),
  ],
});
