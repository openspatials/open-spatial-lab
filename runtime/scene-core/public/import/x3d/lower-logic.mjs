// Lowers X3D 4.0 TimeSensors, Sensors, Interpolators, EventUtilities, ROUTEs, and Sound/AudioClip
// into pure plain-data scene-logic/1 and scene-audio/1 descriptors at import time.
// Zero format conditionals at runtime; zero DOM, network, or rendering engine identifiers.

import { parseBoolean, parseIntegers, parseMfString, parseNumbers } from "./xml-document.mjs";

const INTERP_KINDS = Object.freeze({
    PositionInterpolator: { op: "x3d/positionInterpolator", tuple: 3 },
    OrientationInterpolator: { op: "x3d/orientationInterpolator", tuple: 4 },
    ScalarInterpolator: { op: "x3d/scalarInterpolator", tuple: 1 },
    ColorInterpolator: { op: "x3d/colorInterpolator", tuple: 3 },
    CoordinateInterpolator: { op: "x3d/coordinateInterpolator", tuple: "multi3" },
    NormalInterpolator: { op: "x3d/normalInterpolator", tuple: "multi3" },
});

const UTILITY_KINDS = Object.freeze({
    BooleanFilter: "x3d/booleanFilter",
    BooleanToggle: "x3d/booleanToggle",
    BooleanTrigger: "x3d/booleanTrigger",
    IntegerTrigger: "x3d/integerTrigger",
    IntegerSequencer: "x3d/integerSequencer",
    BooleanSequencer: "x3d/booleanSequencer",
    TimeTrigger: "x3d/timeTrigger",
});

const SENSOR_KINDS = Object.freeze({
    TouchSensor: { op: "x3d/touchSensor", kind: "touch-select" },
    ProximitySensor: { op: "x3d/proximitySensor", kind: "proximity" },
    VisibilitySensor: { op: "x3d/visibilitySensor", kind: "visibility" },
    CylinderSensor: { op: "x3d/cylinderSensor", kind: "cylinder-drag" },
    PlaneSensor: { op: "x3d/planeSensor", kind: "plane-drag" },
    SphereSensor: { op: "x3d/sphereSensor", kind: "sphere-drag" },
});

function sanitizeId(raw, fallback = "item") {
    const cleaned = String(raw ?? fallback).replace(/[^A-Za-z0-9._:#/-]/g, "-").replace(/^[^A-Za-z0-9]+/, "");
    return (cleaned || fallback).slice(0, 96);
}

function sanitizeLayerName(raw, fallback = "world") {
    const cleaned = String(raw ?? fallback).replace(/[^A-Za-z0-9._:-]/g, "-").replace(/^[^A-Za-z0-9]+/, "");
    return (cleaned || fallback).slice(0, 64);
}

function toNumArray(raw) {
    if (Array.isArray(raw)) return raw.map(Number).filter(Number.isFinite);
    if (typeof raw === "number") return Number.isFinite(raw) ? [raw] : [];
    if (typeof raw === "string" && raw.trim()) return parseNumbers(raw);
    return [];
}

function toBool(raw, fallback) {
    if (typeof raw === "boolean") return raw;
    if (raw === undefined || raw === null) return fallback;
    return parseBoolean(String(raw), fallback);
}

function toNum(raw, fallback) {
    if (typeof raw === "number" && Number.isFinite(raw)) return raw;
    if (typeof raw === "string" && raw.trim() !== "") {
        const n = Number(raw.trim());
        if (Number.isFinite(n)) return n;
    }
    return fallback;
}

function axisAngleToQuat([x = 0, y = 0, z = 1, angle = 0]) {
    const len = Math.hypot(x, y, z);
    if (len < 1e-12 || angle === 0) return [0, 0, 0, 1];
    const s = Math.sin(angle * 0.5) / len;
    const q = [x * s, y * s, z * s, Math.cos(angle * 0.5)];
    const qLen = Math.hypot(...q) || 1;
    return q.map((v) => v / qLen);
}

function chunkValues(flat, keysCount, stride) {
    if (stride === 1) return flat.slice(0, keysCount);
    if (stride === "multi3") {
        if (!keysCount || flat.length < keysCount * 3) return [];
        const perKey = Math.floor(flat.length / keysCount);
        const aligned = perKey - (perKey % 3);
        if (aligned < 3) return [];
        const out = [];
        for (let i = 0; i < keysCount; i++) {
            out.push(flat.slice(i * aligned, (i + 1) * aligned));
        }
        return out;
    }
    const out = [];
    for (let i = 0; i < keysCount; i++) {
        const slice = flat.slice(i * stride, (i + 1) * stride);
        if (slice.length === stride) {
            out.push(stride === 4 ? axisAngleToQuat(slice) : slice);
        }
    }
    return out;
}

function normalizeX3dKeyframes(type, attrs) {
    const rawKeys = toNumArray(attrs.key);
    const keys = rawKeys.length >= 2 ? rawKeys.map((k) => Math.max(0, Math.min(1, k))) : [0.0, 1.0];
    // Enforce non-decreasing monotonic keys.
    for (let i = 1; i < keys.length; i++) {
        if (keys[i] < keys[i - 1]) keys[i] = keys[i - 1];
    }
    const spec = INTERP_KINDS[type];
    const flatVals = toNumArray(attrs.keyValue);
    let values = chunkValues(flatVals, keys.length, spec.tuple);
    if (values.length < 2) {
        if (spec.tuple === 1) values = keys.map((_, i) => (i === 0 ? 0 : 1));
        else if (spec.tuple === 3) values = keys.map(() => [0, 0, 0]);
        else if (spec.tuple === 4) values = keys.map(() => [0, 0, 0, 1]);
        else values = keys.map(() => [0, 0, 0]);
    }
    while (values.length < keys.length) values.push(structuredClone(values[values.length - 1]));
    return { keys, values: values.slice(0, keys.length) };
}

function resolveTargetProperty(toField) {
    const clean = String(toField ?? "").replace(/^set_/, "").replace(/_changed$/, "");
    switch (clean) {
        case "translation": return "transform.translation";
        case "rotation":
        case "orientation": return "transform.rotation";
        case "scale": return "transform.scale";
        case "visible": return "visible";
        case "emissiveColor": return "material.emissiveColor";
        case "diffuseColor":
        case "baseColorFactor": return "material.baseColorFactor";
        case "transparency": return "material.transparency";
        case "point":
        case "POSITION": return "geometry.POSITION";
        case "vector":
        case "NORMAL": return "geometry.NORMAL";
        case "enabled": return "sensor.enabled";
        case "startTime": return "timer.startTime_s";
        default: return "transform.translation";
    }
}

function normalizeRouteSocket(nodeType, fieldName, isInput) {
    const raw = String(fieldName ?? "");
    if (!isInput) {
        if (nodeType === "BooleanToggle" && (raw === "toggle" || raw === "toggle_changed")) return "toggle_changed";
        if (nodeType === "TimeSensor" && (raw === "fraction" || raw === "fraction_changed")) return "fraction_changed";
        if ((nodeType === "CylinderSensor" || nodeType === "SphereSensor") && (raw === "rotation" || raw === "rotation_changed")) return "rotation_changed";
        if (nodeType === "PlaneSensor" && (raw === "translation" || raw === "translation_changed")) return "translation_changed";
        if (INTERP_KINDS[nodeType] && (raw === "value" || raw === "value_changed")) return "value_changed";
        if (UTILITY_KINDS[nodeType] && (nodeType === "IntegerSequencer" || nodeType === "BooleanSequencer") && (raw === "value" || raw === "value_changed")) {
            return "value_changed";
        }
        return raw;
    }
    if (INTERP_KINDS[nodeType] && (raw === "fraction" || raw === "set_fraction")) return "set_fraction";
    if (nodeType === "TimeSensor" && (raw === "enabled" || raw === "set_enabled")) return "enabled";
    if (nodeType === "TimeSensor" && (raw === "startTime" || raw === "set_startTime")) return "startTime";
    if (nodeType === "TimeSensor" && (raw === "stopTime" || raw === "set_stopTime")) return "stopTime";
    if (nodeType === "BooleanToggle" && (raw === "set_boolean" || raw === "boolean" || raw === "toggle")) return raw === "toggle" ? "toggle" : "set_boolean";
    return raw;
}

/**
 * Lowers collected X3D event graph nodes + ROUTEs into a plain-data `scene-logic/1` graph,
 * or returns null when no logic nodes or routes are present.
 */
export function lowerX3dEventGraphToSceneLogic({
    layerName = "world",
    layerRole = "world",
    eventGraph,
    entities = [],
    audioClips = [],
} = {}) {
    const eventNodes = eventGraph?.nodes ?? [];
    const routes = eventGraph?.routes ?? [];
    if (eventNodes.length === 0 && routes.length === 0) {
        return null;
    }

    const ownedLayer = sanitizeLayerName(layerName, "world");
    const entityByDef = new Map();
    for (const ent of entities) {
        if (ent.name) entityByDef.set(ent.name, ent.id);
    }

    const variables = [];
    const sensors = [];
    const nodes = [];
    const edges = [];
    const nodeByDef = new Map();
    const usedIds = new Set();

    const allocId = (prefix, preferred) => {
        let base = sanitizeId(preferred || prefix, prefix);
        let candidate = base;
        let idx = 1;
        while (usedIds.has(candidate)) {
            candidate = sanitizeId(`${base}-${idx++}`, prefix);
        }
        usedIds.add(candidate);
        return candidate;
    };

    eventNodes.forEach((rawNode, idx) => {
        const attrs = rawNode.attrs ?? {};
        const defName = rawNode.def ?? null;
        const baseLabel = defName ?? `${rawNode.type}-${idx}`;
        const nodeId = allocId("x3d", `n-${baseLabel}`);

        if (rawNode.type === "TimeSensor") {
            const sensorId = allocId("sens", `sens-${baseLabel}`);
            const enabled = toBool(attrs.enabled, true);
            const loop = toBool(attrs.loop, false);
            const cycleInterval_s = Math.max(1e-3, toNum(attrs.cycleInterval, 1.0));
            const startTime_s = Math.max(0.0, toNum(attrs.startTime, 0.0));
            const stopTime_s = Math.max(0.0, toNum(attrs.stopTime, 0.0));
            sensors.push({
                id: sensorId,
                entityRef: { layer: ownedLayer, id: defName && entityByDef.has(defName) ? entityByDef.get(defName) : sensorId },
                sensorKind: "time",
                enabled,
                cycleInterval_s,
                loop,
                startTime_s,
                stopTime_s,
            });
            nodes.push({ id: nodeId, op: "x3d/timeSensor", sensorId });
        } else if (SENSOR_KINDS[rawNode.type]) {
            const spec = SENSOR_KINDS[rawNode.type];
            const sensorId = allocId("sens", `sens-${baseLabel}`);
            const enabled = toBool(attrs.enabled, true);
            const entityId = (defName && entityByDef.get(defName))
                ? entityByDef.get(defName)
                : (rawNode.targetEntityId ?? (defName ? `DEF:${defName}` : sensorId));
            const sensDef = {
                id: sensorId,
                entityRef: { layer: ownedLayer, id: sanitizeId(entityId, sensorId) },
                sensorKind: spec.kind,
                enabled,
            };
            const params = {};
            if (rawNode.type === "CylinderSensor") {
                const minA = toNum(attrs.minAngle, null);
                const maxA = toNum(attrs.maxAngle, null);
                if (minA !== null) sensDef.minAngle_rad = Math.max(-6.2831855, Math.min(6.2831855, minA));
                if (maxA !== null) sensDef.maxAngle_rad = Math.max(-6.2831855, Math.min(6.2831855, maxA));
                const axis = toNumArray(attrs.axis);
                if (axis.length >= 3) params.axis = [axis[0], axis[1], axis[2]];
            } else if (rawNode.type === "PlaneSensor") {
                const minP = toNumArray(attrs.minPosition);
                const maxP = toNumArray(attrs.maxPosition);
                if (minP.length >= 2) params.minPosition_m = [minP[0], minP[1]];
                if (maxP.length >= 2) params.maxPosition_m = [maxP[0], maxP[1]];
            } else if (rawNode.type === "ProximitySensor" || rawNode.type === "VisibilitySensor") {
                const c = toNumArray(attrs.center);
                const s = toNumArray(attrs.size);
                if (c.length >= 3) sensDef.center_m = [c[0], c[1], c[2]];
                if (s.length >= 3) sensDef.size_m = [Math.max(0, s[0]), Math.max(0, s[1]), Math.max(0, s[2])];
            }
            sensors.push(sensDef);
            nodes.push({ id: nodeId, op: spec.op, sensorId, ...(Object.keys(params).length ? { params } : {}) });
        } else if (INTERP_KINDS[rawNode.type]) {
            const spec = INTERP_KINDS[rawNode.type];
            nodes.push({
                id: nodeId,
                op: spec.op,
                keyframes: normalizeX3dKeyframes(rawNode.type, attrs),
            });
        } else if (UTILITY_KINDS[rawNode.type]) {
            const op = UTILITY_KINDS[rawNode.type];
            const nodeEntry = { id: nodeId, op };
            if (rawNode.type === "BooleanToggle") {
                const varId = allocId("var", `toggle-${baseLabel}`);
                const initVal = toBool(attrs.toggle, false);
                variables.push({ id: varId, type: "bool", initialValue: initVal, mutable: true });
                nodeEntry.variableId = varId;
            } else if (rawNode.type === "IntegerTrigger") {
                nodeEntry.params = { integerKey: Number.parseInt(attrs.integerKey ?? "0", 10) || 0 };
            } else if (rawNode.type === "IntegerSequencer" || rawNode.type === "BooleanSequencer") {
                const rawKeys = toNumArray(attrs.key);
                const keys = rawKeys.length >= 2 ? rawKeys.map((k) => Math.max(0, Math.min(1, k))) : [0, 1];
                const vals = rawNode.type === "BooleanSequencer"
                    ? parseMfString(String(attrs.keyValue ?? "true false")).map((s) => toBool(s, false))
                    : parseIntegers(String(attrs.keyValue ?? "0 1"));
                nodeEntry.keyframes = { keys, values: vals.length >= 2 ? vals : [0, 1] };
            }
            nodes.push(nodeEntry);
        }

        if (defName) {
            nodeByDef.set(defName, { id: nodeId, type: rawNode.type });
        }
    });

    const audioByDef = new Map();
    for (const ac of audioClips) {
        if (ac.def) audioByDef.set(ac.def, ac);
    }

    const fieldWritersByKey = new Map();
    routes.forEach((r, idx) => {
        const src = nodeByDef.get(r.fromNode);
        if (!src) return;
        const fromSocket = normalizeRouteSocket(src.type, r.fromField, false);
        const dstLogic = nodeByDef.get(r.toNode);
        if (dstLogic) {
            const toSocket = normalizeRouteSocket(dstLogic.type, r.toField, true);
            edges.push({
                edgeId: allocId("route", `r-${idx + 1}`),
                kind: "route",
                fromNode: src.id,
                fromSocket,
                toNode: dstLogic.id,
                toSocket,
            });
            return;
        }
        const audioClip = audioByDef.get(r.toNode);
        if (audioClip) {
            const audioNodeId = allocId("audio", `n-audio-${r.toNode}`);
            const action = r.toField === "stopTime" || r.toField === "set_stopTime" ? "stop" : "play";
            nodes.push({
                id: audioNodeId,
                op: "engine/audio/trigger",
                audioEmitterId: audioClip.emitterId,
                audioAction: action,
            });
            edges.push({
                edgeId: allocId("route", `r-${idx + 1}`),
                kind: "route",
                fromNode: src.id,
                fromSocket,
                toNode: audioNodeId,
                toSocket: "trigger",
            });
            return;
        }
        if (entityByDef.has(r.toNode)) {
            const entityId = entityByDef.get(r.toNode);
            const targetProperty = resolveTargetProperty(r.toField);
            const writerKey = `${entityId}\u0000${targetProperty}`;
            let writerId = fieldWritersByKey.get(writerKey);
            if (!writerId) {
                writerId = allocId("write", `n-write-${r.toNode}-${targetProperty.replace(/\./g, "-")}`);
                nodes.push({
                    id: writerId,
                    op: "x3d/fieldWrite",
                    targetRef: { layer: ownedLayer, id: sanitizeId(entityId, r.toNode) },
                    targetProperty,
                });
                fieldWritersByKey.set(writerKey, writerId);
            }
            edges.push({
                edgeId: allocId("route", `r-${idx + 1}`),
                kind: "route",
                fromNode: src.id,
                fromSocket,
                toNode: writerId,
                toSocket: "value",
            });
        }
    });

    if (nodes.length === 0) return null;

    const schemaRefs = ["scene/0", "scene-layers/1", "input-intent/1"];
    if (nodes.some((n) => n.op === "engine/audio/trigger")) {
        schemaRefs.push("scene-audio/1");
    }

    return {
        schema: "scene-logic/1",
        graphId: allocId("graph", `x3d-${ownedLayer}`),
        sourceFormat: "x3d-routes",
        ownedLayer,
        layerRole: layerRole === "overlay" || layerRole === "extension" ? layerRole : "world",
        externalSchemaRefs: schemaRefs,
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
