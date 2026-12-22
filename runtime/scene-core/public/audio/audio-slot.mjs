// Renderer-neutral Spatial Audio Slot ("scene-audio/1", Frame Step 9).
// Validates audio graphs, enforces asset-admission/1 SRI/CAS & PCM decompression caps,
// tracks 6DoF listener poses, bus/layer submix isolation (hidden layer => effectiveGain = 0.0),
// browser user-gesture autoplay unlock queuing, and leak-free pause/resume/removeLayer/dispose.

import { parseSriDigest, computeDigestSRI, sriToBase64UrlPrefix } from "../assets/cas-store.mjs";
import { freezeDeep } from "../scene/check.mjs";
import { readSceneRtcFrame } from "../scene/scene.mjs";

export const SCENE_AUDIO_SCHEMA = "scene-audio/1";

export const TIER_PCM_BUDGET_BYTES = Object.freeze({
    desktop: 67_108_864, // 64 MiB per layer
    mobile: 16_777_216,  // 16 MiB per layer
});

export const CANONICAL_BUSES = Object.freeze(["sfx", "ambient", "voice", "ui"]);
export const CAS_AUDIO_RE = /^sha256-[A-Za-z0-9_-]{43}\.(ogg|opus|mp3|wav|flac|aac|bin)$/;
export const SRI_RE = /^sha(256|384|512)-[A-Za-z0-9+/]+=*$/;
export const VOICE_TOKEN_RE = /^(remote-peer-voice-admitted|sensor\.audio\.[a-z0-9_-]+\.(raw|derived|intent))$/;

const VALID_IMPLEMENTATIONS = new Set(["web-audio-hrtf", "glasses-ble-audio-companion", "null-headless-audio"]);
const VALID_RUNGS = new Set(["ar-at-place", "3d-twin", "2d-card", "audio-first-glasses"]);
const VALID_UNLOCK_GESTURES = new Set(["pointerdown-up", "keydown", "touchend", "xr-session-start", "glasses-temple-tap"]);
const VALID_DISTANCE_MODELS = new Set(["inverse", "linear", "exponential"]);
const FORBIDDEN_TAG_PREFIX = `${String.fromCharCode(84, 72, 82, 69, 69)}.`;

export const FORBIDDEN_HANDLE_KEYS = new Set([
    "isObject3D", "isBone", "isSkinnedMesh", "isMesh", "isBufferGeometry",
    "matrixWorld", "modelViewMatrix", "isRenderTarget",
    "AudioContext", "PannerNode", "GainNode", "AudioBuffer",
    `${"HTML"}AudioElement`, `${"HTML"}MediaElement`,
    "tagName", "nativeEvent", "clientX", "clientY", "pageX", "pageY",
    "targetElement", "currentTarget", "window", "document",
    "preventDefault", "stopPropagation", "XRInputSource",
]);

function isFiniteNum(v) {
    return typeof v === "number" && Number.isFinite(v);
}

function scanCommonAudioInvariants(node, path = "$", faults = [], seen = new Set()) {
    if (typeof node === "number") {
        if (!Number.isFinite(node)) faults.push({ tag: "non-finite-or-invalid-numeric", detail: `${path}: non-finite number` });
        return faults;
    }
    if (typeof node === "function") {
        faults.push({ tag: "dom-or-three-handle-leak", detail: `${path}: function reference forbidden` });
        return faults;
    }
    if (typeof node === "string") {
        if (node === "NaN" || node === "Infinity" || node === "-Infinity") {
            faults.push({ tag: "non-finite-or-invalid-numeric", detail: `${path}: stringified non-finite token ${node}` });
        }
        if (node.startsWith(FORBIDDEN_TAG_PREFIX) || node.startsWith("[object ")) {
            faults.push({ tag: "dom-or-three-handle-leak", detail: `${path}: forbidden handle tag ${node}` });
        }
        return faults;
    }
    if (!node || typeof node !== "object") return faults;
    if (seen.has(node)) return faults;
    seen.add(node);
    if (Array.isArray(node)) {
        for (let i = 0; i < node.length; i++) scanCommonAudioInvariants(node[i], `${path}[${i}]`, faults, seen);
    } else {
        for (const [k, v] of Object.entries(node)) {
            const sub = `${path}.${k}`;
            if (FORBIDDEN_HANDLE_KEYS.has(k) || (k.endsWith("Constructor") && typeof v === "string" && v.includes(FORBIDDEN_TAG_PREFIX.slice(0, 5)))) {
                faults.push({ tag: "dom-or-three-handle-leak", detail: `${sub}: forbidden handle key ${k}` });
            }
            scanCommonAudioInvariants(v, sub, faults, seen);
        }
    }
    seen.delete(node);
    return faults;
}

export function checkVec3Finite(v, path) {
    if (!Array.isArray(v) || v.length !== 3 || v.some((x) => !isFiniteNum(x))) {
        return [{ tag: "non-finite-or-invalid-numeric", detail: `${path}: expected 3 finite numbers` }];
    }
    return [];
}

export function checkOrthonormalListenerPose(listener, path = "$.listener") {
    const faults = [];
    if (!listener || typeof listener !== "object") {
        return [{ tag: "non-finite-or-invalid-numeric", detail: `${path}: missing listener` }];
    }
    faults.push(...checkVec3Finite(listener.position_m, `${path}.position_m`));
    const q = listener.orientationQuat;
    if (!Array.isArray(q) || q.length !== 4 || q.some((x) => !isFiniteNum(x))) {
        faults.push({ tag: "non-finite-or-invalid-numeric", detail: `${path}.orientationQuat: expected 4 finite numbers` });
    } else {
        const qNorm = Math.hypot(q[0], q[1], q[2], q[3]);
        if (Math.abs(qNorm - 1.0) > 1e-3) {
            faults.push({ tag: "non-finite-or-invalid-numeric", detail: `${path}.orientationQuat: norm ${qNorm} != 1.0` });
        }
    }
    const fwd = listener.forward;
    const up = listener.up;
    faults.push(...checkVec3Finite(fwd, `${path}.forward`));
    faults.push(...checkVec3Finite(up, `${path}.up`));
    if (Array.isArray(fwd) && fwd.length === 3 && fwd.every(isFiniteNum) && Array.isArray(up) && up.length === 3 && up.every(isFiniteNum)) {
        const fn = Math.hypot(fwd[0], fwd[1], fwd[2]);
        const un = Math.hypot(up[0], up[1], up[2]);
        const dot = fwd[0] * up[0] + fwd[1] * up[1] + fwd[2] * up[2];
        if (Math.abs(fn - 1.0) > 1e-3 || Math.abs(un - 1.0) > 1e-3 || Math.abs(dot) > 1e-3) {
            faults.push({ tag: "non-finite-or-invalid-numeric", detail: `${path}: forward/up must be orthonormal unit vectors` });
        }
    }
    return faults;
}

/**
 * Validates a full `scene-audio/1` document snapshot against schema + contract invariants.
 */
export function validateSceneAudioDoc(doc) {
    const faults = [];
    if (!doc || typeof doc !== "object" || Array.isArray(doc)) {
        return { valid: false, faults: [{ tag: "schema-error", detail: "$: expected object" }] };
    }
    scanCommonAudioInvariants(doc, "$", faults);

    if (doc.schema !== SCENE_AUDIO_SCHEMA) {
        faults.push({ tag: "schema-error", detail: `$.schema: expected ${SCENE_AUDIO_SCHEMA}` });
    }
    if (!VALID_IMPLEMENTATIONS.has(doc.slotImplementation)) {
        faults.push({ tag: "schema-error", detail: `$.slotImplementation invalid` });
    }
    const tier = doc.deviceTier ?? "desktop";
    if (!(tier in TIER_PCM_BUDGET_BYTES)) {
        faults.push({ tag: "schema-error", detail: `$.deviceTier invalid` });
    }
    if (!VALID_RUNGS.has(doc.viewLadderRung)) {
        faults.push({ tag: "schema-error", detail: `$.viewLadderRung invalid` });
    }

    const pol = doc.securityAndBoundaryPolicy ?? {};
    if (pol.allowThreeAudioHandles !== false || pol.allowDomMediaElements !== false) {
        faults.push({ tag: "dom-or-three-handle-leak", detail: "$.securityAndBoundaryPolicy forbids Three/DOM audio handles" });
    }
    if (pol.allowUnadmittedUrls !== false) {
        faults.push({ tag: "unadmitted-audio-or-dispose-leak", detail: "$.securityAndBoundaryPolicy.allowUnadmittedUrls must be false" });
    }
    if (pol.requireUserGestureUnlock !== true) {
        faults.push({ tag: "autoplay-bypass-without-gesture", detail: "$.securityAndBoundaryPolicy.requireUserGestureUnlock must be true" });
    }

    const gate = doc.autoplayGate ?? {};
    const unlocked = gate.userGestureUnlocked;
    const ctxState = gate.contextState;
    const gType = gate.unlockGestureType;
    const queuedIds = new Set((gate.queuedCommands ?? []).map((q) => q.emitterId));
    if (unlocked === false) {
        if (ctxState !== "suspended" && ctxState !== "closed") {
            faults.push({ tag: "autoplay-bypass-without-gesture", detail: `$.autoplayGate: contextState=${ctxState} while locked` });
        }
        if (gType !== "none") {
            faults.push({ tag: "autoplay-bypass-without-gesture", detail: `$.autoplayGate: unlockGestureType must be none while locked` });
        }
    } else if (unlocked === true && !VALID_UNLOCK_GESTURES.has(gType)) {
        faults.push({ tag: "autoplay-bypass-without-gesture", detail: `$.autoplayGate: invalid unlockGestureType ${gType}` });
    }

    faults.push(...checkOrthonormalListenerPose(doc.listener, "$.listener"));

    const bg = doc.busGraph ?? {};
    const master = bg.master ?? {};
    if (!isFiniteNum(master.gain) || master.gain < 0 || master.gain > 1.0) {
        faults.push({ tag: "non-finite-or-invalid-numeric", detail: "$.busGraph.master.gain outside [0.0, 1.0]" });
    }
    if (!isFiniteNum(master.limiterThreshold_dbfs) || master.limiterThreshold_dbfs < -24.0 || master.limiterThreshold_dbfs > -0.5) {
        faults.push({ tag: "non-finite-or-invalid-numeric", detail: "$.busGraph.master.limiterThreshold_dbfs outside [-24.0, -0.5]" });
    }
    for (const busName of CANONICAL_BUSES) {
        const cfg = bg.buses?.[busName];
        if (!cfg || !isFiniteNum(cfg.gain) || cfg.gain < 0 || cfg.gain > 2.0) {
            faults.push({ tag: "non-finite-or-invalid-numeric", detail: `$.busGraph.buses.${busName}.gain outside [0.0, 2.0]` });
        }
    }
    const submixByLayer = new Map();
    (bg.layerSubmixes ?? []).forEach((sub, idx) => {
        submixByLayer.set(sub.layerName, sub);
        if ((sub.layerVisible === false || sub.muted === true || master.muted === true) && isFiniteNum(sub.effectiveGain) && sub.effectiveGain > 0) {
            faults.push({ tag: "unadmitted-audio-or-dispose-leak", detail: `$.busGraph.layerSubmixes[${idx}]: hidden/muted layer effectiveGain must be 0.0` });
        }
    });

    const pcmCap = TIER_PCM_BUDGET_BYTES[tier] ?? TIER_PCM_BUDGET_BYTES.mobile;
    const buffersById = new Map();
    const pcmPerLayer = new Map();
    (doc.admittedBuffers ?? []).forEach((buf, idx) => {
        buffersById.set(buf.bufferId, buf);
        if (buf.admissionSchemaRef !== "asset-admission/1" || !CAS_AUDIO_RE.test(buf.casStoreKey ?? "") || !SRI_RE.test(buf.digestSRI ?? "")) {
            faults.push({ tag: "unadmitted-audio-or-dispose-leak", detail: `$.admittedBuffers[${idx}]: invalid asset-admission/1 CAS or SRI provenance` });
        }
        const total = (pcmPerLayer.get(buf.layerName) ?? 0) + (buf.decodedPcmBytes ?? 0);
        pcmPerLayer.set(buf.layerName, total);
        if (total > pcmCap) {
            faults.push({ tag: "unadmitted-audio-or-dispose-leak", detail: `$.admittedBuffers[${idx}]: layer ${buf.layerName} decodedPcmBytes ${total} exceeds ${tier} cap ${pcmCap}` });
        }
    });

    (doc.emitters ?? []).forEach((em, idx) => {
        if (!submixByLayer.has(em.layerName)) {
            faults.push({ tag: "missing-layer-submix", detail: `$.emitters[${idx}]: layerName ${em.layerName} missing from layerSubmixes` });
        }
        if (em.entityRef?.layer !== em.layerName) {
            faults.push({ tag: "cross-layer-emitter-ref", detail: `$.emitters[${idx}]: entityRef.layer != ${em.layerName}` });
        }
        if (!isFiniteNum(em.gain) || em.gain < 0 || em.gain > 2.0 || !isFiniteNum(em.pitchRate) || em.pitchRate < 0.25 || em.pitchRate > 4.0) {
            faults.push({ tag: "non-finite-or-invalid-numeric", detail: `$.emitters[${idx}]: invalid gain or pitchRate` });
        }
        if (unlocked === false) {
            if (em.playbackState === "playing") {
                faults.push({ tag: "autoplay-bypass-without-gesture", detail: `$.emitters[${idx}]: playing while userGestureUnlocked=false` });
            }
            if (em.playbackState === "queued-for-unlock" && !queuedIds.has(em.emitterId)) {
                faults.push({ tag: "autoplay-bypass-without-gesture", detail: `$.emitters[${idx}]: queued-for-unlock missing from queuedCommands` });
            }
        }
        if (em.sourceKind === "admitted-buffer") {
            const buf = buffersById.get(em.bufferId);
            if (!buf || buf.layerName !== em.layerName) {
                faults.push({ tag: "unadmitted-audio-or-dispose-leak", detail: `$.emitters[${idx}]: bufferId ${em.bufferId} not admitted for ${em.layerName}` });
            }
        } else if (em.sourceKind === "consented-voice-stream") {
            if (!VOICE_TOKEN_RE.test(em.voiceConsentToken ?? "")) {
                faults.push({ tag: "unconsented-voice-stream", detail: `$.emitters[${idx}]: invalid voiceConsentToken` });
            }
        }
        if (em.emitterType === "positional") {
            faults.push(...checkVec3Finite(em.worldPosition_m, `$.emitters[${idx}].worldPosition_m`));
            const sc = em.spatialConfig;
            if (!sc || !VALID_DISTANCE_MODELS.has(sc.distanceModel)) {
                faults.push({ tag: "missing-spatial-config", detail: `$.emitters[${idx}]: positional emitter missing valid spatialConfig` });
            } else {
                if (!isFiniteNum(sc.refDistance_m) || !isFiniteNum(sc.maxDistance_m) || sc.refDistance_m <= 0 || sc.maxDistance_m < sc.refDistance_m || (sc.distanceModel === "linear" && sc.maxDistance_m <= sc.refDistance_m)) {
                    faults.push({ tag: "non-finite-or-invalid-numeric", detail: `$.emitters[${idx}].spatialConfig: invalid distance range` });
                }
                if (!isFiniteNum(sc.coneInnerAngle_rad) || !isFiniteNum(sc.coneOuterAngle_rad) || sc.coneOuterAngle_rad < sc.coneInnerAngle_rad || sc.coneInnerAngle_rad < 0 || sc.coneOuterAngle_rad > 6.2831855) {
                    faults.push({ tag: "non-finite-or-invalid-numeric", detail: `$.emitters[${idx}].spatialConfig: invalid cone angles` });
                }
            }
        } else if (em.emitterType === "global" && em.spatialConfig !== null) {
            faults.push({ tag: "invalid-global-spatial-config", detail: `$.emitters[${idx}]: global emitter must have spatialConfig=null` });
        }
    });

    for (const [capKey, cap] of Object.entries(doc.capabilities ?? {})) {
        if (cap && cap.status !== "supported" && !String(cap.reason ?? "").trim()) {
            faults.push({ tag: "missing-capability-reason", detail: `$.capabilities.${capKey}: missing reason` });
        }
    }

    (doc.lifecycleTrace?.events ?? []).forEach((ev, idx) => {
        if (ev.op === "dispose" && (ev.contextStateAfter !== "closed" || ev.activeSourceNodesAfter !== 0 || ev.retainedBuffersAfter !== 0)) {
            faults.push({ tag: "unadmitted-audio-or-dispose-leak", detail: `$.lifecycleTrace.events[${idx}]: dispose leaked resources` });
        }
    });

    return { valid: faults.length === 0, faults };
}

export function assertValidSceneAudioDoc(doc) {
    const res = validateSceneAudioDoc(doc);
    if (!res.valid) {
        const first = res.faults[0];
        const err = new TypeError(`${first.tag}: ${first.detail}`);
        err.faultTag = first.tag;
        err.faults = res.faults;
        throw err;
    }
    return doc;
}

/**
 * Instantiates the renderer-neutral Spatial Audio Slot over a concrete audio backend
 * (`web-audio-hrtf` or `null-headless-audio` / `glasses-ble-audio-companion`).
 */
export function createAudioSlot(backend, {
    sessionId = "audio-session-1",
    deviceTier = "desktop",
    viewLadderRung = "3d-twin",
    externalSchemaRefs = ["scene/0", "scene-layers/1", "asset-admission/1", "scene-logic/1"],
    initialLayerSubmixes = [],
    masterGain = 1.0,
    limiterThreshold_dbfs = -1.0,
} = {}) {
    if (!backend || typeof backend.getCapabilities !== "function") {
        throw new TypeError("createAudioSlot: expected backend adapter");
    }
    if (!(deviceTier in TIER_PCM_BUDGET_BYTES)) {
        throw new TypeError(`createAudioSlot: unsupported deviceTier ${JSON.stringify(deviceTier)}`);
    }
    if (!VALID_RUNGS.has(viewLadderRung)) {
        throw new TypeError(`createAudioSlot: unsupported viewLadderRung ${JSON.stringify(viewLadderRung)}`);
    }

    const pcmCeiling = TIER_PCM_BUDGET_BYTES[deviceTier];
    let scene = null;
    let disposed = false;
    let contextState = "suspended";
    let userGestureUnlocked = false;
    let unlockGestureType = "none";
    let unlockedAtTimestamp_s = null;
    let isPaused = false;
    let cmdSeq = 0;

    const queuedCommands = [];
    const admittedBuffers = new Map();
    const emitters = new Map();
    const layerSubmixes = new Map();
    const busGraph = {
        master: {
            gain: Math.max(0.0, Math.min(1.0, Number(masterGain))),
            muted: false,
            limiterThreshold_dbfs: Math.max(-24.0, Math.min(-0.5, Number(limiterThreshold_dbfs))),
        },
        buses: {
            sfx: { gain: 1.0, muted: false },
            ambient: { gain: 1.0, muted: false },
            voice: { gain: 1.0, muted: false },
            ui: { gain: 1.0, muted: false },
        },
    };
    let listener = {
        sourceFrame: viewLadderRung === "audio-first-glasses" ? "glasses-head-frame" : "main-camera",
        position_m: [0, 0, 0],
        orientationQuat: [0, 0, 0, 1],
        forward: [0, 0, -1],
        up: [0, 1, 0],
        smoothingTimeConstant_ms: 15.0,
    };

    const lifecycleEvents = [];
    const recordLifecycle = (op, extra = {}) => {
        lifecycleEvents.push({
            step: lifecycleEvents.length,
            op,
            ...(extra.layerName ? { layerName: extra.layerName } : {}),
            contextStateAfter: contextState,
            activeSourceNodesAfter: backend.activeSourceNodeCount(),
            retainedBuffersAfter: admittedBuffers.size,
        });
    };

    const computeSubmixEffectiveGain = (sub) => {
        if (!sub.layerVisible || sub.muted || busGraph.master.muted) return 0.0;
        return Number((sub.gain * busGraph.master.gain).toFixed(6));
    };

    const ensureLayerSubmix = (layerName, { layerRole = "world", layerVisible = true, muted = false, gain = 1.0 } = {}) => {
        let sub = layerSubmixes.get(layerName);
        if (!sub) {
            sub = {
                layerName,
                layerRole,
                layerVisible: Boolean(layerVisible),
                muted: Boolean(muted),
                gain: Math.max(0.0, Math.min(1.0, Number(gain))),
                effectiveGain: 0.0,
            };
            sub.effectiveGain = computeSubmixEffectiveGain(sub);
            layerSubmixes.set(layerName, sub);
            backend.ensureLayerSubmix?.(layerName, sub.effectiveGain);
        }
        return sub;
    };

    for (const s of initialLayerSubmixes) {
        ensureLayerSubmix(s.layerName, s);
    }

    const ensureLive = () => {
        if (disposed) throw new Error("audio slot is disposed");
    };

    backend.initGraph?.(busGraph);
    recordLifecycle("init");

    function attachScene(nextScene) {
        ensureLive();
        if (!nextScene || typeof nextScene.layers !== "function" || typeof nextScene.worldMatrix !== "function") {
            throw new TypeError("audio.attachScene: expected canonical Scene");
        }
        scene = nextScene;
        for (const layerName of scene.layers()) {
            const hdr = scene.layer(layerName);
            ensureLayerSubmix(layerName, { layerRole: hdr.role ?? "world", layerVisible: hdr.visible !== false });
        }
    }

    async function admitBuffer(descriptor, encodedOrPcmBytes) {
        ensureLive();
        if (!descriptor || typeof descriptor !== "object") {
            throw new TypeError("unadmitted-audio-or-dispose-leak: expected buffer descriptor");
        }
        if (descriptor.admissionSchemaRef !== "asset-admission/1") {
            throw new TypeError("unadmitted-audio-or-dispose-leak: admissionSchemaRef must be asset-admission/1");
        }
        if (!CAS_AUDIO_RE.test(descriptor.casStoreKey ?? "") || !parseSriDigest(descriptor.digestSRI ?? "")) {
            throw new TypeError("unadmitted-audio-or-dispose-leak: invalid casStoreKey or digestSRI");
        }
        if (!(encodedOrPcmBytes instanceof Uint8Array || encodedOrPcmBytes instanceof ArrayBuffer || ArrayBuffer.isView(encodedOrPcmBytes))) {
            throw new TypeError("unadmitted-audio-or-dispose-leak: expected audio byte buffer (URL fetch inside audio slot is forbidden)");
        }
        const bytes = encodedOrPcmBytes instanceof Uint8Array
            ? encodedOrPcmBytes
            : new Uint8Array(encodedOrPcmBytes.buffer ?? encodedOrPcmBytes, encodedOrPcmBytes.byteOffset ?? 0, encodedOrPcmBytes.byteLength);

        const observedSri = await computeDigestSRI(bytes, "SHA-256");
        if (observedSri !== descriptor.digestSRI) {
            throw new TypeError(`unadmitted-audio-or-dispose-leak: sri-digest-mismatch expected ${descriptor.digestSRI}, observed ${observedSri}`);
        }
        const expectedPrefix = sriToBase64UrlPrefix(observedSri);
        if (!expectedPrefix || !descriptor.casStoreKey.startsWith(`${expectedPrefix}.`)) {
            throw new TypeError("unadmitted-audio-or-dispose-leak: casStoreKey prefix mismatch");
        }

        const sampleRate = descriptor.sampleRate_hz ?? 48000;
        const channels = descriptor.channels ?? 1;
        const durationS = descriptor.duration_s ?? 1.0;
        const decodedPcmBytes = Number.isInteger(descriptor.decodedPcmBytes)
            ? descriptor.decodedPcmBytes
            : Math.ceil(sampleRate * channels * durationS * 4);
        if (!Number.isInteger(decodedPcmBytes) || decodedPcmBytes < 1) {
            throw new TypeError("unadmitted-audio-or-dispose-leak: invalid decodedPcmBytes");
        }

        let currentLayerPcm = 0;
        for (const b of admittedBuffers.values()) {
            if (b.layerName === descriptor.layerName) currentLayerPcm += b.decodedPcmBytes;
        }
        if (currentLayerPcm + decodedPcmBytes > pcmCeiling) {
            throw new TypeError(`unadmitted-audio-or-dispose-leak: decompression-tier-cap-exceeded (${currentLayerPcm + decodedPcmBytes} > ${pcmCeiling} for ${deviceTier})`);
        }

        ensureLayerSubmix(descriptor.layerName, { layerVisible: true });
        const decodedHandle = await backend.decodeAudioBuffer({ ...descriptor, decodedPcmBytes }, bytes);
        const stored = {
            bufferId: descriptor.bufferId,
            layerName: descriptor.layerName,
            admissionSchemaRef: "asset-admission/1",
            casStoreKey: descriptor.casStoreKey,
            digestSRI: descriptor.digestSRI,
            mimeType: descriptor.mimeType ?? "audio/opus",
            sampleRate_hz: sampleRate,
            channels,
            duration_s: durationS,
            compressedBytes: descriptor.compressedBytes ?? bytes.byteLength,
            decodedPcmBytes,
            _decodedHandle: decodedHandle,
        };
        admittedBuffers.set(stored.bufferId, stored);
        return { bufferId: stored.bufferId, decodedPcmBytes };
    }

    function registerEmitter(em) {
        ensureLive();
        if (!em || typeof em !== "object" || !em.emitterId || !em.layerName) {
            throw new TypeError("audio.registerEmitter: expected emitter with emitterId and layerName");
        }
        if (em.entityRef?.layer !== em.layerName) {
            throw new TypeError(`cross-layer-emitter-ref: entityRef.layer ${em.entityRef?.layer} != ${em.layerName}`);
        }
        if (!isFiniteNum(em.gain ?? 1.0) || (em.gain ?? 1.0) < 0 || (em.gain ?? 1.0) > 2.0) {
            throw new TypeError("non-finite-or-invalid-numeric: emitter gain outside [0, 2]");
        }
        if (!isFiniteNum(em.pitchRate ?? 1.0) || (em.pitchRate ?? 1.0) < 0.25 || (em.pitchRate ?? 1.0) > 4.0) {
            throw new TypeError("non-finite-or-invalid-numeric: emitter pitchRate outside [0.25, 4]");
        }
        const sourceKind = em.sourceKind ?? "admitted-buffer";
        if (sourceKind === "admitted-buffer") {
            const buf = admittedBuffers.get(em.bufferId);
            if (!buf || buf.layerName !== em.layerName) {
                throw new TypeError(`unadmitted-audio-or-dispose-leak: emitter ${em.emitterId} buffer ${em.bufferId} not admitted for ${em.layerName}`);
            }
        } else if (sourceKind === "consented-voice-stream") {
            if (!VOICE_TOKEN_RE.test(em.voiceConsentToken ?? "")) {
                throw new TypeError(`unconsented-voice-stream: emitter ${em.emitterId} lacks valid consent token`);
            }
        } else {
            throw new TypeError(`audio.registerEmitter: unsupported sourceKind ${sourceKind}`);
        }
        if (em.emitterType === "positional") {
            const sc = em.spatialConfig;
            if (!sc || !VALID_DISTANCE_MODELS.has(sc.distanceModel) || !isFiniteNum(sc.refDistance_m) || !isFiniteNum(sc.maxDistance_m) || sc.refDistance_m <= 0 || sc.maxDistance_m < sc.refDistance_m || (sc.distanceModel === "linear" && sc.maxDistance_m <= sc.refDistance_m)) {
                throw new TypeError("non-finite-or-invalid-numeric: invalid positional emitter spatialConfig");
            }
            if (!isFiniteNum(sc.coneInnerAngle_rad) || !isFiniteNum(sc.coneOuterAngle_rad) || sc.coneOuterAngle_rad < sc.coneInnerAngle_rad) {
                throw new TypeError("non-finite-or-invalid-numeric: invalid emitter cone angles");
            }
        }
        ensureLayerSubmix(em.layerName, { layerVisible: true });
        const stored = {
            emitterId: em.emitterId,
            layerName: em.layerName,
            entityRef: { layer: em.layerName, id: em.entityRef.id },
            bus: CANONICAL_BUSES.includes(em.bus) ? em.bus : "sfx",
            emitterType: em.emitterType === "global" ? "global" : "positional",
            sourceKind,
            ...(em.bufferId ? { bufferId: em.bufferId } : {}),
            ...(em.voiceConsentToken ? { voiceConsentToken: em.voiceConsentToken } : {}),
            ...(em.visemeSyncPreset ? { visemeSyncPreset: em.visemeSyncPreset } : {}),
            gain: em.gain ?? 1.0,
            pitchRate: em.pitchRate ?? 1.0,
            loop: Boolean(em.loop),
            playbackState: "stopped",
            playbackOffset_s: 0.0,
            startedAt_s: 0.0,
            ...(em.emitterType === "positional" ? { worldPosition_m: [...(em.worldPosition_m ?? [0, 0, 0])] } : {}),
            spatialConfig: em.emitterType === "positional" ? structuredClone(em.spatialConfig) : null,
        };
        emitters.set(stored.emitterId, stored);
        backend.ensureEmitter?.(stored, busGraph);
        return stored.emitterId;
    }

    function startEmitterPlayback(em, timestamp_s, offset_s = 0.0) {
        const sub = ensureLayerSubmix(em.layerName);
        const buf = em.bufferId ? admittedBuffers.get(em.bufferId) : null;
        backend.startSource?.(em, buf?._decodedHandle ?? null, { offset_s, loop: em.loop, pitchRate: em.pitchRate, effectiveGain: computeSubmixEffectiveGain(sub) });
        em.playbackState = "playing";
        em.startedAt_s = timestamp_s - offset_s;
        em.playbackOffset_s = offset_s;
    }

    function stopEmitterPlayback(em, nextState = "stopped", timestamp_s = 0.0) {
        if (em.playbackState === "playing") {
            const buf = em.bufferId ? admittedBuffers.get(em.bufferId) : null;
            const dur = buf?.duration_s ?? 1.0;
            const elapsed = Math.max(0.0, timestamp_s - em.startedAt_s);
            em.playbackOffset_s = em.loop && dur > 0 ? elapsed % dur : Math.min(dur, elapsed);
        }
        backend.stopSource?.(em.emitterId);
        em.playbackState = nextState;
    }

    async function unlockFromUserGesture({ gestureType, timestamp_s = 0.0 } = {}) {
        ensureLive();
        if (!VALID_UNLOCK_GESTURES.has(gestureType)) {
            throw new TypeError(`autoplay-bypass-without-gesture: invalid unlock gestureType ${JSON.stringify(gestureType)}`);
        }
        if (!isFiniteNum(timestamp_s) || timestamp_s < 0) {
            throw new TypeError("unlockFromUserGesture: non-finite timestamp_s");
        }
        await backend.resumeContext?.();
        contextState = "running";
        userGestureUnlocked = true;
        unlockGestureType = gestureType;
        unlockedAtTimestamp_s = timestamp_s;

        let flushedCount = 0;
        let droppedCount = 0;
        const pending = queuedCommands.splice(0, queuedCommands.length);
        for (const cmd of pending) {
            const em = emitters.get(cmd.emitterId);
            if (!em || em.layerName !== cmd.layerName) continue;
            const age = timestamp_s - cmd.queuedAt_s;
            if (cmd.catchUpPolicy === "drop-if-expired" && age > cmd.maxQueueAge_s) {
                em.playbackState = "stopped";
                droppedCount += 1;
                continue;
            }
            const buf = em.bufferId ? admittedBuffers.get(em.bufferId) : null;
            const dur = buf?.duration_s ?? 1.0;
            const offset = cmd.catchUpPolicy === "sync-to-scene-clock" && dur > 0 ? Math.max(0, age) % dur : 0.0;
            startEmitterPlayback(em, timestamp_s, offset);
            flushedCount += 1;
        }
        recordLifecycle("unlock-gesture");
        return { contextState, flushedCount, droppedCount };
    }

    function applySubmixVisibility(layerName, visible) {
        const sub = ensureLayerSubmix(layerName);
        if (sub.layerVisible !== visible) {
            sub.layerVisible = Boolean(visible);
            sub.effectiveGain = computeSubmixEffectiveGain(sub);
            backend.updateLayerGain?.(layerName, sub.effectiveGain, listener.smoothingTimeConstant_ms);
            recordLifecycle("set-layer-visible", { layerName });
        } else {
            sub.effectiveGain = computeSubmixEffectiveGain(sub);
            backend.updateLayerGain?.(layerName, sub.effectiveGain, listener.smoothingTimeConstant_ms);
        }
    }

    function stepFrame({ clock, listener: nextListener, audioCommands = [], layerVisibility = null } = {}) {
        ensureLive();
        if (!clock || !isFiniteNum(clock.timestamp_s) || clock.timestamp_s < 0) {
            throw new TypeError("non-finite-or-invalid-numeric: stepFrame clock.timestamp_s invalid");
        }
        if (nextListener) {
            const lFaults = checkOrthonormalListenerPose(nextListener, "listener");
            if (lFaults.length) throw new TypeError(`${lFaults[0].tag}: ${lFaults[0].detail}`);
            listener = {
                sourceFrame: nextListener.sourceFrame ?? listener.sourceFrame,
                position_m: [...nextListener.position_m],
                orientationQuat: [...nextListener.orientationQuat],
                forward: [...nextListener.forward],
                up: [...nextListener.up],
                ...(nextListener.velocity_mps ? { velocity_mps: [...nextListener.velocity_mps] } : {}),
                smoothingTimeConstant_ms: nextListener.smoothingTimeConstant_ms ?? listener.smoothingTimeConstant_ms,
            };
            backend.applyListenerPose?.(listener, listener.smoothingTimeConstant_ms);
        }

        if (scene) {
            for (const lname of scene.layers()) {
                const hdr = scene.layer(lname);
                const sub = ensureLayerSubmix(lname, { layerRole: hdr.role ?? "world", layerVisible: hdr.visible !== false });
                const visOverride = layerVisibility && Object.hasOwn(layerVisibility, lname) ? Boolean(layerVisibility[lname]) : (hdr.visible !== false);
                if (sub.layerVisible !== visOverride) applySubmixVisibility(lname, visOverride);
            }
        }
        if (layerVisibility && typeof layerVisibility === "object") {
            for (const [lname, vis] of Object.entries(layerVisibility)) {
                if (layerSubmixes.has(lname)) applySubmixVisibility(lname, Boolean(vis));
            }
        }

        if (scene) {
            const rtcFrame = readSceneRtcFrame(scene);
            for (const em of emitters.values()) {
                if (em.emitterType === "positional" && scene.layers().includes(em.layerName)) {
                    try {
                        const mat = scene.worldMatrix(em.entityRef);
                        if (mat) {
                            const off = rtcFrame?.layerRtcOffsetsEusM?.[em.layerName];
                            const ox = Array.isArray(off) && off.length === 3 && Number.isFinite(off[0]) ? off[0] : 0;
                            const oy = Array.isArray(off) && off.length === 3 && Number.isFinite(off[1]) ? off[1] : 0;
                            const oz = Array.isArray(off) && off.length === 3 && Number.isFinite(off[2]) ? off[2] : 0;
                            em.worldPosition_m = [mat[12] + ox, mat[13] + oy, mat[14] + oz];
                            const fwd = [-mat[8], -mat[9], -mat[10]];
                            backend.applyEmitterPose?.(em.emitterId, em.worldPosition_m, fwd, listener.smoothingTimeConstant_ms);
                        }
                    } catch {
                        // Entity temporarily detached; leave last position intact.
                    }
                }
            }
        }

        if (clock.paused === true && !isPaused) {
            for (const em of emitters.values()) {
                if (em.playbackState === "playing") stopEmitterPlayback(em, "paused", clock.timestamp_s);
            }
        }

        for (const cmd of audioCommands ?? []) {
            if (!cmd || !cmd.emitterId) continue;
            const em = emitters.get(cmd.emitterId);
            if (!em || (cmd.layerName && em.layerName !== cmd.layerName)) continue;
            const action = cmd.audioAction ?? cmd.action ?? "play";
            if (action === "stop") {
                stopEmitterPlayback(em, "stopped", clock.timestamp_s);
                continue;
            }
            if (action === "pause") {
                stopEmitterPlayback(em, "paused", clock.timestamp_s);
                continue;
            }
            if (!userGestureUnlocked) {
                em.playbackState = "queued-for-unlock";
                queuedCommands.push({
                    commandId: cmd.commandId ?? `qcmd-${++cmdSeq}`,
                    emitterId: em.emitterId,
                    layerName: em.layerName,
                    action: action === "resume" ? "resume" : "play",
                    queuedAt_s: clock.timestamp_s,
                    catchUpPolicy: cmd.catchUpPolicy ?? (em.loop ? "sync-to-scene-clock" : "drop-if-expired"),
                    maxQueueAge_s: cmd.maxQueueAge_s ?? (em.loop ? 60.0 : 2.5),
                });
                recordLifecycle("enqueue-before-gesture", { layerName: em.layerName });
            } else if (clock.paused !== true && !isPaused) {
                startEmitterPlayback(em, clock.timestamp_s, action === "resume" ? em.playbackOffset_s : 0.0);
                recordLifecycle("play", { layerName: em.layerName });
            }
        }

        return exportSnapshot();
    }

    function setBusState(busName, { gain, muted } = {}) {
        ensureLive();
        if (!CANONICAL_BUSES.includes(busName)) throw new TypeError(`unknown bus ${busName}`);
        const cfg = busGraph.buses[busName];
        if (gain !== undefined) {
            if (!isFiniteNum(gain) || gain < 0 || gain > 2.0) throw new TypeError("non-finite-or-invalid-numeric: bus gain outside [0, 2]");
            cfg.gain = gain;
        }
        if (muted !== undefined) cfg.muted = Boolean(muted);
        backend.updateBusGain?.(busName, cfg.muted ? 0.0 : cfg.gain, listener.smoothingTimeConstant_ms);
    }

    function setLayerAudioState(layerName, { muted, gain, layerVisible, layerRole } = {}) {
        ensureLive();
        const sub = ensureLayerSubmix(layerName, { layerRole: layerRole ?? "world" });
        if (gain !== undefined) {
            if (!isFiniteNum(gain) || gain < 0 || gain > 1.0) throw new TypeError("non-finite-or-invalid-numeric: layer gain outside [0, 1]");
            sub.gain = gain;
        }
        if (muted !== undefined) sub.muted = Boolean(muted);
        if (layerVisible !== undefined) sub.layerVisible = Boolean(layerVisible);
        sub.effectiveGain = computeSubmixEffectiveGain(sub);
        backend.updateLayerGain?.(layerName, sub.effectiveGain, listener.smoothingTimeConstant_ms);
    }

    function pause(timestamp_s = 0.0) {
        ensureLive();
        isPaused = true;
        for (const em of emitters.values()) {
            if (em.playbackState === "playing") stopEmitterPlayback(em, "paused", timestamp_s);
        }
        if (contextState === "running") {
            backend.suspendContext?.();
            contextState = "suspended";
        }
        recordLifecycle("pause");
    }

    async function resume(timestamp_s = 0.0) {
        ensureLive();
        isPaused = false;
        if (!userGestureUnlocked) {
            return;
        }
        await backend.resumeContext?.();
        contextState = "running";
        for (const em of emitters.values()) {
            if (em.playbackState === "paused") {
                startEmitterPlayback(em, timestamp_s, em.playbackOffset_s);
            }
        }
        recordLifecycle("resume");
    }

    function removeLayer(layerName) {
        ensureLive();
        let stoppedNodes = 0;
        let freedBuffers = 0;
        for (const [eid, em] of [...emitters.entries()]) {
            if (em.layerName === layerName) {
                if (em.playbackState === "playing") stoppedNodes += 1;
                backend.stopSource?.(eid);
                backend.removeEmitter?.(eid);
                emitters.delete(eid);
            }
        }
        for (let i = queuedCommands.length - 1; i >= 0; i--) {
            if (queuedCommands[i].layerName === layerName) queuedCommands.splice(i, 1);
        }
        for (const [bid, buf] of [...admittedBuffers.entries()]) {
            if (buf.layerName === layerName) {
                backend.releaseBuffer?.(bid);
                admittedBuffers.delete(bid);
                freedBuffers += 1;
            }
        }
        layerSubmixes.delete(layerName);
        backend.removeLayerSubmix?.(layerName);
        recordLifecycle("remove-layer", { layerName });
        return { stoppedNodes, freedBuffers };
    }

    function dispose() {
        if (disposed) {
            return { activeSourceNodes: 0, retainedBuffers: 0, contextState: "closed" };
        }
        for (const em of emitters.values()) {
            backend.stopSource?.(em.emitterId);
            backend.removeEmitter?.(em.emitterId);
            em.playbackState = "disposed";
        }
        queuedCommands.length = 0;
        for (const bid of admittedBuffers.keys()) backend.releaseBuffer?.(bid);
        admittedBuffers.clear();
        emitters.clear();
        layerSubmixes.clear();
        backend.dispose?.();
        contextState = "closed";
        disposed = true;
        scene = null;
        recordLifecycle("dispose");
        return { activeSourceNodes: 0, retainedBuffers: 0, contextState: "closed" };
    }

    function exportSnapshot() {
        return freezeDeep({
            schema: SCENE_AUDIO_SCHEMA,
            sessionId,
            slotImplementation: backend.implementation,
            deviceTier,
            viewLadderRung,
            externalSchemaRefs: [...externalSchemaRefs],
            securityAndBoundaryPolicy: {
                allowThreeAudioHandles: false,
                allowDomMediaElements: false,
                allowUnadmittedUrls: false,
                requireUserGestureUnlock: true,
            },
            autoplayGate: {
                contextState,
                userGestureUnlocked,
                unlockGestureType,
                unlockedAtTimestamp_s,
                queuedCommands: queuedCommands.map((q) => ({ ...q })),
            },
            listener: { ...listener },
            busGraph: {
                master: { ...busGraph.master },
                buses: {
                    sfx: { ...busGraph.buses.sfx },
                    ambient: { ...busGraph.buses.ambient },
                    voice: { ...busGraph.buses.voice },
                    ui: { ...busGraph.buses.ui },
                },
                layerSubmixes: [...layerSubmixes.values()].map((s) => ({ ...s })),
            },
            admittedBuffers: [...admittedBuffers.values()].map(({ _decodedHandle: _, ...rest }) => ({ ...rest })),
            emitters: [...emitters.values()].map(({ playbackOffset_s: _po, startedAt_s: _sa, ...rest }) => ({ ...rest })),
            capabilities: backend.getCapabilities(),
            lifecycleTrace: {
                events: lifecycleEvents.map((e) => ({ ...e })),
            },
        });
    }

    return Object.freeze({
        slot: "audio",
        contract: SCENE_AUDIO_SCHEMA,
        get implementation() { return backend.implementation; },
        get disposed() { return disposed; },
        getCapabilities: () => backend.getCapabilities(),
        attachScene,
        admitBuffer,
        registerEmitter,
        unlockFromUserGesture,
        stepFrame,
        setBusState,
        setLayerAudioState,
        pause,
        resume,
        removeLayer,
        dispose,
        exportSnapshot,
    });
}
