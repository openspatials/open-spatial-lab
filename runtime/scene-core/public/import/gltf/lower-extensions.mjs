// Lowers glTF 2.0 KHR_interactivity (E1) and KHR_audio_emitter into plain-data scene-logic/1
// and scene-audio/1 descriptors at import time. Zero network calls, zero rendering dependencies.

const SAFE_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:#/-]{0,95}$/;
const LAYER_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,63}$/;

const KHR_OPCODE_MAP = Object.freeze({
    "lifecycle/onStart": "khr/lifecycle/onStart",
    "lifecycle/onTick": "khr/lifecycle/onTick",
    "event/onSelect": "khr/event/onSelect",
    "event/receive": "khr/event/receive",
    "event/send": "khr/event/send",
    "flow/branch": "khr/flow/branch",
    "flow/sequence": "khr/flow/sequence",
    "flow/switch": "khr/flow/switch",
    "flow/forLoop": "khr/flow/forLoop",
    "flow/whileLoop": "khr/flow/whileLoop",
    "flow/doN": "khr/flow/doN",
    "flow/delay": "khr/flow/delay",
    "flow/throttle": "khr/flow/throttle",
    "variable/get": "khr/variable/get",
    "variable/set": "khr/variable/set",
    "math/float": "khr/math/float",
    "math/vec3": "khr/math/vec3",
    "math/quat": "khr/math/quat",
    "math/compare": "khr/math/compare",
    "math/select": "khr/math/select",
    "pointer/get": "khr/pointer/get",
    "pointer/set": "khr/pointer/set",
    "animation/start": "khr/animation/start",
    "animation/stop": "khr/animation/stop",
    "animation/setSpeed": "khr/animation/setSpeed",
    "audio/trigger": "engine/audio/trigger",
    "portal/request": "engine/portal/request",
});

// The Khronos comparison operations are one engine operation with a mode.
const KHR_COMPARE_MODE = Object.freeze({ "math/eq": "eq", "math/lt": "lt", "math/le": "lte", "math/gt": "gt", "math/ge": "gte" });

function sanitizeId(raw, fallback = "item") {
    const cleaned = String(raw ?? fallback).replace(/[^A-Za-z0-9._:#/-]/g, "-").replace(/^[^A-Za-z0-9]+/, "");
    return (cleaned && SAFE_ID_RE.test(cleaned) ? cleaned : fallback).slice(0, 96);
}

function sanitizeLayerName(raw, fallback = "world") {
    const cleaned = String(raw ?? fallback).replace(/[^A-Za-z0-9._:-]/g, "-").replace(/^[^A-Za-z0-9]+/, "");
    return (cleaned && LAYER_NAME_RE.test(cleaned) ? cleaned : fallback).slice(0, 64);
}

/**
 * Resolves a glTF JSON pointer strictly into `{ targetRef: { layer, id }, targetProperty }`.
 * Rejects any cross-layer or out-of-vocabulary pointer target.
 */
export function resolveGltfPointer(pointer, ownedLayer) {
    if (typeof pointer !== "string" || !pointer.startsWith("/")) {
        throw new TypeError(`glTF KHR_interactivity: invalid JSON pointer ${JSON.stringify(pointer)}`);
    }
    const parts = pointer.slice(1).split("/");
    if (parts[0] === "nodes" && /^\d+$/.test(parts[1])) {
        const id = `nodes/${parts[1]}`;
        const prop = parts[2];
        if (prop === "translation") return { targetRef: { layer: ownedLayer, id }, targetProperty: "transform.translation" };
        if (prop === "rotation") return { targetRef: { layer: ownedLayer, id }, targetProperty: "transform.rotation" };
        if (prop === "scale") return { targetRef: { layer: ownedLayer, id }, targetProperty: "transform.scale" };
        if (prop === "visible") return { targetRef: { layer: ownedLayer, id }, targetProperty: "visible" };
    }
    if (parts[0] === "materials" && /^\d+$/.test(parts[1])) {
        const id = `materials/${parts[1]}`;
        if (parts[2] === "emissiveFactor") return { targetRef: { layer: ownedLayer, id }, targetProperty: "material.emissiveColor" };
        if (parts[2] === "pbrMetallicRoughness" && parts[3] === "baseColorFactor") {
            return { targetRef: { layer: ownedLayer, id }, targetProperty: "material.baseColorFactor" };
        }
    }
    throw new TypeError(`glTF KHR_interactivity: unsupported or cross-layer pointer ${JSON.stringify(pointer)}`);
}

function inferVarType(typeIdx, types = []) {
    const raw = typeof typeIdx === "string" ? typeIdx : types[typeIdx]?.signature ?? "float";
    switch (raw) {
        case "bool":
        case "int":
        case "float":
        case "vec2":
        case "vec3":
        case "vec4":
        case "quat":
        case "color3":
            return raw;
        case "float3": return "vec3";
        case "float4": return "vec4";
        case "float2": return "vec2";
        default: return "float";
    }
}

/**
 * The plain value of a literal. The Khronos form writes every value as an array with the index of its type, so one of a
 * scalar type ({ type: float, value: [1] }) is its one element. Vectors stay arrays, and a value with no type stays as it is.
 */
function literalValue(value, typeIdx, types) {
    const signature = typeof typeIdx === "string" ? typeIdx : types[typeIdx]?.signature;
    if (!Array.isArray(value) || !["bool", "int", "float"].includes(signature)) return value;
    if (value.length !== 1) throw new TypeError(`glTF KHR_interactivity: a ${signature} literal has ${value.length} values, not 1`);
    return value[0];
}

/**
 * Lowers a glTF `KHR_interactivity` extension block into a validated `scene-logic/1` graph.
 */
export function lowerGltfInteractivity(khrExt, { layerName = "world", layerRole = "overlay" } = {}) {
    if (!khrExt || typeof khrExt !== "object") return null;
    const ownedLayer = sanitizeLayerName(layerName, "world");
    const graphIndex = Number.isInteger(khrExt.graph) ? khrExt.graph : 0;
    const rawGraph = Array.isArray(khrExt.graphs) ? (khrExt.graphs[graphIndex] ?? khrExt.graphs[0]) : khrExt;
    if (!rawGraph || typeof rawGraph !== "object") return null;

    // Already lowered `scene-logic/1` shape passthrough with re-scoping & policy enforcement.
    if (rawGraph.schema === "scene-logic/1") {
        return structuredClone(rawGraph);
    }

    const types = Array.isArray(rawGraph.types) ? rawGraph.types : [];
    const decls = Array.isArray(rawGraph.declarations) ? rawGraph.declarations : [];
    const variables = (rawGraph.variables ?? []).map((v, i) => ({
        id: sanitizeId(v.id ?? `var-${i}`, `var-${i}`),
        type: inferVarType(v.type, types),
        initialValue: literalValue(v.value ?? v.initialValue ?? 0, v.type, types),
        mutable: v.mutable !== false,
    }));

    const sensors = [];
    if (Array.isArray(rawGraph.sensors)) {
        for (const s of rawGraph.sensors) {
            sensors.push({
                ...structuredClone(s),
                entityRef: { layer: ownedLayer, id: sanitizeId(s.entityRef?.id ?? s.id, "node") },
            });
        }
    }

    const nodes = [];
    const edges = [];
    const rawNodes = Array.isArray(rawGraph.nodes) ? rawGraph.nodes : [];
    rawNodes.forEach((rn, idx) => {
        const opKey = rn.op ?? decls[rn.declaration]?.op;
        const compareMode = Object.hasOwn(KHR_COMPARE_MODE, opKey) ? KHR_COMPARE_MODE[opKey] : null;
        const mappedOp = compareMode ? "khr/math/compare" : KHR_OPCODE_MAP[opKey] ?? (typeof opKey === "string" && opKey.startsWith("khr/") ? opKey : null);
        if (!mappedOp) {
            throw new TypeError(`glTF KHR_interactivity: forbidden or unknown opcode ${JSON.stringify(opKey)}`);
        }
        const id = sanitizeId(rn.id ?? `khr-node-${idx}`, `khr-node-${idx}`);
        const nodeObj = { id, op: mappedOp };
        const cfg = rn.configuration ?? rn.params ?? {};

        if (mappedOp === "khr/flow/forLoop" || mappedOp === "khr/flow/whileLoop") {
            const lb = rn.loopBound ?? cfg.loopBound?.value?.[0] ?? cfg.loopBound;
            if (!Number.isInteger(lb) || lb < 1 || lb > 256) {
                throw new TypeError(`unbounded-loop-or-missing-budget: glTF node ${id} (${mappedOp}) requires integer loopBound in [1, 256]`);
            }
            nodeObj.loopBound = lb;
        }
        if (mappedOp === "khr/event/onSelect") {
            const nodeIdx = cfg.nodeIndex ?? cfg.node?.value?.[0] ?? rn.nodeIndex;
            const sId = rn.sensorId ?? sanitizeId(`sens-select-${nodeIdx ?? idx}`, `sens-${idx}`);
            if (!sensors.some((s) => s.id === sId)) {
                sensors.push({
                    id: sId,
                    entityRef: { layer: ownedLayer, id: `nodes/${nodeIdx ?? 0}` },
                    sensorKind: "touch-select",
                    enabled: true,
                });
            }
            nodeObj.sensorId = sId;
        }
        if (mappedOp === "khr/variable/get" || mappedOp === "khr/variable/set") {
            const vIdx = cfg.variable?.value?.[0] ?? (typeof cfg.variable === "number" || typeof cfg.variable === "string" ? cfg.variable : undefined) ?? rn.variable;
            nodeObj.variableId = rn.variableId ?? (typeof vIdx === "string" ? sanitizeId(vIdx) : variables[vIdx]?.id) ?? sanitizeId(`var-${vIdx ?? 0}`);
        }
        if (mappedOp === "khr/pointer/get" || mappedOp === "khr/pointer/set") {
            if (rn.targetRef && rn.targetProperty) {
                if (rn.targetRef.layer && rn.targetRef.layer !== ownedLayer) {
                    throw new TypeError(`cross-layer-logic-write-leak: targetRef.layer ${rn.targetRef.layer} != ${ownedLayer}`);
                }
                nodeObj.targetRef = { layer: ownedLayer, id: sanitizeId(rn.targetRef.id) };
                nodeObj.targetProperty = rn.targetProperty;
            } else {
                const resolved = resolveGltfPointer(cfg.pointer?.value?.[0] ?? cfg.pointer, ownedLayer);
                nodeObj.targetRef = resolved.targetRef;
                nodeObj.targetProperty = resolved.targetProperty;
            }
        }
        if (mappedOp === "khr/flow/delay" && (rn.delay_s !== undefined || cfg.delay_s !== undefined)) {
            nodeObj.delay_s = Number(rn.delay_s ?? cfg.delay_s);
        }
        if (mappedOp === "engine/audio/trigger") {
            nodeObj.audioEmitterId = sanitizeId(rn.audioEmitterId ?? cfg.emitterId ?? "emitter-0");
            nodeObj.audioAction = rn.audioAction ?? cfg.action ?? "play";
        }
        if (mappedOp.startsWith("khr/animation/") && (rn.clipId || cfg.animation !== undefined)) {
            nodeObj.clipId = sanitizeId(rn.clipId ?? `clips/${cfg.animation}`);
        }
        if (rn.params && typeof rn.params === "object") {
            nodeObj.params = structuredClone(rn.params);
        }
        if (compareMode) nodeObj.params = { ...(nodeObj.params ?? {}), op: compareMode };
        nodes.push(nodeObj);

        // Wire glTF flows (`node.flows[outSocket] -> { node, socket }`) and incoming values (`node.values[inSocket] -> { node, socket }`).
        if (rn.flows && typeof rn.flows === "object") {
            for (const [fromSocket, target] of Object.entries(rn.flows)) {
                if (target && Number.isInteger(target.node)) {
                    edges.push({
                        edgeId: sanitizeId(`ef-${idx}-${fromSocket}`, "ef"),
                        kind: "flow",
                        fromNode: id,
                        fromSocket: sanitizeId(fromSocket, "out"),
                        toNode: sanitizeId(rawNodes[target.node]?.id ?? `khr-node-${target.node}`),
                        toSocket: sanitizeId(target.socket ?? "in", "in"),
                    });
                }
            }
        }
        if (rn.values && typeof rn.values === "object") {
            for (const [toSocket, src] of Object.entries(rn.values)) {
                if (src && Number.isInteger(src.node)) {
                    edges.push({
                        edgeId: sanitizeId(`ev-${idx}-${toSocket}`, "ev"),
                        kind: "value",
                        fromNode: sanitizeId(rawNodes[src.node]?.id ?? `khr-node-${src.node}`),
                        fromSocket: sanitizeId(src.socket ?? "value", "value"),
                        toNode: id,
                        toSocket: sanitizeId(toSocket, "value"),
                    });
                } else if (src && src.value !== undefined) {
                    nodeObj.params = { ...(nodeObj.params ?? {}), [toSocket]: literalValue(src.value, src.type, types) };
                }
            }
        }
    });

    if (Array.isArray(rawGraph.edges)) {
        rawGraph.edges.forEach((e, i) => {
            edges.push({
                edgeId: sanitizeId(e.edgeId ?? `e-${i + 1}`),
                kind: e.kind ?? "flow",
                fromNode: sanitizeId(e.fromNode),
                fromSocket: sanitizeId(e.fromSocket),
                toNode: sanitizeId(e.toNode),
                toSocket: sanitizeId(e.toSocket),
            });
        });
    }

    if (nodes.length === 0) return null;

    return {
        schema: "scene-logic/1",
        graphId: sanitizeId(`gltf-khr-${ownedLayer}`, "gltf-khr"),
        sourceFormat: "gltf-khr-interactivity",
        ownedLayer,
        layerRole: layerRole === "world" || layerRole === "extension" ? layerRole : "overlay",
        externalSchemaRefs: ["scene/0", "scene-layers/1", "input-intent/1", "scene-audio/1"],
        securityPolicy: {
            allowEval: false,
            allowDynamicCode: false,
            allowNetworkIo: false,
            allowCrossLayerWrites: false,
            allowDomOrEngineHandles: false,
        },
        executionBudget: {
            maxNodesEvaluatedPerTick: 1024,
            maxLoopIterationsPerNode: 128,
            maxEventCascadeDepth: 32,
            maxExecutionTimeMs: 4.0,
            maxStateBytes: 65536,
            maxEmittedWritesPerTick: 256,
        },
        variables,
        sensors,
        nodes,
        edges,
        tickTrace: {
            clock: { frameIndex: 0, timestamp_s: 0.0, dt_s: 0.0, paused: false },
            consumedInputIntents: [],
            evaluationOrder: [],
            metrics: {
                nodesEvaluated: 0,
                maxLoopIterationsObserved: 0,
                maxCascadeDepthObserved: 0,
                executionTimeMs: 0.0,
                stateBytesUsed: 64,
            },
            emittedSceneWrites: [],
            emittedHostIntents: [],
        },
    };
}

/**
 * Lowers a glTF `KHR_audio_emitter` extension block into plain-data emitter/source descriptors
 * compatible with `scene-audio/1`.
 */
export function lowerGltfAudioEmitters(json, { layerName = "world", layerRole = "world", admittedBuffers = [] } = {}) {
    const ext = json?.extensions?.KHR_audio_emitter;
    if (!ext || typeof ext !== "object") return null;
    const ownedLayer = sanitizeLayerName(layerName, "world");
    const rawEmitters = Array.isArray(ext.emitters) ? ext.emitters : [];
    const rawSources = Array.isArray(ext.sources) ? ext.sources : [];
    const nodeRefsByEmitterIdx = new Map();
    (json.nodes ?? []).forEach((n, idx) => {
        const ei = n?.extensions?.KHR_audio_emitter?.emitter;
        if (Number.isInteger(ei) && !nodeRefsByEmitterIdx.has(ei)) {
            nodeRefsByEmitterIdx.set(ei, `nodes/${idx}`);
        }
    });

    const emitters = rawEmitters.map((em, idx) => {
        const srcIdx = Array.isArray(em.sources) ? em.sources[0] : (em.source ?? 0);
        const src = rawSources[srcIdx] ?? {};
        const posCfg = em.type === "positional" ? (em.positional ?? {}) : null;
        const refD = posCfg ? Math.max(1e-3, Number(posCfg.refDistance ?? 1.0)) : 1.0;
        const maxD = posCfg ? Math.max(refD + 1e-3, Number(posCfg.maxDistance ?? 100.0)) : 100.0;
        const innerCone = posCfg ? Math.max(0, Math.min(Math.PI * 2, Number(posCfg.coneInnerAngle ?? Math.PI * 2))) : 0;
        const outerCone = posCfg ? Math.max(innerCone, Math.min(Math.PI * 2, Number(posCfg.coneOuterAngle ?? Math.PI * 2))) : 0;
        const matchedBuffer = admittedBuffers[srcIdx] ?? admittedBuffers[idx] ?? null;

        return {
            emitterId: sanitizeId(em.name ?? `gltf-emitter-${idx}`, `gltf-emitter-${idx}`),
            layerName: ownedLayer,
            entityRef: { layer: ownedLayer, id: nodeRefsByEmitterIdx.get(idx) ?? `nodes/0` },
            bus: em.type === "global" ? "ambient" : "sfx",
            emitterType: em.type === "global" ? "global" : "positional",
            sourceKind: "admitted-buffer",
            ...(matchedBuffer?.bufferId ? { bufferId: matchedBuffer.bufferId } : { bufferId: sanitizeId(`buf-${srcIdx}`, `buf-${idx}`) }),
            sourceIndex: srcIdx,
            gain: Math.max(0.0, Math.min(2.0, Number(em.gain ?? src.gain ?? 1.0))),
            pitchRate: 1.0,
            loop: Boolean(src.loop ?? em.loop ?? false),
            playbackState: "stopped",
            ...(em.type === "positional" ? { worldPosition_m: [0, 0, 0] } : {}),
            spatialConfig: em.type === "positional"
                ? {
                    panningModel: "HRTF",
                    distanceModel: ["inverse", "linear", "exponential"].includes(posCfg?.distanceModel) ? posCfg.distanceModel : "inverse",
                    refDistance_m: refD,
                    maxDistance_m: maxD,
                    rolloffFactor: Math.max(0.0, Math.min(16.0, Number(posCfg?.rolloffFactor ?? 1.0))),
                    coneInnerAngle_rad: innerCone,
                    coneOuterAngle_rad: outerCone,
                    coneOuterGain: Math.max(0.0, Math.min(1.0, Number(posCfg?.coneOuterGain ?? 0.0))),
                }
                : null,
        };
    });

    return {
        layerName: ownedLayer,
        layerRole: ["world", "overlay", "extension"].includes(layerRole) ? layerRole : "world",
        sources: rawSources.map((s, idx) => ({
            sourceId: sanitizeId(s.name ?? `buf-${idx}`, `buf-${idx}`),
            uri: s.uri ?? null,
            bufferView: Number.isInteger(s.bufferView) ? s.bufferView : null,
            mimeType: s.mimeType ?? "audio/ogg",
            autoPlay: Boolean(s.autoPlay ?? false),
            gain: Math.max(0.0, Math.min(2.0, Number(s.gain ?? 1.0))),
            loop: Boolean(s.loop ?? false),
        })),
        emitters,
    };
}
