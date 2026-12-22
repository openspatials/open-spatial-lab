// W3C Web Audio API HRTF spatial audio adapter (`scene-audio/1`).
// Uses AudioContext + PannerNode("HRTF") + GainNode buses + DynamicsCompressorNode safety limiter
// with linearRampToValueAtTime de-zippering. Zero DOM media elements, zero fetch(), zero renderer imports.

import { createAudioSlot } from "./audio-slot.mjs";

const RAD_TO_DEG = 180.0 / Math.PI;

function rampParam(param, value, endTime) {
    if (!param) return;
    if (typeof param.linearRampToValueAtTime === "function") {
        param.linearRampToValueAtTime(value, endTime);
    } else {
        param.value = value;
    }
}

export function createWebAudioHrtfBackend({
    audioContextFactory = null,
    defaultSmoothing_ms = 15.0,
    constrainToEqualPower = false,
} = {}) {
    let ctx = null;
    let masterGainNode = null;
    let limiterNode = null;
    const busNodes = new Map();
    const layerSubmixNodes = new Map(); // layerName -> { effectiveGain, byBus: Map<busName, GainNode> }
    const emitterGraphs = new Map();
    const activeSources = new Map();
    const decodedBuffers = new Map();

    const ensureCtx = () => {
        if (ctx) return ctx;
        if (typeof audioContextFactory === "function") {
            ctx = audioContextFactory();
        } else if (typeof globalThis.AudioContext === "function") {
            ctx = new globalThis.AudioContext();
        } else {
            throw new Error("WebAudioHRTF: no AudioContext available (provide audioContextFactory in non-browser hosts)");
        }
        return ctx;
    };

    function getCapabilities() {
        return {
            spatialHrtf: constrainToEqualPower
                ? {
                    status: "limited",
                    level: "Web Audio PannerNode equalpower with de-zippered linear ramp",
                    reason: "Constrained mobile device tier selected equalpower stereo panning.",
                    limits: ["equalpower panning instead of full pinna HRTF convolution"],
                }
                : {
                    status: "supported",
                    level: "Web Audio PannerNode HRTF with 15 ms linear ramp de-zippering",
                    reason: "",
                    limits: [],
                },
            busRoutingAndLayerMute: {
                status: "supported",
                level: "master limiter + sfx/ambient/voice/ui buses + per-layer visibility mute",
                reason: "",
                limits: [],
            },
            autoplayGestureQueue: {
                status: "supported",
                level: "suspended command queue flushed on first trusted user activation",
                reason: "",
                limits: [],
            },
            voiceVisemeSync: {
                status: "supported",
                level: "real-time 15-viseme envelope feed for avatar-expression/1",
                reason: "",
                limits: [],
            },
        };
    }

    function initGraph(busGraph) {
        const audioCtx = ensureCtx();
        limiterNode = typeof audioCtx.createDynamicsCompressor === "function" ? audioCtx.createDynamicsCompressor() : null;
        if (limiterNode) {
            if (limiterNode.threshold) limiterNode.threshold.value = busGraph.master.limiterThreshold_dbfs;
            if (limiterNode.ratio) limiterNode.ratio.value = 12;
            limiterNode.connect(audioCtx.destination);
        }
        masterGainNode = audioCtx.createGain();
        masterGainNode.gain.value = busGraph.master.muted ? 0.0 : busGraph.master.gain;
        masterGainNode.connect(limiterNode ?? audioCtx.destination);

        for (const [busName, cfg] of Object.entries(busGraph.buses)) {
            const gNode = audioCtx.createGain();
            gNode.gain.value = cfg.muted ? 0.0 : cfg.gain;
            gNode.connect(masterGainNode);
            busNodes.set(busName, gNode);
        }
    }

    function ensureLayerSubmix(layerName, effectiveGain) {
        let entry = layerSubmixNodes.get(layerName);
        if (!entry) {
            entry = { effectiveGain: Number.isFinite(effectiveGain) ? effectiveGain : 1.0, byBus: new Map() };
            layerSubmixNodes.set(layerName, entry);
        }
        return entry;
    }

    function ensureLayerBusGate(layerName, busName) {
        const audioCtx = ensureCtx();
        const entry = ensureLayerSubmix(layerName, 1.0);
        let gate = entry.byBus.get(busName);
        if (!gate) {
            gate = audioCtx.createGain();
            gate.gain.value = entry.effectiveGain;
            gate.connect(busNodes.get(busName) ?? masterGainNode);
            entry.byBus.set(busName, gate);
        }
        return gate;
    }

    async function decodeAudioBuffer(descriptor, bytes) {
        const audioCtx = ensureCtx();
        let decoded;
        if (typeof audioCtx.decodeAudioData === "function") {
            const copy = bytes.slice().buffer;
            decoded = await audioCtx.decodeAudioData(copy);
        } else {
            const frames = Math.max(1, Math.round((descriptor.sampleRate_hz ?? 48000) * (descriptor.duration_s ?? 0.1)));
            decoded = audioCtx.createBuffer(descriptor.channels ?? 1, frames, descriptor.sampleRate_hz ?? 48000);
        }
        decodedBuffers.set(descriptor.bufferId, decoded);
        return decoded;
    }

    function ensureEmitter(em) {
        const audioCtx = ensureCtx();
        const emGain = audioCtx.createGain();
        emGain.gain.value = em.gain;

        let panner = null;
        if (em.emitterType === "positional" && typeof audioCtx.createPanner === "function") {
            panner = audioCtx.createPanner();
            const sc = em.spatialConfig;
            panner.panningModel = constrainToEqualPower ? "equalpower" : (sc.panningModel ?? "HRTF");
            panner.distanceModel = sc.distanceModel ?? "inverse";
            panner.refDistance = sc.refDistance_m;
            panner.maxDistance = sc.maxDistance_m;
            panner.rolloffFactor = sc.rolloffFactor;
            panner.coneInnerAngle = sc.coneInnerAngle_rad * RAD_TO_DEG;
            panner.coneOuterAngle = sc.coneOuterAngle_rad * RAD_TO_DEG;
            panner.coneOuterGain = sc.coneOuterGain;
            panner.connect(emGain);
        }
        const busName = busNodes.has(em.bus) ? em.bus : "sfx";
        const layerGate = ensureLayerBusGate(em.layerName, busName);
        emGain.connect(layerGate);
        emitterGraphs.set(em.emitterId, { emitterGain: emGain, panner, layerGate });
        if (em.worldPosition_m) applyEmitterPose(em.emitterId, em.worldPosition_m, [0, 0, -1], defaultSmoothing_ms);
    }

    function applyListenerPose(pose, smoothing_ms = defaultSmoothing_ms) {
        if (!ctx?.listener) return;
        const t = (ctx.currentTime ?? 0) + Math.max(0, smoothing_ms) / 1000.0;
        const l = ctx.listener;
        if (l.positionX) {
            rampParam(l.positionX, pose.position_m[0], t);
            rampParam(l.positionY, pose.position_m[1], t);
            rampParam(l.positionZ, pose.position_m[2], t);
            rampParam(l.forwardX, pose.forward[0], t);
            rampParam(l.forwardY, pose.forward[1], t);
            rampParam(l.forwardZ, pose.forward[2], t);
            rampParam(l.upX, pose.up[0], t);
            rampParam(l.upY, pose.up[1], t);
            rampParam(l.upZ, pose.up[2], t);
        } else if (typeof l.setPosition === "function" && typeof l.setOrientation === "function") {
            l.setPosition(...pose.position_m);
            l.setOrientation(...pose.forward, ...pose.up);
        }
    }

    function applyEmitterPose(emitterId, pos, forward = [0, 0, -1], smoothing_ms = defaultSmoothing_ms) {
        const g = emitterGraphs.get(emitterId);
        if (!g?.panner || !ctx) return;
        const t = (ctx.currentTime ?? 0) + Math.max(0, smoothing_ms) / 1000.0;
        const p = g.panner;
        if (p.positionX) {
            rampParam(p.positionX, pos[0], t);
            rampParam(p.positionY, pos[1], t);
            rampParam(p.positionZ, pos[2], t);
            rampParam(p.orientationX, forward[0], t);
            rampParam(p.orientationY, forward[1], t);
            rampParam(p.orientationZ, forward[2], t);
        } else if (typeof p.setPosition === "function") {
            p.setPosition(...pos);
            p.setOrientation?.(...forward);
        }
    }

    function updateLayerGain(layerName, effectiveGain, smoothing_ms = defaultSmoothing_ms) {
        const entry = layerSubmixNodes.get(layerName);
        if (!entry || !ctx) return;
        entry.effectiveGain = effectiveGain;
        const t = (ctx.currentTime ?? 0) + Math.max(0, smoothing_ms) / 1000.0;
        for (const gate of entry.byBus.values()) {
            rampParam(gate.gain, effectiveGain, t);
        }
    }

    function updateBusGain(busName, gain, smoothing_ms = defaultSmoothing_ms) {
        const node = busNodes.get(busName);
        if (!node || !ctx) return;
        const t = (ctx.currentTime ?? 0) + Math.max(0, smoothing_ms) / 1000.0;
        rampParam(node.gain, gain, t);
    }

    function startSource(em, bufHandle, { offset_s = 0.0, loop = false, pitchRate = 1.0 } = {}) {
        if (!ctx) return;
        stopSource(em.emitterId);
        let g = emitterGraphs.get(em.emitterId);
        if (!g) {
            ensureEmitter(em);
            g = emitterGraphs.get(em.emitterId);
        }
        const src = ctx.createBufferSource();
        src.buffer = bufHandle ?? decodedBuffers.get(em.bufferId) ?? null;
        src.loop = Boolean(loop);
        if (src.playbackRate) src.playbackRate.value = pitchRate;
        src.connect(g.panner ?? g.emitterGain);
        src.start(0, Math.max(0, offset_s));
        activeSources.set(em.emitterId, src);
    }

    function stopSource(emitterId) {
        const src = activeSources.get(emitterId);
        if (!src) return;
        try { src.stop?.(); } catch { /* already stopped */ }
        try { src.disconnect?.(); } catch { /* ignore */ }
        activeSources.delete(emitterId);
    }

    function removeEmitter(emitterId) {
        stopSource(emitterId);
        const g = emitterGraphs.get(emitterId);
        if (g) {
            g.panner?.disconnect?.();
            g.emitterGain?.disconnect?.();
            emitterGraphs.delete(emitterId);
        }
    }

    function removeLayerSubmix(layerName) {
        const entry = layerSubmixNodes.get(layerName);
        if (entry) {
            for (const gate of entry.byBus.values()) gate.disconnect?.();
            entry.byBus.clear();
            layerSubmixNodes.delete(layerName);
        }
    }

    function releaseBuffer(bufferId) {
        decodedBuffers.delete(bufferId);
    }

    async function suspendContext() {
        await ctx?.suspend?.();
    }

    async function resumeContext() {
        await ctx?.resume?.();
    }

    function dispose() {
        for (const eid of [...activeSources.keys()]) stopSource(eid);
        for (const eid of [...emitterGraphs.keys()]) removeEmitter(eid);
        for (const lname of [...layerSubmixNodes.keys()]) removeLayerSubmix(lname);
        for (const node of busNodes.values()) node.disconnect?.();
        busNodes.clear();
        masterGainNode?.disconnect?.();
        limiterNode?.disconnect?.();
        decodedBuffers.clear();
        ctx?.close?.();
        ctx = null;
        masterGainNode = null;
        limiterNode = null;
    }

    return Object.freeze({
        implementation: "web-audio-hrtf",
        getCapabilities,
        initGraph,
        decodeAudioBuffer,
        ensureLayerSubmix,
        ensureEmitter,
        applyListenerPose,
        applyEmitterPose,
        updateLayerGain,
        updateBusGain,
        startSource,
        stopSource,
        removeEmitter,
        removeLayerSubmix,
        releaseBuffer,
        suspendContext,
        resumeContext,
        dispose,
        activeSourceNodeCount: () => activeSources.size,
    });
}

export function createWebAudioHrtfSlot(options = {}) {
    const backend = createWebAudioHrtfBackend(options);
    return createAudioSlot(backend, options);
}
