// Headless / BLE-companion Spatial Audio backend (`scene-audio/1`).
// Zero Web Audio browser globals, zero DOM media elements, zero network fetch(), zero rendering imports.

import { createAudioSlot } from "./audio-slot.mjs";

export function createNullAudioBackend({
    slotImplementation = "null-headless-audio",
    panningModel = slotImplementation === "glasses-ble-audio-companion" ? "equalpower" : "HRTF",
} = {}) {
    const activeSources = new Map();
    const buffers = new Map();
    const layerGains = new Map();
    const busGains = new Map();
    const emitterStates = new Map();
    let listenerState = null;

    function getCapabilities() {
        const isGlasses = slotImplementation === "glasses-ble-audio-companion";
        return {
            spatialHrtf: isGlasses
                ? {
                    status: "limited",
                    level: "stereo equalpower binaural mix over companion BLE audio link",
                    reason: "Companion BLE audio glasses run equalpower stereo panning to conserve power.",
                    limits: ["equalpower panning instead of full pinna HRTF convolution"],
                }
                : {
                    status: "limited",
                    level: "deterministic headless graph simulation (zero hardware DAC)",
                    reason: "Headless CI audio adapter records pose, gain, and buffer lifecycle deterministically without hardware output.",
                    limits: ["no physical audio output device attached"],
                },
            busRoutingAndLayerMute: {
                status: "supported",
                level: "master limiter + sfx/ambient/voice/ui buses + per-layer visibility mute",
                reason: "",
                limits: [],
            },
            autoplayGestureQueue: {
                status: "supported",
                level: "suspended command queue flushed deterministically on user activation",
                reason: "",
                limits: [],
            },
            voiceVisemeSync: {
                status: "supported",
                level: "15-viseme envelope extraction",
                reason: "",
                limits: [],
            },
        };
    }

    return Object.freeze({
        implementation: slotImplementation,
        getCapabilities,
        initGraph(busGraph) {
            for (const [k, v] of Object.entries(busGraph.buses)) busGains.set(k, v.muted ? 0 : v.gain);
        },
        async decodeAudioBuffer(descriptor, bytes) {
            const handle = { bufferId: descriptor.bufferId, byteLength: bytes.byteLength, decodedPcmBytes: descriptor.decodedPcmBytes, panningModel };
            buffers.set(descriptor.bufferId, handle);
            return handle;
        },
        ensureLayerSubmix(layerName, effectiveGain) {
            layerGains.set(layerName, effectiveGain);
        },
        ensureEmitter(em) {
            emitterStates.set(em.emitterId, { position: [...(em.worldPosition_m ?? [0, 0, 0])], gain: em.gain });
        },
        applyListenerPose(pose, smoothing_ms) {
            listenerState = { ...pose, smoothing_ms };
        },
        applyEmitterPose(emitterId, pos) {
            const st = emitterStates.get(emitterId);
            if (st) st.position = [...pos];
        },
        updateLayerGain(layerName, effectiveGain) {
            layerGains.set(layerName, effectiveGain);
        },
        updateBusGain(busName, gain) {
            busGains.set(busName, gain);
        },
        startSource(em, bufHandle, opts) {
            activeSources.set(em.emitterId, { emitterId: em.emitterId, bufferId: bufHandle?.bufferId ?? null, ...opts });
        },
        stopSource(emitterId) {
            activeSources.delete(emitterId);
        },
        removeEmitter(emitterId) {
            activeSources.delete(emitterId);
            emitterStates.delete(emitterId);
        },
        removeLayerSubmix(layerName) {
            layerGains.delete(layerName);
        },
        releaseBuffer(bufferId) {
            buffers.delete(bufferId);
        },
        async suspendContext() {},
        async resumeContext() {},
        dispose() {
            activeSources.clear();
            buffers.clear();
            layerGains.clear();
            busGains.clear();
            emitterStates.clear();
            listenerState = null;
        },
        activeSourceNodeCount: () => activeSources.size,
        inspectBackendState: () => ({
            listenerState,
            layerGains: Object.fromEntries(layerGains.entries()),
            busGains: Object.fromEntries(busGains.entries()),
            activeSourceIds: [...activeSources.keys()],
            retainedBufferIds: [...buffers.keys()],
        }),
    });
}

export function createNullAudioSlot(options = {}) {
    const backend = createNullAudioBackend(options);
    return createAudioSlot(backend, options);
}
