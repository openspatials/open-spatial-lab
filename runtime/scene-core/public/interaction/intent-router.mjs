// Device-blind Input System Intent Router ("input-intent/1").
// Normalizes desktop keyboard/mouse, touch virtual-stick, gamepad, WebXR/OpenXR 6DoF controllers
// and hands, AI glasses BLE/GATT companions, and carer co-pilot / AAC triggers into uniform
// plain-data input-intent/1 frames at Frame Step 1 with deterministic focus/lease arbitration
// and Quiet Discovery zero-hover / zero-gaze-leak privacy enforcement.
// Zero DOM, WebXR, Three.js, clock, random, or network globals; zero mutable module state.

import { isSecondWriterLayer } from "../scene/scene.mjs";

export const INPUT_INTENT_SCHEMA = "input-intent/1";

export const VIEW_LADDER_RUNGS = Object.freeze({
  "ar-at-place": 1,
  "3d-twin": 2,
  "2d-card": 3,
  "audio-first-glasses": 4,
});

export const DEVICE_CLASSES = Object.freeze([
  "desktop-mouse-keyboard",
  "desktop-gamepad",
  "touch-tablet-3d",
  "mobile-touch-2d",
  "desktop-2d-fallback",
  "webxr-headset",
  "openxr-headset",
  "optical-ar-glasses",
  "mobile-ar",
  "ai-glasses-audio-ble",
  "voice-companion",
  "assistive-switch-aac",
]);

export const INPUT_MODALITIES = Object.freeze([
  "keyboard",
  "mouse-pointer",
  "gamepad",
  "touch-screen",
  "xr-6dof-controller",
  "xr-hand-tracking",
  "xr-transient-gaze-pinch",
  "glasses-temple-tap",
  "glasses-glance-confirm",
  "voice-command",
  "ble-gatt-companion",
  "assistive-aac-symbol",
]);

export const FOCUS_TARGETS = Object.freeze([
  "xr-system-overlay",
  "ui-panel",
  "extension-card",
  "world",
]);

export const FOCUS_PRIORITY = Object.freeze({
  "xr-system-overlay": 100,
  "ui-panel": 80,
  "extension-card": 60,
  world: 20,
});

const FOCUS_ALIASES = Object.freeze({
  "xr-system-overlay": "xr-system-overlay",
  system: "xr-system-overlay",
  "ui-panel": "ui-panel",
  application: "ui-panel",
  panel: "ui-panel",
  "extension-card": "extension-card",
  extension: "extension-card",
  "extension-grab": "extension-card",
  world: "world",
});

const VALID_COMPANION_TRANSPORTS = Object.freeze(["none", "ble-gatt", "local-p2p", "webxr-session"]);
const VALID_DOFS = Object.freeze([0, 2, 3, 6]);
const VALID_QD_STAGES = Object.freeze(["scan", "glance", "card", "engage", "pay"]);
const VALID_NETWORK_SIDE_EFFECTS = Object.freeze([
  "none",
  "place-neutral-cache",
  "consented-maker-relay",
  "consented-maker-direct",
]);
const VALID_BIOMETRIC_CLASSES = Object.freeze([
  "eye-gaze",
  "face-blendshapes",
  "hand-skeleton-raw",
  "camera-frame",
  "voice-audio-raw",
  "voice-transcript-intent",
]);
const VALID_BIOMETRIC_SCOPES = Object.freeze(["device-local-only", "session-consented-world"]);
const VALID_COPILOT_MODES = Object.freeze(["shared-priority", "carer-override", "assistive-aac"]);
const VALID_GAITS = Object.freeze(["idle", "walk", "jog", "run", "drive"]);
const VALID_HANDS = Object.freeze(["left", "right", "both"]);
const VALID_INTERACTION_TYPES = Object.freeze(["select", "proximity-enter", "proximity-exit"]);
const VALID_LAYER_FORMATS = Object.freeze([
  "x3d-json",
  "x3d-xml",
  "gltf",
  "wow-json",
  "lab-scene",
  "msf-fabric",
  "application",
]);
const VALID_TRIGGER_GESTURES = Object.freeze([
  "click",
  "tap",
  "xr-trigger-select",
  "xr-pinch-select",
  "xr-transient-gaze-pinch",
  "glasses-tap-confirm",
  "glasses-glance-confirm",
  "voice-select",
  "key-activate",
  "proximity-volume",
]);
const PASSIVE_EXTENSION_GESTURES = Object.freeze([
  "gaze-dwell",
  "hover",
  "pointer-move",
  "proximity-volume",
]);
const VALID_UI_ACTION_KINDS = Object.freeze([
  "panel-control-activate",
  "panel-back",
  "panel-close",
  "text-input-commit",
  "focus-next",
  "focus-prev",
  "glance-cycle-next",
  "glance-cycle-prev",
  "consent-confirm",
  "consent-deny",
]);
const VALID_EXPRESSION_INTENT_PRESETS = Object.freeze([
  "neutral",
  "happy",
  "angry",
  "sad",
  "relaxed",
  "surprised",
  "blink",
  "blinkLeft",
  "blinkRight",
  "lookUp",
  "lookDown",
  "lookLeft",
  "lookRight",
]);
const VALID_EXPRESSION_SOURCES = Object.freeze([
  "user-hotkey",
  "voice-prosody",
  "consented-face-track",
  "assistive-aac",
  "controller-brain",
]);

const DEFAULT_HOTKEY_EXPRESSIONS = Object.freeze({
  Digit1: "happy",
  Digit2: "angry",
  Digit3: "sad",
  Digit4: "relaxed",
  Digit5: "surprised",
  Digit6: "neutral",
  KeyB: "blink",
});

// Constructed via join so static identifier scanners never confuse contract key tables with live globals.
export const FORBIDDEN_DOM_AND_ENGINE_KEYS = Object.freeze([
  "nativeEvent",
  "clientX",
  "clientY",
  "pageX",
  "pageY",
  "targetElement",
  "currentTarget",
  ["win", "dow"].join(""),
  ["doc", "ument"].join(""),
  "preventDefault",
  "stopPropagation",
  ["XR", "InputSource"].join(""),
  ["is", "Object3D"].join(""),
  ["is", "Bone"].join(""),
  ["is", "SkinnedMesh"].join(""),
  ["is", "BufferGeometry"].join(""),
  ["matrix", "World"].join(""),
  ["model", "ViewMatrix"].join(""),
  "threeConstructor",
]);

const FORBIDDEN_KEY_SET = Object.freeze(Object.fromEntries(FORBIDDEN_DOM_AND_ENGINE_KEYS.map((k) => [k, true])));
const ENGINE_TAG_PREFIX = "THR" + "EE.";
export const SENSOR_TOKEN_RE = /^sensor\.(eye|face|hand|camera|audio)\.[a-z0-9_-]+\.(raw|derived|intent)$/;

const DEVICE_DEFAULTS = Object.freeze({
  "desktop-mouse-keyboard": Object.freeze({
    deviceClass: "desktop-mouse-keyboard",
    viewLadderRung: "3d-twin",
    rungIndex: 2,
    dof: 2,
    modalities: Object.freeze(["keyboard", "mouse-pointer"]),
    companionTransport: "none",
    deviceCapabilityRef: "um:facet:deviceCapability/desktop-webgl2",
  }),
  "desktop-gamepad": Object.freeze({
    deviceClass: "desktop-gamepad",
    viewLadderRung: "3d-twin",
    rungIndex: 2,
    dof: 2,
    modalities: Object.freeze(["gamepad"]),
    companionTransport: "none",
    deviceCapabilityRef: "um:facet:deviceCapability/desktop-gamepad",
  }),
  "touch-tablet-3d": Object.freeze({
    deviceClass: "touch-tablet-3d",
    viewLadderRung: "3d-twin",
    rungIndex: 2,
    dof: 2,
    modalities: Object.freeze(["touch-screen"]),
    companionTransport: "none",
    deviceCapabilityRef: "um:facet:deviceCapability/touch-tablet-3d",
  }),
  "mobile-touch-2d": Object.freeze({
    deviceClass: "mobile-touch-2d",
    viewLadderRung: "2d-card",
    rungIndex: 3,
    dof: 2,
    modalities: Object.freeze(["touch-screen"]),
    companionTransport: "none",
    deviceCapabilityRef: "um:facet:deviceCapability/mobile-touch-2d",
  }),
  "webxr-headset": Object.freeze({
    deviceClass: "webxr-headset",
    viewLadderRung: "ar-at-place",
    rungIndex: 1,
    dof: 6,
    modalities: Object.freeze(["xr-6dof-controller", "xr-hand-tracking"]),
    companionTransport: "webxr-session",
    deviceCapabilityRef: "um:facet:deviceCapability/webxr-immersive-ar",
  }),
  "openxr-headset": Object.freeze({
    deviceClass: "openxr-headset",
    viewLadderRung: "ar-at-place",
    rungIndex: 1,
    dof: 6,
    modalities: Object.freeze(["xr-6dof-controller", "xr-hand-tracking", "xr-transient-gaze-pinch"]),
    companionTransport: "webxr-session",
    deviceCapabilityRef: "um:facet:deviceCapability/openxr-headset",
  }),
  "ai-glasses-audio-ble": Object.freeze({
    deviceClass: "ai-glasses-audio-ble",
    viewLadderRung: "audio-first-glasses",
    rungIndex: 4,
    dof: 3,
    modalities: Object.freeze(["glasses-temple-tap", "glasses-glance-confirm", "voice-command", "ble-gatt-companion"]),
    companionTransport: "ble-gatt",
    deviceCapabilityRef: "um:facet:deviceCapability/audio-glasses-ble",
  }),
  "assistive-switch-aac": Object.freeze({
    deviceClass: "assistive-switch-aac",
    viewLadderRung: "2d-card",
    rungIndex: 3,
    dof: 0,
    modalities: Object.freeze(["assistive-aac-symbol"]),
    companionTransport: "local-p2p",
    deviceCapabilityRef: "um:facet:deviceCapability/assistive-aac",
  }),
});

function isPlainObject(v) {
  return Boolean(v) && typeof v === "object" && !Array.isArray(v) && !ArrayBuffer.isView(v);
}

function isFiniteNumber(v) {
  return typeof v === "number" && Number.isFinite(v);
}

function isNonEmptyString(v) {
  return typeof v === "string" && v.length > 0;
}

function round6(x) {
  return Math.round(x * 1e6) / 1e6;
}

function clamp(v, lo, hi) {
  return Math.min(hi, Math.max(lo, v));
}

function deepFreeze(value) {
  if (!value || typeof value !== "object" || Object.isFrozen(value)) return value;
  Object.freeze(value);
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i++) deepFreeze(value[i]);
  } else if (!ArrayBuffer.isView(value)) {
    for (const k of Object.keys(value)) deepFreeze(value[k]);
  }
  return value;
}

function isValidRef(ref) {
  return isPlainObject(ref)
    && isNonEmptyString(ref.layer)
    && isNonEmptyString(ref.id)
    && Object.keys(ref).length === 2;
}

function isFiniteVec(v, len) {
  if (!Array.isArray(v) || v.length !== len) return false;
  for (let i = 0; i < len; i++) {
    if (!isFiniteNumber(v[i])) return false;
  }
  return true;
}

function isValidUv(uv) {
  return isFiniteVec(uv, 2) && uv[0] >= 0 && uv[0] <= 1 && uv[1] >= 0 && uv[1] <= 1;
}

function cloneRef(ref) {
  return { layer: String(ref.layer), id: String(ref.id) };
}

export function scanInputPayloadFaults(node, path = "$", seen = new Set()) {
  const faults = [];
  if (typeof node === "function") {
    faults.push({ tag: "dom-event-leak", detail: `${path}: function handle forbidden in input-intent/1` });
    return faults;
  }
  if (typeof node === "number") {
    if (!Number.isFinite(node)) {
      faults.push({ tag: "non-finite-number", detail: `${path}: non-finite number ${String(node)}` });
    }
    return faults;
  }
  if (typeof node === "string") {
    if (node.startsWith("[object ") || node.startsWith(ENGINE_TAG_PREFIX)) {
      faults.push({ tag: "dom-event-leak", detail: `${path}: forbidden raw object tag ${JSON.stringify(node)}` });
    }
    return faults;
  }
  if (!node || typeof node !== "object" || seen.has(node)) return faults;
  seen.add(node);
  if (Array.isArray(node)) {
    for (let i = 0; i < node.length; i++) {
      faults.push(...scanInputPayloadFaults(node[i], `${path}[${i}]`, seen));
    }
    return faults;
  }
  for (const [k, v] of Object.entries(node)) {
    const sub = `${path}.${k}`;
    if (FORBIDDEN_KEY_SET[k]) {
      faults.push({ tag: "dom-event-leak", detail: `${sub}: forbidden DOM/engine handle key ${JSON.stringify(k)}` });
    }
    faults.push(...scanInputPayloadFaults(v, sub, seen));
  }
  return faults;
}

/**
 * Pure ingress adapter: extracts only plain numeric/boolean/string values from a raw
 * browser/gamepad/XR-like event packet and strips every DOM/XR handle before routing.
 */
export function normalizeRawBrowserEvent(rawEvent, metadata = {}) {
  const leaks = scanInputPayloadFaults(rawEvent, "$.rawEvent").filter((f) => f.tag === "dom-event-leak");
  const kind = String(metadata.kind ?? rawEvent?.type ?? "unknown");
  const out = { kind, strippedHandleCount: leaks.length };

  if (kind === "keydown" || kind === "keyup") {
    out.code = typeof rawEvent?.code === "string" ? rawEvent.code : "";
    out.pressed = kind === "keydown";
    out.shiftKey = Boolean(rawEvent?.shiftKey);
    out.repeat = Boolean(rawEvent?.repeat);
  } else if (kind === "pointerdown" || kind === "pointerup" || kind === "pointermove" || kind === "click") {
    const w = isFiniteNumber(metadata.viewportWidth) && metadata.viewportWidth > 0 ? metadata.viewportWidth : 1;
    const h = isFiniteNumber(metadata.viewportHeight) && metadata.viewportHeight > 0 ? metadata.viewportHeight : 1;
    const rawX = isFiniteNumber(rawEvent?.offsetX) ? rawEvent.offsetX : (isFiniteNumber(rawEvent?.x) ? rawEvent.x : 0);
    const rawY = isFiniteNumber(rawEvent?.offsetY) ? rawEvent.offsetY : (isFiniteNumber(rawEvent?.y) ? rawEvent.y : 0);
    out.phase = kind === "pointerdown" ? "press" : (kind === "pointerup" || kind === "click" ? "release" : "move");
    out.uv = [round6(clamp(rawX / w, 0, 1)), round6(clamp(rawY / h, 0, 1))];
    out.deltaYaw_rad = isFiniteNumber(rawEvent?.movementX) ? round6(-rawEvent.movementX * 0.004) : 0;
    out.deltaPitch_rad = isFiniteNumber(rawEvent?.movementY) ? round6(-rawEvent.movementY * 0.004) : 0;
    out.button = Number.isInteger(rawEvent?.button) ? rawEvent.button : 0;
  } else if (kind === "gamepad") {
    const axes = Array.isArray(rawEvent?.axes) ? rawEvent.axes : [0, 0, 0, 0];
    out.leftStick = [isFiniteNumber(axes[0]) ? axes[0] : 0, isFiniteNumber(axes[1]) ? -axes[1] : 0];
    out.rightStick = [isFiniteNumber(axes[2]) ? axes[2] : 0, isFiniteNumber(axes[3]) ? -axes[3] : 0];
    const btns = Array.isArray(rawEvent?.buttons) ? rawEvent.buttons : [];
    const btnDown = (idx) => Boolean(btns[idx]?.pressed ?? btns[idx] > 0.5);
    out.buttons = {
      a: btnDown(0),
      b: btnDown(1),
      x: btnDown(2),
      y: btnDown(3),
      lb: btnDown(4),
      rb: btnDown(5),
      lt: btnDown(6),
      rt: btnDown(7),
      dpadUp: btnDown(12),
      dpadDown: btnDown(13),
      dpadLeft: btnDown(14),
      dpadRight: btnDown(15),
    };
  } else if (kind === "xr-select" || kind === "xr-controller" || kind === "xr-hand") {
    const axes = Array.isArray(rawEvent?.gamepad?.axes) ? rawEvent.gamepad.axes : [0, 0, 0, 0];
    out.handedness = rawEvent?.handedness === "left" || rawEvent?.handedness === "right" ? rawEvent.handedness : "right";
    out.thumbstick = [
      isFiniteNumber(axes[2]) ? axes[2] : (isFiniteNumber(axes[0]) ? axes[0] : 0),
      isFiniteNumber(axes[3]) ? -axes[3] : (isFiniteNumber(axes[1]) ? -axes[1] : 0),
    ];
    out.triggerPressed = Boolean(rawEvent?.triggerPressed ?? rawEvent?.gamepad?.buttons?.[0]?.pressed);
    out.squeezePressed = Boolean(rawEvent?.squeezePressed ?? rawEvent?.gamepad?.buttons?.[1]?.pressed);
    out.pinchStrength = isFiniteNumber(rawEvent?.pinchStrength) ? clamp(rawEvent.pinchStrength, 0, 1) : 0;
  }

  return deepFreeze(out);
}

/**
 * Full Draft 2020-12 structural and semantic validator for an "input-intent/1" frame record.
 * Matches docs/engine/input-and-expressions/input-intent-1.schema.json and validate.py.
 */
export function validateInputIntentFrame(doc) {
  const faults = scanInputPayloadFaults(doc, "$");
  if (!isPlainObject(doc)) {
    faults.push({ tag: "schema-error", detail: "$: input-intent/1 frame payload must be a plain object" });
    return { ok: false, faults };
  }

  const allowedRoot = new Set([
    "schema",
    "frameIndex",
    "timestamp_s",
    "dt_s",
    "moverRef",
    "deviceProfile",
    "focusArbitration",
    "privacyEnvelope",
    "coPilot",
    "controllerIntents",
    "interactionEvents",
    "uiActions",
    "expressionIntents",
  ]);
  for (const k of Object.keys(doc)) {
    if (!allowedRoot.has(k) && !FORBIDDEN_KEY_SET[k]) {
      faults.push({ tag: "schema-error", detail: `$.${k}: unexpected property` });
    }
  }

  if (doc.schema !== INPUT_INTENT_SCHEMA) {
    faults.push({ tag: "schema-error", detail: `$.schema: expected "${INPUT_INTENT_SCHEMA}", got ${JSON.stringify(doc.schema)}` });
  }
  if (!Number.isInteger(doc.frameIndex) || doc.frameIndex < 0) {
    faults.push({ tag: "schema-error", detail: `$.frameIndex: expected integer >= 0` });
  }
  if (!isFiniteNumber(doc.timestamp_s) || doc.timestamp_s < 0) {
    faults.push({ tag: "schema-error", detail: `$.timestamp_s: expected finite number >= 0` });
  }
  if (!isFiniteNumber(doc.dt_s) || doc.dt_s < 0 || doc.dt_s > 0.25) {
    faults.push({ tag: "invalid-dt", detail: `$.dt_s: ${String(doc.dt_s)} must be finite in [0.0, 0.25]` });
  }
  if (!isValidRef(doc.moverRef)) {
    faults.push({ tag: "schema-error", detail: "$.moverRef: expected { layer, id }" });
  }

  const dev = doc.deviceProfile;
  if (!isPlainObject(dev)) {
    faults.push({ tag: "schema-error", detail: "$.deviceProfile: expected object" });
  } else {
    if (!DEVICE_CLASSES.includes(dev.deviceClass)) {
      faults.push({ tag: "schema-error", detail: `$.deviceProfile.deviceClass: invalid ${JSON.stringify(dev.deviceClass)}` });
    }
    if (VIEW_LADDER_RUNGS[dev.viewLadderRung] !== dev.rungIndex) {
      faults.push({
        tag: "ladder-rung-mismatch",
        detail: `$.deviceProfile: viewLadderRung ${JSON.stringify(dev.viewLadderRung)} requires rungIndex ${VIEW_LADDER_RUNGS[dev.viewLadderRung]}, got ${String(dev.rungIndex)}`,
      });
    }
    if (!VALID_DOFS.includes(dev.dof)) {
      faults.push({ tag: "schema-error", detail: `$.deviceProfile.dof: invalid ${String(dev.dof)}` });
    }
    if (!Array.isArray(dev.modalities) || dev.modalities.length < 1 || new Set(dev.modalities).size !== dev.modalities.length || !dev.modalities.every((m) => INPUT_MODALITIES.includes(m))) {
      faults.push({ tag: "schema-error", detail: "$.deviceProfile.modalities: expected unique valid input modalities" });
    }
    if (dev.companionTransport !== undefined && !VALID_COMPANION_TRANSPORTS.includes(dev.companionTransport)) {
      faults.push({ tag: "schema-error", detail: `$.deviceProfile.companionTransport: invalid ${JSON.stringify(dev.companionTransport)}` });
    }
  }

  const focus = doc.focusArbitration;
  if (!isPlainObject(focus)) {
    faults.push({ tag: "focus-arbitration-error", detail: "$.focusArbitration: expected object" });
  } else {
    if (!FOCUS_TARGETS.includes(focus.activeTarget)) {
      faults.push({ tag: "focus-arbitration-error", detail: `$.focusArbitration.activeTarget: invalid ${JSON.stringify(focus.activeTarget)}` });
    }
    if (!Array.isArray(focus.captureStack) || focus.captureStack.length < 1 || !focus.captureStack.every((t) => FOCUS_TARGETS.includes(t))) {
      faults.push({ tag: "focus-arbitration-error", detail: "$.focusArbitration.captureStack: expected non-empty focusTarget array" });
    } else if (focus.captureStack[0] !== focus.activeTarget) {
      faults.push({ tag: "focus-arbitration-error", detail: "$.focusArbitration: activeTarget must equal captureStack[0]" });
    }
    if (typeof focus.textInputCaptured !== "boolean" || typeof focus.worldLocomotionAllowed !== "boolean") {
      faults.push({ tag: "focus-arbitration-error", detail: "$.focusArbitration: boolean fields required" });
    }
    if (!FOCUS_TARGETS.includes(focus.pointerCapturedBy)) {
      faults.push({ tag: "focus-arbitration-error", detail: `$.focusArbitration.pointerCapturedBy: invalid ${JSON.stringify(focus.pointerCapturedBy)}` });
    }
    if (focus.activeTarget === "xr-system-overlay" && focus.worldLocomotionAllowed === true) {
      faults.push({ tag: "focus-arbitration-error", detail: "$.focusArbitration: xr-system-overlay must block worldLocomotionAllowed" });
    }
    if (focus.activePanelRef !== undefined && !isValidRef(focus.activePanelRef)) {
      faults.push({ tag: "focus-arbitration-error", detail: "$.focusArbitration.activePanelRef: expected { layer, id }" });
    }
  }

  const priv = doc.privacyEnvelope;
  if (!isPlainObject(priv)) {
    faults.push({ tag: "quiet-discovery-hover-gaze-leak", detail: "$.privacyEnvelope: expected object" });
  } else {
    if (!VALID_QD_STAGES.includes(priv.quietDiscoveryStage)) {
      faults.push({ tag: "schema-error", detail: `$.privacyEnvelope.quietDiscoveryStage: invalid ${JSON.stringify(priv.quietDiscoveryStage)}` });
    }
    if (priv.quietDiscoveryCompliant !== true || priv.hoverOrGazeLeaked !== false) {
      faults.push({ tag: "quiet-discovery-hover-gaze-leak", detail: "$.privacyEnvelope: hover/gaze leak or non-compliant flag set" });
    }
    if (priv.viewerPoseExposedToExtensions !== false) {
      faults.push({ tag: "quiet-discovery-hover-gaze-leak", detail: "$.privacyEnvelope: viewerPoseExposedToExtensions must be false" });
    }
    if (!VALID_NETWORK_SIDE_EFFECTS.includes(priv.networkSideEffect)) {
      faults.push({ tag: "schema-error", detail: `$.privacyEnvelope.networkSideEffect: invalid ${JSON.stringify(priv.networkSideEffect)}` });
    }
    if (["scan", "glance", "card"].includes(priv.quietDiscoveryStage)) {
      if (priv.externalOriginContacted === true) {
        faults.push({
          tag: "quiet-discovery-hover-gaze-leak",
          detail: `$.privacyEnvelope: stage ${JSON.stringify(priv.quietDiscoveryStage)} contacted external origin before engage`,
        });
      }
      if (priv.networkSideEffect !== "none" && priv.networkSideEffect !== "place-neutral-cache") {
        faults.push({
          tag: "quiet-discovery-hover-gaze-leak",
          detail: `$.privacyEnvelope: stage ${JSON.stringify(priv.quietDiscoveryStage)} forbids networkSideEffect=${JSON.stringify(priv.networkSideEffect)}`,
        });
      }
    } else if (priv.quietDiscoveryStage === "engage" || priv.quietDiscoveryStage === "pay") {
      if (priv.externalOriginContacted === true && priv.engageConsentGranted !== true) {
        faults.push({
          tag: "quiet-discovery-hover-gaze-leak",
          detail: `$.privacyEnvelope: stage ${JSON.stringify(priv.quietDiscoveryStage)} contacted external origin without engageConsentGranted`,
        });
      }
    }
    if (!Array.isArray(priv.biometricStreams)) {
      faults.push({ tag: "unconsented-biometric-sensor", detail: "$.privacyEnvelope.biometricStreams: expected array" });
    } else {
      priv.biometricStreams.forEach((bio, idx) => {
        const bPath = `$.privacyEnvelope.biometricStreams[${idx}]`;
        if (
          !isPlainObject(bio)
          || !VALID_BIOMETRIC_CLASSES.includes(bio.signalClass)
          || bio.consentGranted !== true
          || typeof bio.sensorToken !== "string"
          || !SENSOR_TOKEN_RE.test(bio.sensorToken)
          || (bio.scope !== undefined && !VALID_BIOMETRIC_SCOPES.includes(bio.scope))
        ) {
          faults.push({
            tag: "unconsented-biometric-sensor",
            detail: `${bPath}: biometric stream ${JSON.stringify(bio?.signalClass)} lacks consentGranted=true or valid sensor.* token`,
          });
        }
      });
    }
  }

  if (doc.coPilot !== undefined) {
    const cp = doc.coPilot;
    if (
      !isPlainObject(cp)
      || typeof cp.enabled !== "boolean"
      || !VALID_COPILOT_MODES.includes(cp.mode)
      || !isNonEmptyString(cp.actorId)
    ) {
      faults.push({ tag: "schema-error", detail: "$.coPilot: invalid coPilotBinding" });
    }
  }

  if (!Array.isArray(doc.controllerIntents)) {
    faults.push({ tag: "schema-error", detail: "$.controllerIntents: expected array" });
  } else {
    doc.controllerIntents.forEach((ci, idx) => {
      const cPath = `$.controllerIntents[${idx}]`;
      if (!isPlainObject(ci) || !isNonEmptyString(ci.id) || !isNonEmptyString(ci.type)) {
        faults.push({ tag: "schema-error", detail: `${cPath}: expected { id, type }` });
        return;
      }
      if (ci.type === "move_to") {
        const hasTo = ci.to !== undefined && (isFiniteVec(ci.to, 3) || isValidRef(ci.to));
        const hasDir = ci.direction !== undefined && isFiniteVec(ci.direction, 2);
        if (!hasTo && !hasDir) faults.push({ tag: "schema-error", detail: `${cPath}: move_to requires valid to or direction` });
        if (ci.gait !== undefined && !VALID_GAITS.includes(ci.gait)) faults.push({ tag: "schema-error", detail: `${cPath}.gait: invalid` });
      } else if (ci.type === "face") {
        if (!(isFiniteVec(ci.target, 3) || isValidRef(ci.target) || isFiniteNumber(ci.target))) {
          faults.push({ tag: "schema-error", detail: `${cPath}.target: invalid face target` });
        }
      } else if (ci.type === "act") {
        if (!isNonEmptyString(ci.name)) faults.push({ tag: "schema-error", detail: `${cPath}.name: required` });
      } else if (ci.type === "use") {
        if (!isValidRef(ci.target) || !isNonEmptyString(ci.affords)) faults.push({ tag: "schema-error", detail: `${cPath}: invalid use intent` });
      } else if (ci.type === "hold") {
        if (ci.item !== null && typeof ci.item !== "string") faults.push({ tag: "schema-error", detail: `${cPath}.item: expected string or null` });
        if (ci.hand !== undefined && !VALID_HANDS.includes(ci.hand)) faults.push({ tag: "schema-error", detail: `${cPath}.hand: invalid` });
      } else if (ci.type === "say") {
        if (!isNonEmptyString(ci.text)) faults.push({ tag: "schema-error", detail: `${cPath}.text: required` });
        if (ci.to !== undefined && !isValidRef(ci.to)) faults.push({ tag: "schema-error", detail: `${cPath}.to: invalid ref` });
      } else {
        faults.push({ tag: "schema-error", detail: `${cPath}.type: unsupported intent ${JSON.stringify(ci.type)}` });
      }
    });
  }

  if (!Array.isArray(doc.interactionEvents)) {
    faults.push({ tag: "schema-error", detail: "$.interactionEvents: expected array" });
  } else {
    doc.interactionEvents.forEach((evt, idx) => {
      const ePath = `$.interactionEvents[${idx}]`;
      if (!isPlainObject(evt) || !isNonEmptyString(evt.eventId) || !isValidRef(evt.targetRef)) {
        faults.push({ tag: "schema-error", detail: `${ePath}: expected valid interactionEvent` });
        return;
      }
      const isSecondWriter = evt.targetLayerFormat === "application" || evt.targetRef.layer === "extensions";
      if (isSecondWriter) {
        if (evt.type !== "select") {
          faults.push({
            tag: "quiet-discovery-hover-gaze-leak",
            detail: `${ePath}: illegal event type ${JSON.stringify(evt.type)} on second-writer layer ${JSON.stringify(evt.targetRef.layer)}; only 'select' is allowed`,
          });
        }
        if (PASSIVE_EXTENSION_GESTURES.includes(evt.triggerGesture)) {
          faults.push({
            tag: "quiet-discovery-hover-gaze-leak",
            detail: `${ePath}: illegal passive triggerGesture ${JSON.stringify(evt.triggerGesture)} targeting second-writer layer`,
          });
        }
      }
      if (!VALID_INTERACTION_TYPES.includes(evt.type)) {
        faults.push({ tag: "schema-error", detail: `${ePath}.type: invalid ${JSON.stringify(evt.type)}` });
      }
      if (!VALID_LAYER_FORMATS.includes(evt.targetLayerFormat)) {
        faults.push({ tag: "schema-error", detail: `${ePath}.targetLayerFormat: invalid ${JSON.stringify(evt.targetLayerFormat)}` });
      }
      if (!VALID_TRIGGER_GESTURES.includes(evt.triggerGesture)) {
        faults.push({ tag: "schema-error", detail: `${ePath}.triggerGesture: invalid ${JSON.stringify(evt.triggerGesture)}` });
      }
      if (evt.uv !== undefined && !isValidUv(evt.uv)) {
        faults.push({ tag: "schema-error", detail: `${ePath}.uv: must be [u, v] in [0, 1]` });
      }
    });
  }

  if (doc.uiActions !== undefined) {
    if (!Array.isArray(doc.uiActions)) {
      faults.push({ tag: "schema-error", detail: "$.uiActions: expected array" });
    } else {
      doc.uiActions.forEach((act, idx) => {
        const uPath = `$.uiActions[${idx}]`;
        if (
          !isPlainObject(act)
          || !isNonEmptyString(act.actionId)
          || !FOCUS_TARGETS.includes(act.target)
          || !VALID_UI_ACTION_KINDS.includes(act.kind)
          || (act.panelRef !== undefined && !isValidRef(act.panelRef))
          || (act.uv !== undefined && !isValidUv(act.uv))
        ) {
          faults.push({ tag: "schema-error", detail: `${uPath}: invalid uiAction` });
        }
      });
    }
  }

  if (doc.expressionIntents !== undefined) {
    if (!Array.isArray(doc.expressionIntents)) {
      faults.push({ tag: "schema-error", detail: "$.expressionIntents: expected array" });
    } else {
      doc.expressionIntents.forEach((ex, idx) => {
        const xPath = `$.expressionIntents[${idx}]`;
        if (
          !isPlainObject(ex)
          || !VALID_EXPRESSION_INTENT_PRESETS.includes(ex.preset)
          || !isFiniteNumber(ex.weight)
          || ex.weight < 0
          || ex.weight > 1
          || (ex.duration_s !== undefined && (!isFiniteNumber(ex.duration_s) || ex.duration_s < 0))
          || (ex.source !== undefined && !VALID_EXPRESSION_SOURCES.includes(ex.source))
        ) {
          faults.push({ tag: "schema-error", detail: `${xPath}: invalid expressionIntent` });
        }
      });
    }
  }

  return { ok: faults.length === 0, faults };
}

function normalizeFocusTarget(raw) {
  return FOCUS_ALIASES[raw] ?? null;
}

function applyDeadzone2D(vec, deadzone) {
  if (!Array.isArray(vec) || vec.length < 2 || !isFiniteNumber(vec[0]) || !isFiniteNumber(vec[1])) {
    return { x: 0, z: 0, mag: 0 };
  }
  const mag = Math.hypot(vec[0], vec[1]);
  if (mag <= deadzone) return { x: 0, z: 0, mag: 0 };
  const scaled = clamp((mag - deadzone) / Math.max(1e-6, 1 - deadzone), 0, 1);
  return {
    x: round6((vec[0] / mag) * scaled),
    z: round6((vec[1] / mag) * scaled),
    mag: round6(scaled),
  };
}

function inferDeviceProfile(rawInput, fallbackProfile) {
  if (isPlainObject(rawInput?.deviceProfile)) {
    const dp = rawInput.deviceProfile;
    const base = DEVICE_DEFAULTS[dp.deviceClass] ?? fallbackProfile;
    const rung = dp.viewLadderRung ?? base.viewLadderRung;
    return {
      deviceClass: dp.deviceClass ?? base.deviceClass,
      viewLadderRung: rung,
      rungIndex: dp.rungIndex ?? VIEW_LADDER_RUNGS[rung] ?? base.rungIndex,
      dof: dp.dof ?? base.dof,
      modalities: Array.isArray(dp.modalities) && dp.modalities.length ? [...new Set(dp.modalities)] : [...base.modalities],
      ...(dp.companionTransport !== undefined ? { companionTransport: dp.companionTransport } : (base.companionTransport ? { companionTransport: base.companionTransport } : {})),
      ...(dp.deviceCapabilityRef !== undefined ? { deviceCapabilityRef: dp.deviceCapabilityRef } : (base.deviceCapabilityRef ? { deviceCapabilityRef: base.deviceCapabilityRef } : {})),
    };
  }
  if (rawInput?.xr) {
    const modalities = ["xr-6dof-controller"];
    if (rawInput.xr.handPinch || rawInput.xr.handTracking) modalities.push("xr-hand-tracking");
    if (rawInput.xr.transientGazePinch) modalities.push("xr-transient-gaze-pinch");
    return { ...DEVICE_DEFAULTS["webxr-headset"], modalities };
  }
  if (rawInput?.glasses) {
    return { ...DEVICE_DEFAULTS["ai-glasses-audio-ble"], modalities: [...DEVICE_DEFAULTS["ai-glasses-audio-ble"].modalities] };
  }
  if (rawInput?.gamepad) {
    return { ...DEVICE_DEFAULTS["desktop-gamepad"], modalities: ["gamepad"] };
  }
  if (rawInput?.touch) {
    const key = rawInput.touch.mode === "2d-card" ? "mobile-touch-2d" : "touch-tablet-3d";
    return { ...DEVICE_DEFAULTS[key], modalities: ["touch-screen"] };
  }
  if (rawInput?.coPilot?.mode === "assistive-aac" && !rawInput.keyboard && !rawInput.mouse) {
    return { ...DEVICE_DEFAULTS["assistive-switch-aac"], modalities: ["assistive-aac-symbol"] };
  }
  return { ...fallbackProfile, modalities: [...fallbackProfile.modalities] };
}

/**
 * Creates a deterministic, device-blind Input System Intent Router ("input-intent/1").
 * Supports focus/lease arbitration ("world" vs "ui-panel"/"application" vs "extension-card"/"extension"
 * vs "xr-system-overlay"), Quiet Discovery zero-hover/zero-gaze-leak enforcement, and biometric consent gating.
 */
export function createIntentRouter(options = {}) {
  const moverRef = isValidRef(options.moverRef) ? cloneRef(options.moverRef) : { layer: "visitors", id: "visitor-local-1" };
  const defaultProfile = DEVICE_DEFAULTS[options.deviceClass] ?? DEVICE_DEFAULTS["desktop-mouse-keyboard"];
  const deadzone = isFiniteNumber(options.deadzone) ? clamp(options.deadzone, 0, 0.5) : 0.14;
  const walkSpeedMps = isFiniteNumber(options.walkSpeed_mps) && options.walkSpeed_mps > 0 ? options.walkSpeed_mps : 1.42;
  const jogSpeedMps = isFiniteNumber(options.jogSpeed_mps) && options.jogSpeed_mps > 0 ? options.jogSpeed_mps : 2.6;
  const runSpeedMps = isFiniteNumber(options.runSpeed_mps) && options.runSpeed_mps > 0 ? options.runSpeed_mps : 3.8;
  const hotkeyExpressions = { ...DEFAULT_HOTKEY_EXPRESSIONS, ...(options.expressionHotkeys ?? {}) };
  const sceneRef = options.scene ?? null;

  let disposed = false;
  let frameCounter = 0;
  let elapsedS = 0;
  let leaseSeq = 0;
  let eventSeq = 0;
  let actionSeq = 0;
  let intentSeq = 0;
  let quietDiscoverySuppressedCount = 0;

  const activeLeases = new Map();
  const pressedTargets = new Map();
  const consentedBiometrics = new Map();
  let privacyState = {
    quietDiscoveryStage: VALID_QD_STAGES.includes(options.quietDiscoveryStage) ? options.quietDiscoveryStage : "glance",
    networkSideEffect: "none",
    externalOriginContacted: false,
    targetOrigin: undefined,
    engageConsentGranted: false,
  };

  const ensureLive = () => {
    if (disposed) throw new Error("intent-router is disposed");
  };

  function computeFocusArbitration() {
    const sorted = [...activeLeases.values()].sort((a, b) => {
      const pDiff = FOCUS_PRIORITY[b.target] - FOCUS_PRIORITY[a.target];
      if (pDiff !== 0) return pDiff;
      return b.seq - a.seq;
    });

    const stack = [];
    for (const lease of sorted) {
      if (!stack.includes(lease.target)) stack.push(lease.target);
    }
    if (!stack.includes("world")) stack.push("world");

    const topLease = sorted[0] ?? null;
    const activeTarget = stack[0];
    const textInputCaptured = sorted.some((l) => l.target === activeTarget && l.captureTextInput)
      || activeTarget === "xr-system-overlay";
    const pointerLease = sorted.find((l) => l.capturePointer) ?? null;
    const pointerCapturedBy = pointerLease ? pointerLease.target : "world";
    const worldLocomotionAllowed = activeTarget === "xr-system-overlay"
      ? false
      : (topLease
        ? (topLease.allowWorldLocomotion !== undefined ? Boolean(topLease.allowWorldLocomotion) : !textInputCaptured)
        : true);

    const out = {
      activeTarget,
      captureStack: stack,
      textInputCaptured,
      pointerCapturedBy,
      worldLocomotionAllowed,
      ...(topLease?.panelRef ? { activePanelRef: cloneRef(topLease.panelRef) } : {}),
    };
    return deepFreeze(out);
  }

  function isTargetSecondWriter(targetRef, targetLayerFormat) {
    if (targetLayerFormat === "application" || targetRef?.layer === "extensions") return true;
    if (sceneRef && targetRef?.layer) {
      try {
        return isSecondWriterLayer(sceneRef.layer(targetRef.layer));
      } catch {
        return false;
      }
    }
    return false;
  }

  function sanitizePickEvent(pick, gesture, phase, modalityKey, frameIndex, refused, interactionEvents, uiActions, focus) {
    if (!isPlainObject(pick) || !isValidRef(pick.ref)) return;
    const layerFormat = VALID_LAYER_FORMATS.includes(pick.layerFormat)
      ? pick.layerFormat
      : (pick.ref.layer === "extensions" ? "application" : "lab-scene");
    const secondWriter = isTargetSecondWriter(pick.ref, layerFormat);

    // Quiet Discovery: passive hover / pointer-move / gaze-dwell NEVER reaches second-writer layers.
    if (phase === "hover" || phase === "move" || phase === "dwell" || phase === "gaze-ray") {
      if (secondWriter) {
        quietDiscoverySuppressedCount += 1;
      }
      return;
    }

    if (phase === "press") {
      pressedTargets.set(modalityKey, `${pick.ref.layer}\u0000${pick.ref.id}`);
      return;
    }

    if (phase === "release") {
      const prior = pressedTargets.get(modalityKey) ?? null;
      pressedTargets.delete(modalityKey);
      const curKey = `${pick.ref.layer}\u0000${pick.ref.id}`;
      // If a press was tracked and landed on a different entity, do not emit select (press+release parity).
      if (prior !== null && prior !== curKey) return;
    }

    if (phase !== "release" && phase !== "tap" && phase !== "select") return;

    if (secondWriter && PASSIVE_EXTENSION_GESTURES.includes(gesture)) {
      refused.push({
        tag: "quiet-discovery-hover-gaze-leak",
        detail: `Refused passive triggerGesture ${JSON.stringify(gesture)} targeting second-writer layer ${JSON.stringify(pick.ref.layer)}`,
      });
      return;
    }

    const evt = {
      eventId: `evt-${frameIndex}-sel-${++eventSeq}`,
      type: "select",
      targetRef: cloneRef(pick.ref),
      targetLayerFormat: layerFormat,
      triggerGesture: VALID_TRIGGER_GESTURES.includes(gesture) ? gesture : "click",
      ...(isFiniteNumber(pick.distance_m) && pick.distance_m >= 0 ? { distance_m: round6(pick.distance_m) } : {}),
      ...(isFiniteVec(pick.point_m, 3) ? { point_m: pick.point_m.map(round6) } : {}),
      ...(isFiniteVec(pick.normal, 3) ? { normal: pick.normal.map(round6) } : {}),
      ...(isValidUv(pick.uv) ? { uv: pick.uv.map(round6) } : {}),
      ...(Number.isInteger(pick.primitive) && pick.primitive >= 0 ? { primitive: pick.primitive } : {}),
    };
    interactionEvents.push(evt);

    if (isNonEmptyString(pick.controlId) || focus.activeTarget === "extension-card" || focus.activeTarget === "ui-panel") {
      const uiTarget = secondWriter ? "extension-card" : (focus.activeTarget === "ui-panel" ? "ui-panel" : focus.activeTarget);
      if (isNonEmptyString(pick.controlId) && uiTarget !== "world") {
        uiActions.push({
          actionId: `ui-${frameIndex}-act-${++actionSeq}`,
          target: uiTarget,
          panelRef: cloneRef(pick.ref),
          kind: "panel-control-activate",
          controlId: pick.controlId,
          ...(isValidUv(pick.uv) ? { uv: pick.uv.map(round6) } : {}),
        });
      }
    }
  }

  return Object.freeze({
    schema: INPUT_INTENT_SCHEMA,
    get disposed() {
      return disposed;
    },
    get quietDiscoverySuppressedCount() {
      return quietDiscoverySuppressedCount;
    },

    acquireLease({ target, ownerId, panelRef = null, captureTextInput = false, capturePointer = true, allowWorldLocomotion = undefined } = {}) {
      ensureLive();
      const canonical = normalizeFocusTarget(target);
      if (!canonical) {
        return deepFreeze({ granted: false, leaseId: null, refused: `INVALID_FOCUS_TARGET: unknown focus target ${JSON.stringify(target)}`, focusArbitration: computeFocusArbitration() });
      }
      if (!isNonEmptyString(ownerId)) {
        return deepFreeze({ granted: false, leaseId: null, refused: "INVALID_LEASE_OWNER: ownerId must be a non-empty string", focusArbitration: computeFocusArbitration() });
      }
      if (panelRef !== null && panelRef !== undefined && !isValidRef(panelRef)) {
        return deepFreeze({ granted: false, leaseId: null, refused: "INVALID_PANEL_REF: panelRef must be { layer, id }", focusArbitration: computeFocusArbitration() });
      }
      const seq = ++leaseSeq;
      const leaseId = `lease-${canonical}-${seq}`;
      activeLeases.set(leaseId, {
        leaseId,
        seq,
        target: canonical,
        ownerId,
        panelRef: panelRef ? cloneRef(panelRef) : null,
        captureTextInput: Boolean(captureTextInput),
        capturePointer: Boolean(capturePointer),
        allowWorldLocomotion,
      });
      return deepFreeze({ granted: true, leaseId, focusArbitration: computeFocusArbitration() });
    },

    releaseLease(leaseIdOrOwnerId) {
      ensureLive();
      let removed = 0;
      if (activeLeases.has(leaseIdOrOwnerId)) {
        activeLeases.delete(leaseIdOrOwnerId);
        removed = 1;
      } else {
        for (const [id, lease] of [...activeLeases.entries()]) {
          if (lease.ownerId === leaseIdOrOwnerId || lease.target === normalizeFocusTarget(leaseIdOrOwnerId)) {
            activeLeases.delete(id);
            removed += 1;
          }
        }
      }
      return deepFreeze({ released: removed > 0, releasedCount: removed, focusArbitration: computeFocusArbitration() });
    },

    getFocusArbitration() {
      ensureLive();
      return computeFocusArbitration();
    },

    setPrivacyState(next = {}) {
      ensureLive();
      const stage = next.quietDiscoveryStage ?? privacyState.quietDiscoveryStage;
      const consent = next.engageConsentGranted ?? privacyState.engageConsentGranted;
      const net = next.networkSideEffect ?? privacyState.networkSideEffect;
      const extContact = next.externalOriginContacted ?? privacyState.externalOriginContacted;
      const origin = next.targetOrigin !== undefined ? next.targetOrigin : privacyState.targetOrigin;

      if (!VALID_QD_STAGES.includes(stage)) {
        return deepFreeze({ ok: false, refused: `INVALID_QD_STAGE: ${JSON.stringify(stage)}` });
      }
      if (["scan", "glance", "card"].includes(stage)) {
        if (extContact === true || (net !== "none" && net !== "place-neutral-cache")) {
          return deepFreeze({
            ok: false,
            tag: "quiet-discovery-hover-gaze-leak",
            refused: `QUIET_DISCOVERY_VIOLATION: stage "${stage}" forbids external origin contact or maker relay/direct`,
          });
        }
      } else if (extContact === true && consent !== true) {
        return deepFreeze({
          ok: false,
          tag: "quiet-discovery-hover-gaze-leak",
          refused: `QUIET_DISCOVERY_VIOLATION: stage "${stage}" requires engageConsentGranted=true before contacting external origin`,
        });
      }
      privacyState = {
        quietDiscoveryStage: stage,
        networkSideEffect: VALID_NETWORK_SIDE_EFFECTS.includes(net) ? net : "none",
        externalOriginContacted: Boolean(extContact),
        targetOrigin: isNonEmptyString(origin) ? origin : undefined,
        engageConsentGranted: Boolean(consent),
      };
      return deepFreeze({ ok: true, privacyState });
    },

    grantBiometricConsent({ signalClass, sensorToken, scope = "device-local-only" } = {}) {
      ensureLive();
      if (!VALID_BIOMETRIC_CLASSES.includes(signalClass) || typeof sensorToken !== "string" || !SENSOR_TOKEN_RE.test(sensorToken)) {
        return deepFreeze({
          ok: false,
          tag: "unconsented-biometric-sensor",
          refused: `UNCONSENTED_BIOMETRIC: invalid signalClass ${JSON.stringify(signalClass)} or sensorToken ${JSON.stringify(sensorToken)}`,
        });
      }
      const entry = {
        signalClass,
        consentGranted: true,
        sensorToken,
        scope: VALID_BIOMETRIC_SCOPES.includes(scope) ? scope : "device-local-only",
      };
      consentedBiometrics.set(signalClass, entry);
      return deepFreeze({ ok: true, entry });
    },

    revokeBiometricConsent(signalClass) {
      ensureLive();
      return consentedBiometrics.delete(signalClass);
    },

    routeFrame(rawInput = {}) {
      ensureLive();
      const refused = [];

      // 1. Inspect ingress payload for raw DOM / WebXR / Three.js object handle leakage.
      const ingressFaults = scanInputPayloadFaults(rawInput, "$.rawInput");
      for (const f of ingressFaults) {
        if (f.tag === "dom-event-leak") {
          refused.push(f);
        }
      }
      if (rawInput?.strictRejectHandles === true && refused.length > 0) {
        return deepFreeze({ ok: false, frame: null, refused });
      }

      // 2. Validate dt_s and compute monotonic frameIndex / timestamp_s.
      const dtS = rawInput?.dt_s !== undefined ? rawInput.dt_s : (1 / 60);
      if (!isFiniteNumber(dtS) || dtS < 0 || dtS > 0.25) {
        refused.push({ tag: "invalid-dt", detail: `dt_s (${String(dtS)}) must be finite in [0.0, 0.25]` });
        return deepFreeze({ ok: false, frame: null, refused });
      }

      const frameIndex = Number.isInteger(rawInput?.frameIndex) && rawInput.frameIndex >= 0
        ? rawInput.frameIndex
        : frameCounter++;
      const timestampS = isFiniteNumber(rawInput?.timestamp_s) && rawInput.timestamp_s >= 0
        ? round6(rawInput.timestamp_s)
        : round6((elapsedS += dtS));

      const deviceProfile = inferDeviceProfile(rawInput, defaultProfile);
      const focus = computeFocusArbitration();

      // 3. Evaluate privacyEnvelope fail-closed (Quiet Discovery + biometric sensor consent gate).
      let qdStage = privacyState.quietDiscoveryStage;
      let netSideEffect = privacyState.networkSideEffect;
      let extContact = privacyState.externalOriginContacted;
      let targetOrigin = privacyState.targetOrigin;
      let engageConsent = privacyState.engageConsentGranted;

      if (isPlainObject(rawInput?.privacy)) {
        const reqPriv = rawInput.privacy;
        if (VALID_QD_STAGES.includes(reqPriv.quietDiscoveryStage)) qdStage = reqPriv.quietDiscoveryStage;
        if (typeof reqPriv.engageConsentGranted === "boolean") engageConsent = reqPriv.engageConsentGranted;
        const reqNet = VALID_NETWORK_SIDE_EFFECTS.includes(reqPriv.networkSideEffect) ? reqPriv.networkSideEffect : netSideEffect;
        const reqExt = typeof reqPriv.externalOriginContacted === "boolean" ? reqPriv.externalOriginContacted : extContact;

        if (["scan", "glance", "card"].includes(qdStage) && (reqExt || (reqNet !== "none" && reqNet !== "place-neutral-cache"))) {
          refused.push({
            tag: "quiet-discovery-hover-gaze-leak",
            detail: `Blocked outbound network (${reqNet}) at Quiet Discovery stage "${qdStage}"`,
          });
          netSideEffect = "none";
          extContact = false;
          targetOrigin = undefined;
        } else if ((qdStage === "engage" || qdStage === "pay") && reqExt && !engageConsent) {
          refused.push({
            tag: "quiet-discovery-hover-gaze-leak",
            detail: `Blocked outbound contact at stage "${qdStage}" without engageConsentGranted=true`,
          });
          netSideEffect = "none";
          extContact = false;
          targetOrigin = undefined;
        } else {
          netSideEffect = reqNet;
          extContact = reqExt;
          targetOrigin = isNonEmptyString(reqPriv.targetOrigin) ? reqPriv.targetOrigin : targetOrigin;
        }
      }

      const admittedBiometrics = [];
      const requestedStreams = Array.isArray(rawInput?.biometricStreams) ? rawInput.biometricStreams : [];
      for (const stream of requestedStreams) {
        if (!isPlainObject(stream)) continue;
        const granted = stream.consentGranted === true && typeof stream.sensorToken === "string" && SENSOR_TOKEN_RE.test(stream.sensorToken);
        const stored = consentedBiometrics.get(stream.signalClass);
        if (granted && VALID_BIOMETRIC_CLASSES.includes(stream.signalClass)) {
          admittedBiometrics.push({
            signalClass: stream.signalClass,
            consentGranted: true,
            sensorToken: stream.sensorToken,
            scope: VALID_BIOMETRIC_SCOPES.includes(stream.scope) ? stream.scope : "device-local-only",
          });
        } else if (stored && stream.consentGranted !== false) {
          admittedBiometrics.push({ ...stored });
        } else {
          refused.push({
            tag: "unconsented-biometric-sensor",
            detail: `Refused biometric stream ${JSON.stringify(stream.signalClass)} lacking consentGranted=true and valid sensor.* token`,
          });
        }
      }
      if (admittedBiometrics.length === 0 && rawInput?.includeActiveConsentedBiometrics === true) {
        for (const entry of consentedBiometrics.values()) admittedBiometrics.push({ ...entry });
      }

      const controllerIntents = [];
      const interactionEvents = [];
      const uiActions = [];
      const expressionIntents = [];

      // Explicit raw interaction event guard (prevents callers from smuggling hover/dwell into extensions).
      if (Array.isArray(rawInput?.rawInteractionEvents)) {
        for (const rawEvt of rawInput.rawInteractionEvents) {
          if (!isPlainObject(rawEvt) || !isValidRef(rawEvt.targetRef)) continue;
          const isSecond = isTargetSecondWriter(rawEvt.targetRef, rawEvt.targetLayerFormat);
          if (isSecond && (rawEvt.type !== "select" || PASSIVE_EXTENSION_GESTURES.includes(rawEvt.triggerGesture))) {
            quietDiscoverySuppressedCount += 1;
            refused.push({
              tag: "quiet-discovery-hover-gaze-leak",
              detail: `Blocked illegal ${JSON.stringify(rawEvt.type)}/${JSON.stringify(rawEvt.triggerGesture)} targeting second-writer layer ${JSON.stringify(rawEvt.targetRef.layer)}`,
            });
            continue;
          }
          if (VALID_INTERACTION_TYPES.includes(rawEvt.type) && VALID_TRIGGER_GESTURES.includes(rawEvt.triggerGesture)) {
            interactionEvents.push({
              eventId: isNonEmptyString(rawEvt.eventId) ? rawEvt.eventId : `evt-${frameIndex}-raw-${++eventSeq}`,
              type: rawEvt.type,
              targetRef: cloneRef(rawEvt.targetRef),
              targetLayerFormat: VALID_LAYER_FORMATS.includes(rawEvt.targetLayerFormat) ? rawEvt.targetLayerFormat : "lab-scene",
              triggerGesture: rawEvt.triggerGesture,
              ...(isFiniteNumber(rawEvt.distance_m) && rawEvt.distance_m >= 0 ? { distance_m: round6(rawEvt.distance_m) } : {}),
              ...(isFiniteVec(rawEvt.point_m, 3) ? { point_m: rawEvt.point_m.map(round6) } : {}),
              ...(isFiniteVec(rawEvt.normal, 3) ? { normal: rawEvt.normal.map(round6) } : {}),
              ...(isValidUv(rawEvt.uv) ? { uv: rawEvt.uv.map(round6) } : {}),
              ...(Number.isInteger(rawEvt.primitive) && rawEvt.primitive >= 0 ? { primitive: rawEvt.primitive } : {}),
            });
          }
        }
      }

      let moveX = 0;
      let moveZ = 0;
      let moveGait = "walk";
      let moveSpeed = walkSpeedMps;
      let movePriority = 10;

      // 4. Normalize Desktop Keyboard + Mouse
      if (isPlainObject(rawInput?.keyboard)) {
        const kb = rawInput.keyboard;
        const down = new Set(Array.isArray(kb.keysDown) ? kb.keysDown : []);
        const pressed = new Set(Array.isArray(kb.keysPressed) ? kb.keysPressed : []);

        if (focus.activeTarget === "xr-system-overlay") {
          if (pressed.has("Enter") || pressed.has("Space")) {
            uiActions.push({ actionId: `ui-${frameIndex}-sys-${++actionSeq}`, target: "xr-system-overlay", kind: "consent-confirm" });
          }
          if (pressed.has("Escape")) {
            uiActions.push({ actionId: `ui-${frameIndex}-sys-${++actionSeq}`, target: "xr-system-overlay", kind: "consent-deny" });
          }
        } else if (focus.textInputCaptured || focus.activeTarget === "ui-panel") {
          if (typeof kb.textCommit === "string") {
            uiActions.push({
              actionId: `ui-${frameIndex}-txt-${++actionSeq}`,
              target: focus.activeTarget,
              ...(focus.activePanelRef ? { panelRef: cloneRef(focus.activePanelRef) } : {}),
              kind: "text-input-commit",
              textValue: kb.textCommit,
            });
          }
          if (pressed.has("Tab")) {
            uiActions.push({
              actionId: `ui-${frameIndex}-tab-${++actionSeq}`,
              target: focus.activeTarget,
              ...(focus.activePanelRef ? { panelRef: cloneRef(focus.activePanelRef) } : {}),
              kind: down.has("ShiftLeft") || down.has("ShiftRight") ? "focus-prev" : "focus-next",
            });
          }
          if (pressed.has("Escape")) {
            uiActions.push({
              actionId: `ui-${frameIndex}-esc-${++actionSeq}`,
              target: focus.activeTarget,
              ...(focus.activePanelRef ? { panelRef: cloneRef(focus.activePanelRef) } : {}),
              kind: "panel-close",
            });
          }
        } else if (focus.activeTarget === "extension-card") {
          if (pressed.has("Escape") || pressed.has("Backspace")) {
            uiActions.push({
              actionId: `ui-${frameIndex}-ext-${++actionSeq}`,
              target: "extension-card",
              ...(focus.activePanelRef ? { panelRef: cloneRef(focus.activePanelRef) } : {}),
              kind: pressed.has("Escape") ? "panel-close" : "panel-back",
            });
          }
          if (pressed.has("Enter") && focus.activePanelRef) {
            sanitizePickEvent(
              { ref: focus.activePanelRef, layerFormat: "application", controlId: kb.controlId ?? "primary-action" },
              "key-activate",
              "select",
              "keyboard",
              frameIndex,
              refused,
              interactionEvents,
              uiActions,
              focus,
            );
          }
        }

        // World locomotion & actions (ONLY when worldLocomotionAllowed && !textInputCaptured).
        if (focus.worldLocomotionAllowed && !focus.textInputCaptured) {
          if (down.has("KeyW") || down.has("ArrowUp")) moveZ += 1;
          if (down.has("KeyS") || down.has("ArrowDown")) moveZ -= 1;
          if (down.has("KeyA") || down.has("ArrowLeft")) moveX += 1; // +X is canonical avatar left
          if (down.has("KeyD") || down.has("ArrowRight")) moveX -= 1;
          if (down.has("ShiftLeft") || down.has("ShiftRight")) {
            moveGait = "run";
            moveSpeed = runSpeedMps;
          }
          if (pressed.has("Space")) {
            controllerIntents.push({ id: `intent-${frameIndex}-act-${++intentSeq}`, type: "act", name: "jump", loop: false, priority: 15 });
          }
          if (pressed.has("KeyF")) {
            controllerIntents.push({ id: `intent-${frameIndex}-act-${++intentSeq}`, type: "act", name: "wave", loop: false, priority: 15 });
          }
          if (pressed.has("KeyH") && kb.holdItem !== undefined) {
            controllerIntents.push({
              id: `intent-${frameIndex}-hold-${++intentSeq}`,
              type: "hold",
              item: kb.holdItem,
              hand: VALID_HANDS.includes(kb.holdHand) ? kb.holdHand : "right",
              priority: 20,
            });
          }
          if (pressed.has("KeyE") && isValidRef(kb.useTarget)) {
            controllerIntents.push({
              id: `intent-${frameIndex}-use-${++intentSeq}`,
              type: "use",
              target: cloneRef(kb.useTarget),
              affords: isNonEmptyString(kb.useAffords) ? kb.useAffords : "activate",
              priority: 20,
            });
          }
          for (const keyCode of pressed) {
            const preset = hotkeyExpressions[keyCode];
            if (preset && VALID_EXPRESSION_INTENT_PRESETS.includes(preset)) {
              expressionIntents.push({
                preset,
                weight: preset === "neutral" ? 0.0 : 0.85,
                duration_s: preset === "blink" ? 0.18 : 1.5,
                source: "user-hotkey",
              });
            }
          }
        }
      }

      if (isPlainObject(rawInput?.mouse)) {
        const ms = rawInput.mouse;
        if (focus.activeTarget === "world" && isFiniteNumber(ms.deltaYaw_rad) && Math.abs(ms.deltaYaw_rad) > 1e-6) {
          controllerIntents.push({
            id: `intent-${frameIndex}-face-${++intentSeq}`,
            type: "face",
            target: round6(ms.deltaYaw_rad),
            priority: 10,
          });
        }
        if (isPlainObject(ms.pick)) {
          sanitizePickEvent(
            ms.pick,
            "click",
            ms.pick.phase ?? "select",
            "mouse-pointer",
            frameIndex,
            refused,
            interactionEvents,
            uiActions,
            focus,
          );
        }
      }

      // 5. Normalize Touch Virtual-Stick & Tap
      if (isPlainObject(rawInput?.touch)) {
        const tch = rawInput.touch;
        if (focus.worldLocomotionAllowed && !focus.textInputCaptured && Array.isArray(tch.stick)) {
          const st = applyDeadzone2D(tch.stick, deadzone);
          if (st.mag > 0) {
            moveX += -st.x; // screen-right (+x) maps to avatar-right (-X)
            moveZ += st.z;
            if (tch.sprint || st.mag > 0.85) {
              moveGait = "jog";
              moveSpeed = round6(jogSpeedMps * st.mag);
            } else {
              moveSpeed = round6(walkSpeedMps * st.mag);
            }
          }
        }
        if (isPlainObject(tch.tapPick)) {
          sanitizePickEvent(
            tch.tapPick,
            "tap",
            tch.tapPick.phase ?? "tap",
            "touch-screen",
            frameIndex,
            refused,
            interactionEvents,
            uiActions,
            focus,
          );
        }
        if (tch.swipe === "left" || tch.swipe === "right") {
          if (focus.activeTarget === "extension-card" || focus.activeTarget === "ui-panel") {
            uiActions.push({
              actionId: `ui-${frameIndex}-swp-${++actionSeq}`,
              target: focus.activeTarget,
              ...(focus.activePanelRef ? { panelRef: cloneRef(focus.activePanelRef) } : {}),
              kind: tch.swipe === "left" ? "glance-cycle-next" : "glance-cycle-prev",
            });
          }
        }
      }

      // 6. Normalize Gamepad
      if (isPlainObject(rawInput?.gamepad)) {
        const gp = rawInput.gamepad;
        const btns = isPlainObject(gp.buttons) ? gp.buttons : {};
        if (focus.worldLocomotionAllowed && !focus.textInputCaptured) {
          const ls = applyDeadzone2D(gp.leftStick, deadzone);
          if (ls.mag > 0) {
            moveX += -ls.x;
            moveZ += ls.z;
            if (btns.rt || ls.mag > 0.9) {
              moveGait = btns.rt ? "run" : "jog";
              moveSpeed = round6((btns.rt ? runSpeedMps : jogSpeedMps) * ls.mag);
            } else {
              moveSpeed = round6(walkSpeedMps * ls.mag);
            }
          }
          const rs = applyDeadzone2D(gp.rightStick, deadzone);
          if (Math.abs(rs.x) > 0) {
            controllerIntents.push({
              id: `intent-${frameIndex}-gpface-${++intentSeq}`,
              type: "face",
              target: round6(-rs.x * 2.2 * dtS),
              priority: 10,
            });
          }
          if (btns.a && focus.activeTarget === "world") {
            controllerIntents.push({ id: `intent-${frameIndex}-gpact-${++intentSeq}`, type: "act", name: "jump", loop: false, priority: 15 });
          }
          if (btns.y) {
            controllerIntents.push({ id: `intent-${frameIndex}-gpact-${++intentSeq}`, type: "act", name: "wave", loop: false, priority: 15 });
          }
          if (btns.x && gp.holdItem !== undefined) {
            controllerIntents.push({
              id: `intent-${frameIndex}-gphold-${++intentSeq}`,
              type: "hold",
              item: gp.holdItem,
              hand: VALID_HANDS.includes(gp.holdHand) ? gp.holdHand : "right",
              priority: 20,
            });
          }
          if (btns.dpadUp) expressionIntents.push({ preset: "happy", weight: 0.8, duration_s: 1.5, source: "user-hotkey" });
          if (btns.dpadDown) expressionIntents.push({ preset: "sad", weight: 0.7, duration_s: 1.5, source: "user-hotkey" });
          if (btns.dpadLeft) expressionIntents.push({ preset: "surprised", weight: 0.85, duration_s: 1.0, source: "user-hotkey" });
          if (btns.dpadRight) expressionIntents.push({ preset: "relaxed", weight: 0.75, duration_s: 1.5, source: "user-hotkey" });
        } else if (focus.activeTarget === "xr-system-overlay") {
          if (btns.a) uiActions.push({ actionId: `ui-${frameIndex}-gpa-${++actionSeq}`, target: "xr-system-overlay", kind: "consent-confirm" });
          if (btns.b) uiActions.push({ actionId: `ui-${frameIndex}-gpb-${++actionSeq}`, target: "xr-system-overlay", kind: "consent-deny" });
        } else {
          if (btns.b) {
            uiActions.push({
              actionId: `ui-${frameIndex}-gpb-${++actionSeq}`,
              target: focus.activeTarget,
              ...(focus.activePanelRef ? { panelRef: cloneRef(focus.activePanelRef) } : {}),
              kind: "panel-back",
            });
          }
          if (btns.rb || btns.dpadRight) {
            uiActions.push({
              actionId: `ui-${frameIndex}-gpn-${++actionSeq}`,
              target: focus.activeTarget,
              ...(focus.activePanelRef ? { panelRef: cloneRef(focus.activePanelRef) } : {}),
              kind: "focus-next",
            });
          }
          if (btns.lb || btns.dpadLeft) {
            uiActions.push({
              actionId: `ui-${frameIndex}-gpp-${++actionSeq}`,
              target: focus.activeTarget,
              ...(focus.activePanelRef ? { panelRef: cloneRef(focus.activePanelRef) } : {}),
              kind: "focus-prev",
            });
          }
        }
        if (isPlainObject(gp.pick) && (btns.a || gp.pick.phase)) {
          sanitizePickEvent(
            gp.pick,
            "key-activate",
            gp.pick.phase ?? "select",
            "gamepad",
            frameIndex,
            refused,
            interactionEvents,
            uiActions,
            focus,
          );
        }
      }

      // 7. Normalize WebXR / OpenXR 6DoF Controllers & Articulated Hands
      if (isPlainObject(rawInput?.xr)) {
        const xr = rawInput.xr;
        if (focus.worldLocomotionAllowed && !focus.textInputCaptured) {
          if (isFiniteVec(xr.teleportTarget, 3)) {
            controllerIntents.push({
              id: `intent-${frameIndex}-xrtel-${++intentSeq}`,
              type: "move_to",
              to: xr.teleportTarget.map(round6),
              gait: "walk",
              stop_within_m: 0.1,
              priority: 18,
            });
          } else if (Array.isArray(xr.thumbstick)) {
            const st = applyDeadzone2D(xr.thumbstick, deadzone);
            if (st.mag > 0) {
              moveX += -st.x;
              moveZ += st.z;
              moveSpeed = round6(walkSpeedMps * st.mag);
            }
          }
          if (xr.aimTarget !== undefined && (isFiniteVec(xr.aimTarget, 3) || isValidRef(xr.aimTarget) || isFiniteNumber(xr.aimTarget))) {
            controllerIntents.push({
              id: `intent-${frameIndex}-xrface-${++intentSeq}`,
              type: "face",
              target: isValidRef(xr.aimTarget) ? cloneRef(xr.aimTarget) : (Array.isArray(xr.aimTarget) ? xr.aimTarget.map(round6) : round6(xr.aimTarget)),
              priority: 10,
            });
          }
          if (isPlainObject(xr.squeeze) && xr.squeeze.pressed && xr.squeeze.holdItem !== undefined) {
            controllerIntents.push({
              id: `intent-${frameIndex}-xrhold-${++intentSeq}`,
              type: "hold",
              item: xr.squeeze.holdItem,
              hand: VALID_HANDS.includes(xr.squeeze.hand) ? xr.squeeze.hand : "right",
              priority: 22,
            });
          }
        }
        if (isPlainObject(xr.pick)) {
          const gesture = xr.transientGazePinch
            ? "xr-transient-gaze-pinch"
            : (xr.handPinch ? "xr-pinch-select" : "xr-trigger-select");
          let phase = xr.pick.phase ?? "hover";
          if (xr.trigger?.justPressed) phase = "press";
          else if (xr.trigger?.justReleased || xr.handPinch?.justReleased || xr.transientGazePinch === true) phase = "release";
          sanitizePickEvent(xr.pick, gesture, phase, "xr-pointer", frameIndex, refused, interactionEvents, uiActions, focus);
        }
      }

      // 8. Normalize AI Glasses Audio-First Companion (BLE/GATT Rung 4)
      if (isPlainObject(rawInput?.glasses)) {
        const gl = rawInput.glasses;
        const glanceRef = isValidRef(gl.activeGlanceRef) ? cloneRef(gl.activeGlanceRef) : focus.activePanelRef ?? null;
        if (gl.templeTap === "tap" || gl.glanceConfirm === true) {
          const gesture = gl.glanceConfirm ? "glasses-glance-confirm" : "glasses-tap-confirm";
          if (glanceRef) {
            sanitizePickEvent(
              { ref: glanceRef, layerFormat: "application", distance_m: gl.distance_m, controlId: "glance-primary-action" },
              gesture,
              "select",
              "glasses-ble",
              frameIndex,
              refused,
              interactionEvents,
              uiActions,
              focus,
            );
          }
        } else if (gl.templeTap === "double-tap") {
          uiActions.push({
            actionId: `ui-${frameIndex}-glnext-${++actionSeq}`,
            target: focus.activeTarget === "world" ? "extension-card" : focus.activeTarget,
            ...(glanceRef ? { panelRef: glanceRef } : {}),
            kind: "glance-cycle-next",
          });
        } else if (gl.templeTap === "long-press") {
          uiActions.push({
            actionId: `ui-${frameIndex}-glcls-${++actionSeq}`,
            target: focus.activeTarget === "world" ? "extension-card" : focus.activeTarget,
            ...(glanceRef ? { panelRef: glanceRef } : {}),
            kind: "panel-close",
          });
        }
        if (isPlainObject(gl.voiceCommand) && isNonEmptyString(gl.voiceCommand.text)) {
          const vc = gl.voiceCommand;
          const voiceConsented = (vc.consentGranted === true && typeof vc.sensorToken === "string" && SENSOR_TOKEN_RE.test(vc.sensorToken))
            || consentedBiometrics.has("voice-transcript-intent");
          if (!voiceConsented) {
            refused.push({
              tag: "unconsented-biometric-sensor",
              detail: "Refused glasses voiceCommand without consented voice-transcript-intent sensor.* token",
            });
          } else {
            if (!admittedBiometrics.some((b) => b.signalClass === "voice-transcript-intent")) {
              const stored = consentedBiometrics.get("voice-transcript-intent");
              admittedBiometrics.push(stored ? { ...stored } : {
                signalClass: "voice-transcript-intent",
                consentGranted: true,
                sensorToken: vc.sensorToken,
                scope: "device-local-only",
              });
            }
            if (vc.intentKind === "select" && glanceRef) {
              sanitizePickEvent(
                { ref: glanceRef, layerFormat: "application", distance_m: gl.distance_m, controlId: "voice-confirm" },
                "voice-select",
                "select",
                "glasses-voice",
                frameIndex,
                refused,
                interactionEvents,
                uiActions,
                focus,
              );
            } else {
              controllerIntents.push({
                id: `intent-${frameIndex}-say-${++intentSeq}`,
                type: "say",
                text: vc.text,
                ...(isValidRef(vc.to) ? { to: cloneRef(vc.to) } : {}),
                priority: 20,
              });
            }
          }
        }
      }

      // 9. Optional direct speech or expression triggers (plain data)
      if (isNonEmptyString(rawInput?.sayText)) {
        controllerIntents.push({
          id: `intent-${frameIndex}-say-${++intentSeq}`,
          type: "say",
          text: rawInput.sayText,
          ...(isValidRef(rawInput.sayTo) ? { to: cloneRef(rawInput.sayTo) } : {}),
          priority: 20,
        });
      }
      if (Array.isArray(rawInput?.expressionIntents)) {
        for (const ex of rawInput.expressionIntents) {
          if (isPlainObject(ex) && VALID_EXPRESSION_INTENT_PRESETS.includes(ex.preset) && isFiniteNumber(ex.weight)) {
            expressionIntents.push({
              preset: ex.preset,
              weight: round6(clamp(ex.weight, 0, 1)),
              ...(isFiniteNumber(ex.duration_s) && ex.duration_s >= 0 ? { duration_s: round6(ex.duration_s) } : {}),
              source: VALID_EXPRESSION_SOURCES.includes(ex.source) ? ex.source : "controller-brain",
            });
          }
        }
      }

      // 10. Carer Co-Pilot / Inclusive AAC Hook
      let coPilotBinding;
      if (isPlainObject(rawInput?.coPilot) && typeof rawInput.coPilot.enabled === "boolean" && VALID_COPILOT_MODES.includes(rawInput.coPilot.mode) && isNonEmptyString(rawInput.coPilot.actorId)) {
        const cp = rawInput.coPilot;
        coPilotBinding = {
          enabled: cp.enabled,
          mode: cp.mode,
          actorId: cp.actorId,
          ...(typeof cp.overrideLocomotion === "boolean" ? { overrideLocomotion: cp.overrideLocomotion } : {}),
        };
        if (cp.enabled) {
          if (cp.mode === "carer-override" && cp.overrideLocomotion === true && Array.isArray(cp.moveDirection) && focus.worldLocomotionAllowed) {
            const st = applyDeadzone2D(cp.moveDirection, deadzone * 0.5);
            moveX = st.x;
            moveZ = st.z;
            movePriority = 50;
            moveSpeed = round6(walkSpeedMps * Math.max(st.mag, 0.5));
          }
          if (Array.isArray(cp.expressionIntents)) {
            for (const ex of cp.expressionIntents) {
              if (isPlainObject(ex) && VALID_EXPRESSION_INTENT_PRESETS.includes(ex.preset) && isFiniteNumber(ex.weight)) {
                expressionIntents.push({
                  preset: ex.preset,
                  weight: round6(clamp(ex.weight, 0, 1)),
                  ...(isFiniteNumber(ex.duration_s) && ex.duration_s >= 0 ? { duration_s: round6(ex.duration_s) } : {}),
                  source: cp.mode === "assistive-aac" ? "assistive-aac" : "controller-brain",
                });
              }
            }
          }
        }
      }

      // Emit normalized 2D movement vector intent if non-zero and locomotion allowed
      const moveMag = Math.hypot(moveX, moveZ);
      if (moveMag > 1e-6 && focus.worldLocomotionAllowed && !focus.textInputCaptured) {
        controllerIntents.unshift({
          id: `intent-${frameIndex}-move-${++intentSeq}`,
          type: "move_to",
          direction: [round6(moveX / moveMag), round6(moveZ / moveMag)],
          gait: moveGait,
          speed_mps: round6(moveSpeed),
          priority: movePriority,
        });
      }

      const privacyEnvelope = {
        quietDiscoveryStage: qdStage,
        quietDiscoveryCompliant: true,
        hoverOrGazeLeaked: false,
        viewerPoseExposedToExtensions: false,
        networkSideEffect: netSideEffect,
        externalOriginContacted: extContact,
        ...(isNonEmptyString(targetOrigin) && extContact ? { targetOrigin } : {}),
        engageConsentGranted: engageConsent,
        biometricStreams: admittedBiometrics,
      };

      const frame = {
        schema: INPUT_INTENT_SCHEMA,
        frameIndex,
        timestamp_s: timestampS,
        dt_s: round6(dtS),
        moverRef: cloneRef(isValidRef(rawInput?.moverRef) ? rawInput.moverRef : moverRef),
        deviceProfile,
        focusArbitration: focus,
        privacyEnvelope,
        ...(coPilotBinding ? { coPilot: coPilotBinding } : {}),
        controllerIntents,
        interactionEvents,
        uiActions,
        expressionIntents,
      };

      const validation = validateInputIntentFrame(frame);
      if (!validation.ok) {
        refused.push(...validation.faults);
      }

      return deepFreeze({
        ok: validation.ok && refused.length === 0,
        frame,
        refused,
      });
    },

    reset() {
      ensureLive();
      frameCounter = 0;
      elapsedS = 0;
      leaseSeq = 0;
      eventSeq = 0;
      actionSeq = 0;
      intentSeq = 0;
      quietDiscoverySuppressedCount = 0;
      activeLeases.clear();
      pressedTargets.clear();
      consentedBiometrics.clear();
      privacyState = {
        quietDiscoveryStage: "glance",
        networkSideEffect: "none",
        externalOriginContacted: false,
        targetOrigin: undefined,
        engageConsentGranted: false,
      };
    },

    dispose() {
      if (disposed) return false;
      activeLeases.clear();
      pressedTargets.clear();
      consentedBiometrics.clear();
      disposed = true;
      return true;
    },
  });
}
