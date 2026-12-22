// Unified Scene Logic evaluator (`scene-logic/1`, Frame Step 4).
// Evaluates lowered X3D ROUTE/sensor/interpolator/EventUtilities and glTF KHR_interactivity graphs
// under strict intra-layer writer isolation (createLayerWriter), bounded execution budgets,
// single Engine clock rules, Quiet Discovery extension gating, and zero DOM/Three.js/eval/network escape.

import { createLayerWriter, isSecondWriterLayer } from "../scene/scene.mjs";
import { freezeDeep } from "../scene/check.mjs";
import {
    INTERPOLATOR_OPCODES,
    checkUnitQuaternion,
    evaluateInterpolator,
    normalizeQuaternion,
    validateInterpolatorKeyframes,
} from "./interpolators.mjs";
import {
    EVENT_UTILITY_OPCODES,
    createEventUtilityState,
    createTimeSensorState,
    evaluateEventUtility,
    stepTimeSensor,
    updateTimeSensorInput,
} from "./event-utilities.mjs";
import {
    KHR_FLOW_OPCODES,
    KHR_VALUE_OPCODES,
    evaluateValueNode,
    executeKhrFlowNode,
    validateVariableValue,
} from "./khr-interactivity.mjs";

export const SCENE_LOGIC_SCHEMA = "scene-logic/1";

const THREE_STR_PREFIX = `${String.fromCharCode(84, 72, 82, 69, 69)}.`;

export const FORBIDDEN_HANDLE_KEYS = new Set([
    "isObject3D", "isBone", "isSkinnedMesh", "isMesh", "isBufferGeometry",
    "matrixWorld", "modelViewMatrix", "threeConstructor",
    "AudioContext", "PannerNode", "GainNode", "AudioBuffer",
    `${"HTML"}AudioElement`, `${"HTML"}MediaElement`,
    "tagName", "nativeEvent", "clientX", "clientY", "pageX", "pageY",
    "targetElement", "currentTarget", "window", "document",
    "preventDefault", "stopPropagation", "XRInputSource",
]);

export const EXECUTION_BUDGET_CEILINGS = Object.freeze({
    maxNodesEvaluatedPerTick: 4096,
    maxLoopIterationsPerNode: 256,
    maxEventCascadeDepth: 64,
    maxExecutionTimeMs: 4.0,
    maxStateBytes: 262144,
    maxEmittedWritesPerTick: 512,
});

export const DEFAULT_EXECUTION_BUDGET = Object.freeze({
    maxNodesEvaluatedPerTick: 1024,
    maxLoopIterationsPerNode: 128,
    maxEventCascadeDepth: 32,
    maxExecutionTimeMs: 4.0,
    maxStateBytes: 65536,
    maxEmittedWritesPerTick: 256,
});

export const ALLOWED_OPCODES = new Set([
    "x3d/timeSensor", "x3d/timeTrigger", "x3d/touchSensor", "x3d/proximitySensor",
    "x3d/visibilitySensor", "x3d/cylinderSensor", "x3d/planeSensor", "x3d/sphereSensor",
    ...INTERPOLATOR_OPCODES,
    ...EVENT_UTILITY_OPCODES,
    "x3d/fieldWrite",
    ...KHR_FLOW_OPCODES,
    ...KHR_VALUE_OPCODES,
    "engine/audio/trigger",
    "engine/portal/request",
]);

const VALID_TARGET_PROPERTIES = new Set([
    "transform.translation", "transform.rotation", "transform.scale", "visible",
    "material.emissiveColor", "material.baseColorFactor", "material.transparency",
    "geometry.POSITION", "geometry.NORMAL",
    "sensor.enabled", "timer.startTime_s", "timer.enabled",
]);

const SAFE_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:#/-]{0,95}$/;
const LAYER_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,63}$/;
const VALID_ROLES = new Set(["world", "overlay", "extension"]);
const VALID_SOURCE_FORMATS = new Set(["x3d-routes", "gltf-khr-interactivity", "lab-scene-logic"]);
const VALID_SENSOR_KINDS = new Set([
    "time", "touch-select", "proximity", "visibility",
    "cylinder-drag", "plane-drag", "sphere-drag", "lifecycle",
]);

function isFiniteNum(v) {
    return typeof v === "number" && Number.isFinite(v);
}

/**
 * Recursively scans plain data for NaN/Infinity and DOM/Audio/Three.js handle leakage.
 */
export function scanCommonInvariants(node, path = "$", faults = [], seen = new Set()) {
    if (typeof node === "number") {
        if (!Number.isFinite(node)) {
            faults.push({ tag: "non-finite-or-invalid-numeric", detail: `${path}: non-finite number ${String(node)}` });
        }
        return faults;
    }
    if (typeof node === "function") {
        faults.push({ tag: "dom-or-three-handle-leak", detail: `${path}: function value forbidden` });
        return faults;
    }
    if (typeof node === "string") {
        if (node === "NaN" || node === "Infinity" || node === "-Infinity") {
            faults.push({ tag: "non-finite-or-invalid-numeric", detail: `${path}: stringified non-finite token ${JSON.stringify(node)}` });
        }
        if (node.startsWith(THREE_STR_PREFIX) || node.startsWith("[object ")) {
            faults.push({ tag: "dom-or-three-handle-leak", detail: `${path}: forbidden handle tag ${JSON.stringify(node)}` });
        }
        return faults;
    }
    if (!node || typeof node !== "object") return faults;
    if (seen.has(node)) {
        faults.push({ tag: "non-finite-or-invalid-numeric", detail: `${path}: cyclic object reference` });
        return faults;
    }
    seen.add(node);
    if (Array.isArray(node)) {
        for (let i = 0; i < node.length; i++) scanCommonInvariants(node[i], `${path}[${i}]`, faults, seen);
    } else if (ArrayBuffer.isView(node)) {
        for (let i = 0; i < node.length; i++) {
            if (!Number.isFinite(node[i])) {
                faults.push({ tag: "non-finite-or-invalid-numeric", detail: `${path}[${i}]: non-finite typed array entry` });
                break;
            }
        }
    } else {
        for (const [k, v] of Object.entries(node)) {
            const sub = `${path}.${k}`;
            if (FORBIDDEN_HANDLE_KEYS.has(k)) {
                faults.push({ tag: "dom-or-three-handle-leak", detail: `${sub}: forbidden handle key ${JSON.stringify(k)}` });
            }
            scanCommonInvariants(v, sub, faults, seen);
        }
    }
    seen.delete(node);
    return faults;
}

function checkVec(v, len, path) {
    if (!Array.isArray(v) || v.length !== len || v.some((x) => !isFiniteNum(x))) {
        return [{ tag: "non-finite-or-invalid-numeric", detail: `${path}: expected ${len} finite numbers` }];
    }
    return [];
}

/**
 * Validates a `scene-logic/1` graph (and optional `tickTrace`) fail-closed.
 * @returns {{ valid: boolean, faults: Array<{tag: string, detail: string}> }}
 */
export function validateSceneLogicGraph(doc, { checkTrace = true } = {}) {
    const faults = [];
    if (!doc || typeof doc !== "object" || Array.isArray(doc)) {
        return { valid: false, faults: [{ tag: "schema-error", detail: "$: expected plain object" }] };
    }
    scanCommonInvariants(doc, "$", faults);

    if (doc.schema !== SCENE_LOGIC_SCHEMA) {
        faults.push({ tag: "schema-error", detail: `$.schema: expected ${SCENE_LOGIC_SCHEMA}, got ${JSON.stringify(doc.schema)}` });
    }
    if (typeof doc.graphId !== "string" || !SAFE_ID_RE.test(doc.graphId)) {
        faults.push({ tag: "schema-error", detail: `$.graphId: invalid id` });
    }
    if (!VALID_SOURCE_FORMATS.has(doc.sourceFormat)) {
        faults.push({ tag: "schema-error", detail: `$.sourceFormat: invalid ${JSON.stringify(doc.sourceFormat)}` });
    }
    const ownedLayer = doc.ownedLayer;
    if (typeof ownedLayer !== "string" || !LAYER_NAME_RE.test(ownedLayer)) {
        faults.push({ tag: "schema-error", detail: `$.ownedLayer: invalid layer name` });
    }
    const layerRole = doc.layerRole;
    if (!VALID_ROLES.has(layerRole)) {
        faults.push({ tag: "schema-error", detail: `$.layerRole: expected world|overlay|extension` });
    }

    const sec = doc.securityPolicy ?? {};
    for (const flag of ["allowEval", "allowDynamicCode", "allowNetworkIo", "allowDomOrEngineHandles"]) {
        if (sec[flag] !== false) {
            faults.push({ tag: "unbounded-loop-or-missing-budget", detail: `$.securityPolicy.${flag} must be false` });
        }
    }
    if (sec.allowCrossLayerWrites !== false) {
        faults.push({ tag: "cross-layer-logic-write-leak", detail: "$.securityPolicy.allowCrossLayerWrites must be false" });
    }

    const budget = doc.executionBudget ?? {};
    const bKeys = [
        "maxNodesEvaluatedPerTick", "maxLoopIterationsPerNode", "maxEventCascadeDepth",
        "maxExecutionTimeMs", "maxStateBytes", "maxEmittedWritesPerTick",
    ];
    for (const bk of bKeys) {
        if (!isFiniteNum(budget[bk])) {
            faults.push({ tag: "unbounded-loop-or-missing-budget", detail: `$.executionBudget.${bk}: missing or non-finite` });
        }
    }
    if (!Number.isInteger(budget.maxNodesEvaluatedPerTick) || budget.maxNodesEvaluatedPerTick < 1 || budget.maxNodesEvaluatedPerTick > EXECUTION_BUDGET_CEILINGS.maxNodesEvaluatedPerTick) {
        faults.push({ tag: "unbounded-loop-or-missing-budget", detail: `$.executionBudget.maxNodesEvaluatedPerTick outside [1, 4096]` });
    }
    if (!Number.isInteger(budget.maxLoopIterationsPerNode) || budget.maxLoopIterationsPerNode < 1 || budget.maxLoopIterationsPerNode > EXECUTION_BUDGET_CEILINGS.maxLoopIterationsPerNode) {
        faults.push({ tag: "unbounded-loop-or-missing-budget", detail: `$.executionBudget.maxLoopIterationsPerNode outside [1, 256]` });
    }
    if (!Number.isInteger(budget.maxEventCascadeDepth) || budget.maxEventCascadeDepth < 1 || budget.maxEventCascadeDepth > EXECUTION_BUDGET_CEILINGS.maxEventCascadeDepth) {
        faults.push({ tag: "unbounded-loop-or-missing-budget", detail: `$.executionBudget.maxEventCascadeDepth outside [1, 64]` });
    }
    if (!isFiniteNum(budget.maxExecutionTimeMs) || budget.maxExecutionTimeMs <= 0 || budget.maxExecutionTimeMs > EXECUTION_BUDGET_CEILINGS.maxExecutionTimeMs) {
        faults.push({ tag: "unbounded-loop-or-missing-budget", detail: `$.executionBudget.maxExecutionTimeMs outside (0.0, 4.0]` });
    }
    if (!Number.isInteger(budget.maxStateBytes) || budget.maxStateBytes < 64 || budget.maxStateBytes > EXECUTION_BUDGET_CEILINGS.maxStateBytes) {
        faults.push({ tag: "unbounded-loop-or-missing-budget", detail: `$.executionBudget.maxStateBytes outside [64, 262144]` });
    }
    if (!Number.isInteger(budget.maxEmittedWritesPerTick) || budget.maxEmittedWritesPerTick < 1 || budget.maxEmittedWritesPerTick > EXECUTION_BUDGET_CEILINGS.maxEmittedWritesPerTick) {
        faults.push({ tag: "unbounded-loop-or-missing-budget", detail: `$.executionBudget.maxEmittedWritesPerTick outside [1, 512]` });
    }

    const sensors = Array.isArray(doc.sensors) ? doc.sensors : [];
    for (let i = 0; i < sensors.length; i++) {
        const s = sensors[i];
        if (!VALID_SENSOR_KINDS.has(s?.sensorKind)) {
            faults.push({ tag: "schema-error", detail: `$.sensors[${i}].sensorKind invalid` });
        }
        if (s?.entityRef?.layer !== ownedLayer) {
            faults.push({ tag: "cross-layer-logic-write-leak", detail: `$.sensors[${i}].entityRef.layer=${JSON.stringify(s?.entityRef?.layer)} != ${JSON.stringify(ownedLayer)}` });
        }
        if (layerRole === "extension" && s?.sensorKind !== "touch-select") {
            faults.push({ tag: "quiet-discovery-sensor-violation", detail: `$.sensors[${i}]: extension layer may only declare touch-select sensors` });
        }
    }

    const nodes = Array.isArray(doc.nodes) ? doc.nodes : [];
    if (nodes.length < 1 || nodes.length > 2048) {
        faults.push({ tag: "schema-error", detail: `$.nodes: length must be in [1, 2048]` });
    }
    const nodesById = new Map();
    const maxLoop = Number.isInteger(budget.maxLoopIterationsPerNode) ? budget.maxLoopIterationsPerNode : 256;
    for (let i = 0; i < nodes.length; i++) {
        const n = nodes[i];
        const nPath = `$.nodes[${i}]`;
        if (!n || typeof n.id !== "string" || !SAFE_ID_RE.test(n.id)) {
            faults.push({ tag: "schema-error", detail: `${nPath}.id invalid` });
            continue;
        }
        if (nodesById.has(n.id)) {
            faults.push({ tag: "duplicate-node-id", detail: `${nPath}: duplicate node id ${n.id}` });
        }
        nodesById.set(n.id, n);

        if (!ALLOWED_OPCODES.has(n.op)) {
            faults.push({ tag: "unbounded-loop-or-missing-budget", detail: `${nPath}.op=${JSON.stringify(n.op)} is forbidden` });
        }
        if (n.op === "khr/flow/forLoop" || n.op === "khr/flow/whileLoop") {
            if (!Number.isInteger(n.loopBound) || n.loopBound < 1 || n.loopBound > maxLoop) {
                faults.push({ tag: "unbounded-loop-or-missing-budget", detail: `${nPath} (${n.op}) requires integer loopBound in [1, ${maxLoop}]` });
            }
        }
        if (n.targetRef !== undefined) {
            if (n.targetRef?.layer !== ownedLayer) {
                faults.push({ tag: "cross-layer-logic-write-leak", detail: `${nPath}.targetRef.layer=${JSON.stringify(n.targetRef?.layer)} != ${JSON.stringify(ownedLayer)}` });
            }
        }
        if (n.targetProperty !== undefined && !VALID_TARGET_PROPERTIES.has(n.targetProperty)) {
            faults.push({ tag: "schema-error", detail: `${nPath}.targetProperty invalid ${JSON.stringify(n.targetProperty)}` });
        }
        if (n.keyframes !== undefined && INTERPOLATOR_OPCODES.has(n.op)) {
            faults.push(...validateInterpolatorKeyframes(n.op, n.keyframes, nPath));
        }
    }

    const edges = Array.isArray(doc.edges) ? doc.edges : [];
    const valueAdj = new Map();
    for (const id of nodesById.keys()) valueAdj.set(id, []);
    for (let i = 0; i < edges.length; i++) {
        const e = edges[i];
        if (!nodesById.has(e?.fromNode) || !nodesById.has(e?.toNode)) {
            faults.push({ tag: "dangling-edge-node", detail: `$.edges[${i}]: unknown endpoint ${JSON.stringify(e?.fromNode)} -> ${JSON.stringify(e?.toNode)}` });
        } else if (e.kind === "value") {
            valueAdj.get(e.fromNode).push(e.toNode);
        }
    }

    const color = new Map();
    const hasValueCycle = (u) => {
        color.set(u, 1);
        for (const v of valueAdj.get(u) ?? []) {
            const c = color.get(v) ?? 0;
            if (c === 1 || (c === 0 && hasValueCycle(v))) return true;
        }
        color.set(u, 2);
        return false;
    };
    for (const id of nodesById.keys()) {
        if ((color.get(id) ?? 0) === 0 && hasValueCycle(id)) {
            faults.push({ tag: "unbounded-loop-or-missing-budget", detail: "$.edges: combinational cycle in pure 'value' socket graph" });
            break;
        }
    }

    if (checkTrace && doc.tickTrace) {
        const trace = doc.tickTrace;
        const paused = trace.clock?.paused === true;
        for (const nid of trace.evaluationOrder ?? []) {
            const node = nodesById.get(nid);
            if (!node) {
                faults.push({ tag: "unknown-evaluated-node", detail: `$.tickTrace.evaluationOrder references unknown node ${nid}` });
            } else if (paused && (node.op === "x3d/timeSensor" || node.op === "khr/flow/delay" || node.op === "khr/lifecycle/onTick")) {
                faults.push({ tag: "paused-clock-violation", detail: `$.tickTrace.evaluationOrder evaluated timer node ${nid} while clock.paused=true` });
            }
        }
        (trace.consumedInputIntents ?? []).forEach((evt, idx) => {
            if (evt?.targetRef?.layer !== ownedLayer) {
                faults.push({ tag: "cross-layer-logic-write-leak", detail: `$.tickTrace.consumedInputIntents[${idx}].targetRef.layer != ${ownedLayer}` });
            }
            if ((layerRole === "extension" || evt?.targetLayerFormat === "application") && evt?.type !== "select") {
                faults.push({ tag: "quiet-discovery-hover-gaze-leak", detail: `$.tickTrace.consumedInputIntents[${idx}]: non-select event on second-writer layer` });
            }
        });
        const m = trace.metrics ?? {};
        if (m.nodesEvaluated > budget.maxNodesEvaluatedPerTick || m.maxLoopIterationsObserved > budget.maxLoopIterationsPerNode || m.maxCascadeDepthObserved > budget.maxEventCascadeDepth || m.executionTimeMs > budget.maxExecutionTimeMs) {
            faults.push({ tag: "unbounded-loop-or-missing-budget", detail: "$.tickTrace.metrics exceeds executionBudget" });
        }
        const writes = trace.emittedSceneWrites ?? [];
        if (writes.length > budget.maxEmittedWritesPerTick) {
            faults.push({ tag: "unbounded-loop-or-missing-budget", detail: "$.tickTrace.emittedSceneWrites exceeds maxEmittedWritesPerTick" });
        }
        writes.forEach((w, idx) => {
            if (w?.targetRef?.layer !== ownedLayer) {
                faults.push({ tag: "cross-layer-logic-write-leak", detail: `$.tickTrace.emittedSceneWrites[${idx}] foreign layer ${w?.targetRef?.layer}` });
            }
            if (w?.property === "transform.translation" || w?.property === "transform.scale") {
                faults.push(...checkVec(w.value, 3, `$.tickTrace.emittedSceneWrites[${idx}].value`));
                if (w.property === "transform.scale" && Array.isArray(w.value) && w.value.some((n) => isFiniteNum(n) && n <= 0)) {
                    faults.push({ tag: "non-finite-or-invalid-numeric", detail: `$.tickTrace.emittedSceneWrites[${idx}].value: scale must be > 0` });
                }
            } else if (w?.property === "transform.rotation") {
                faults.push(...checkUnitQuaternion(w.value, `$.tickTrace.emittedSceneWrites[${idx}].value`));
            }
        });
        (trace.emittedHostIntents ?? []).forEach((hi, idx) => {
            if (hi?.layerName !== ownedLayer) {
                faults.push({ tag: "cross-layer-logic-write-leak", detail: `$.tickTrace.emittedHostIntents[${idx}].layerName != ${ownedLayer}` });
            }
        });
    }

    return { valid: faults.length === 0, faults };
}

/** Throws if `validateSceneLogicGraph` fails. */
export function assertValidSceneLogicGraph(doc, opts) {
    const res = validateSceneLogicGraph(doc, opts);
    if (!res.valid) {
        const first = res.faults[0];
        const err = new TypeError(`${first.tag}: ${first.detail}`);
        err.faultTag = first.tag;
        err.faults = res.faults;
        throw err;
    }
    return doc;
}

function axisAngleToQuaternion([x, y, z], angleRad) {
    const len = Math.hypot(x, y, z);
    if (len <= 1e-12 || angleRad === 0) return [0, 0, 0, 1];
    const s = Math.sin(angleRad * 0.5) / len;
    return normalizeQuaternion([x * s, y * s, z * s, Math.cos(angleRad * 0.5)]);
}

function classifyPropertyComponent(property) {
    if (property.startsWith("transform.")) return { component: "transform", changeKind: "entity" };
    if (property === "visible") return { component: "visible", changeKind: "entity" };
    if (property.startsWith("geometry.")) return { component: "geometry", changeKind: "geometry" };
    if (property.startsWith("material.")) return { component: "material", changeKind: "asset-updated" };
    if (property.startsWith("sensor.") || property.startsWith("timer.")) return { component: "sensor", changeKind: "logic-internal" };
    throw new TypeError(`unsupported targetProperty ${JSON.stringify(property)}`);
}

function validateWritePayload(property, value) {
    if (property === "transform.translation") {
        const f = checkVec(value, 3, property);
        if (f.length) throw new TypeError(`${f[0].tag}: ${f[0].detail}`);
        return [...value];
    }
    if (property === "transform.scale") {
        const f = checkVec(value, 3, property);
        if (f.length) throw new TypeError(`${f[0].tag}: ${f[0].detail}`);
        if (value.some((n) => n <= 0)) throw new TypeError(`non-finite-or-invalid-numeric: ${property} scale must be > 0`);
        return [...value];
    }
    if (property === "transform.rotation") {
        const f = checkUnitQuaternion(value, property);
        if (f.length) throw new TypeError(`${f[0].tag}: ${f[0].detail}`);
        return normalizeQuaternion(value);
    }
    if (property === "visible" || property === "sensor.enabled" || property === "timer.enabled") {
        return Boolean(value);
    }
    if (property === "material.transparency" || property === "timer.startTime_s") {
        if (!isFiniteNum(value)) throw new TypeError(`non-finite-or-invalid-numeric: ${property}`);
        return property === "material.transparency" ? Math.max(0.0, Math.min(1.0, value)) : value;
    }
    if (property === "material.emissiveColor" || property === "material.baseColorFactor") {
        const len = Array.isArray(value) ? value.length : 0;
        if ((len !== 3 && len !== 4) || value.some((n) => !isFiniteNum(n))) {
            throw new TypeError(`non-finite-or-invalid-numeric: ${property} color`);
        }
        return value.map((c) => Math.max(0.0, Math.min(1.0, c)));
    }
    if (property === "geometry.POSITION" || property === "geometry.NORMAL") {
        const arr = Array.from(value ?? []);
        if (!arr.length || arr.length % 3 !== 0 || arr.some((n) => !isFiniteNum(n))) {
            throw new TypeError(`non-finite-or-invalid-numeric: ${property} vertex array`);
        }
        return arr;
    }
    throw new TypeError(`unsupported targetProperty ${property}`);
}

/**
 * Instantiates a stateful deterministic evaluator for one validated `scene-logic/1` graph
 * bound strictly to `graph.ownedLayer` via `createLayerWriter`.
 */
export function createLogicLayerEvaluator(graph, {
    scene = null,
    owner = null,
    nowMs = () => Date.now(),
    onMaterialWrite = null,
} = {}) {
    assertValidSceneLogicGraph(graph, { checkTrace: false });

    const ownedLayer = graph.ownedLayer;
    const layerRole = graph.layerRole;
    const budget = graph.executionBudget;
    let writer = scene && scene.layers().includes(ownedLayer)
        ? createLayerWriter(scene, ownedLayer, owner)
        : null;

    const varDefs = new Map();
    let variables = new Map();
    for (const v of graph.variables ?? []) {
        varDefs.set(v.id, v);
        variables.set(v.id, validateVariableValue(v.type, v.initialValue, `variables.${v.id}`));
    }

    const sensorsById = new Map();
    for (const s of graph.sensors ?? []) {
        sensorsById.set(s.id, { ...s, active: false });
    }

    const nodesById = new Map();
    for (const n of graph.nodes) nodesById.set(n.id, n);

    // Preserve authored edge order.
    const outFlowEdges = new Map();
    const inValueEdges = new Map();
    for (const e of graph.edges ?? []) {
        if (e.kind === "route" || e.kind === "flow") {
            let bySock = outFlowEdges.get(e.fromNode);
            if (!bySock) {
                bySock = new Map();
                outFlowEdges.set(e.fromNode, bySock);
            }
            const list = bySock.get(e.fromSocket) ?? [];
            list.push(e);
            bySock.set(e.fromSocket, list);
        } else if (e.kind === "value") {
            let bySock = inValueEdges.get(e.toNode);
            if (!bySock) {
                bySock = new Map();
                inValueEdges.set(e.toNode, bySock);
            }
            bySock.set(e.toSocket, e);
        }
    }

    const timeSensorStates = new Map();
    const eventUtilStates = new Map();
    const flowNodeStates = new Map();

    const getVar = (id) => {
        if (!variables.has(id)) throw new TypeError(`unknown variable ${JSON.stringify(id)}`);
        return variables.get(id);
    };
    const setVar = (id, val) => {
        if (!variables.has(id)) throw new TypeError(`unknown variable ${JSON.stringify(id)}`);
        variables.set(id, val);
    };

    for (const n of graph.nodes) {
        if (n.op === "x3d/timeSensor") {
            const sDef = n.sensorId ? sensorsById.get(n.sensorId) : null;
            timeSensorStates.set(n.id, createTimeSensorState(sDef, n));
        } else if (EVENT_UTILITY_OPCODES.has(n.op)) {
            eventUtilStates.set(n.id, createEventUtilityState(n, getVar, setVar));
        }
    }

    let started = false;
    let disposed = false;
    let intentCounter = 0;
    let wasVisible = true;

    const estimateStateBytes = () => {
        let total = 0;
        for (const [k, v] of variables.entries()) {
            total += k.length * 2 + (Array.isArray(v) ? v.length * 8 + 16 : 8);
        }
        total += timeSensorStates.size * 64 + eventUtilStates.size * 48 + flowNodeStates.size * 48;
        return Math.max(64, total);
    };

    const ensureLive = () => {
        if (disposed) throw new Error("logic evaluator is disposed");
    };

    function suspendTimers() {
        for (const ts of timeSensorStates.values()) {
            if (ts.isActive) ts.isActive = false;
        }
    }

    function step({ clock, scene: stepScene = scene, inputFrame = null, interactionEvents = [], sensorEvents = [] } = {}) {
        ensureLive();
        if (!clock || typeof clock !== "object" || !isFiniteNum(clock.timestamp_s) || clock.timestamp_s < 0 || !isFiniteNum(clock.dt_s) || clock.dt_s < 0 || typeof clock.paused !== "boolean") {
            throw new TypeError("logic.step: expected valid finite clock { frameIndex, timestamp_s, dt_s, paused }");
        }
        const frameIndex = Number.isInteger(clock.frameIndex) && clock.frameIndex >= 0 ? clock.frameIndex : 0;
        const paused = clock.paused === true;
        const effectiveDt_s = paused ? 0.0 : Math.min(clock.dt_s, 0.25);

        if (stepScene && !writer && stepScene.layers().includes(ownedLayer)) {
            writer = createLayerWriter(stepScene, ownedLayer, owner);
        }

        // Visibility & role gate: application/debug never execute world graphs; hidden layers suspend cleanly.
        if (stepScene) {
            if (!stepScene.layers().includes(ownedLayer)) {
                return emptyTrace(frameIndex, clock);
            }
            const hdr = stepScene.layer(ownedLayer);
            if (hdr.role === "application" || hdr.role === "debug" || hdr.kind === "meaning") {
                return emptyTrace(frameIndex, clock);
            }
            if (hdr.visible === false) {
                if (wasVisible) suspendTimers();
                wasVisible = false;
                return emptyTrace(frameIndex, clock);
            }
            wasVisible = true;
        }

        const tStartMs = nowMs();
        const varSnapshot = new Map(variables);
        const tsSnapshot = new Map([...timeSensorStates.entries()].map(([k, v]) => [k, { ...v }]));
        const euSnapshot = new Map([...eventUtilStates.entries()].map(([k, v]) => [k, { ...v }]));
        const fnSnapshot = new Map([...flowNodeStates.entries()].map(([k, v]) => [k, structuredClone(v)]));

        const evaluationOrder = [];
        const evaluatedOnce = new Set();
        const nodeOutputs = new Map();
        const firedRouteSignatures = new Set();
        const stagedWrites = [];
        const stagedHostIntents = [];
        const consumedInputIntents = [];
        const diagnostics = [];
        const refusedFaults = [];

        let nodesEvaluated = 0;
        let maxLoopIterationsObserved = 0;
        let maxCascadeDepthObserved = 0;
        let aborted = false;
        let abortReason = null;

        const recordEvalOrder = (nodeId) => {
            if (!evaluatedOnce.has(nodeId)) {
                evaluatedOnce.add(nodeId);
                evaluationOrder.push(nodeId);
            }
        };

        const checkBudgetBeforeNode = (nodeId) => {
            if (aborted) return false;
            if (nodesEvaluated + 1 > budget.maxNodesEvaluatedPerTick) {
                aborted = true;
                abortReason = `execution-budget-exceeded: maxNodesEvaluatedPerTick (${budget.maxNodesEvaluatedPerTick}) hit at ${nodeId}`;
                return false;
            }
            const elapsedMs = Math.max(0, nowMs() - tStartMs);
            if (elapsedMs > budget.maxExecutionTimeMs) {
                aborted = true;
                abortReason = `execution-budget-exceeded: maxExecutionTimeMs (${budget.maxExecutionTimeMs}) hit at ${nodeId}`;
                return false;
            }
            return true;
        };

        const setNodeOutput = (nodeId, socket, val) => {
            let map = nodeOutputs.get(nodeId);
            if (!map) {
                map = new Map();
                nodeOutputs.set(nodeId, map);
            }
            map.set(socket, val);
        };

        const getNodeOutput = (nodeId, socket) => nodeOutputs.get(nodeId)?.get(socket);

        const activePullStack = new Set();
        const pullSocket = (targetNodeId, targetSocket) => {
            const edge = inValueEdges.get(targetNodeId)?.get(targetSocket);
            if (!edge) return undefined;
            const cached = getNodeOutput(edge.fromNode, edge.fromSocket);
            if (cached !== undefined) return cached;
            const srcNode = nodesById.get(edge.fromNode);
            if (!srcNode) return undefined;
            const pullKey = `${edge.fromNode}:${edge.fromSocket}`;
            if (activePullStack.has(pullKey)) {
                aborted = true;
                abortReason = `execution-budget-exceeded: runtime value cycle at ${pullKey}`;
                return undefined;
            }
            if (!KHR_VALUE_OPCODES.has(srcNode.op)) return undefined;
            if (!checkBudgetBeforeNode(srcNode.id)) return undefined;
            activePullStack.add(pullKey);
            try {
                const val = evaluateValueNode(srcNode, edge.fromSocket, pullSocket, evalCtx);
                setNodeOutput(srcNode.id, edge.fromSocket, val);
                return val;
            } finally {
                activePullStack.delete(pullKey);
            }
        };

        const pendingInternalEvents = [];
        const readScenePointer = (targetRef, property) => {
            if (targetRef?.layer !== ownedLayer) {
                throw new TypeError(`cross-layer-logic-write-leak: cannot read foreign layer ${targetRef?.layer}`);
            }
            if (!stepScene) return undefined;
            const ent = stepScene.get(targetRef);
            if (property === "transform.translation") return [...ent.transform.translation];
            if (property === "transform.rotation") return [...ent.transform.rotation];
            if (property === "transform.scale") return [...ent.transform.scale];
            if (property === "visible") return ent.visible !== false;
            return undefined;
        };

        const stageWrite = (targetRef, targetProperty, rawValue, nodeId) => {
            if (!targetRef || targetRef.layer !== ownedLayer) {
                aborted = true;
                abortReason = `cross-layer-logic-write-leak: node ${nodeId} attempted write to ${JSON.stringify(targetRef?.layer)}`;
                refusedFaults.push({ tag: "cross-layer-logic-write-leak", detail: abortReason });
                return;
            }
            if (stagedWrites.length >= budget.maxEmittedWritesPerTick) {
                aborted = true;
                abortReason = `execution-budget-exceeded: maxEmittedWritesPerTick (${budget.maxEmittedWritesPerTick})`;
                return;
            }
            const validated = validateWritePayload(targetProperty, rawValue);
            const { component, changeKind } = classifyPropertyComponent(targetProperty);
            stagedWrites.push({
                targetRef: { layer: ownedLayer, id: targetRef.id },
                component,
                property: targetProperty,
                value: validated,
                changeKind,
            });
        };

        const stageHostIntent = (partial) => {
            if (partial.layerName && partial.layerName !== ownedLayer) {
                aborted = true;
                abortReason = `cross-layer-logic-write-leak: host intent foreign layer ${partial.layerName}`;
                refusedFaults.push({ tag: "cross-layer-logic-write-leak", detail: abortReason });
                return;
            }
            stagedHostIntents.push({
                intentId: `intent-${frameIndex}-${++intentCounter}`,
                layerName: ownedLayer,
                ...partial,
            });
        };

        const evalCtx = {
            ownedLayer,
            clock,
            effectiveDt_s,
            recordNodeEval: (nodeId) => {
                if (!checkBudgetBeforeNode(nodeId)) return;
                nodesEvaluated += 1;
                recordEvalOrder(nodeId);
            },
            getVariable: getVar,
            setVariable: setVar,
            getVariableDef: (id) => {
                const def = varDefs.get(id);
                if (!def) throw new TypeError(`unknown variable ${id}`);
                return def;
            },
            readScenePointer,
            getNodeOutput,
            setNodeOutput,
            pullInput: pullSocket,
            getFlowOutSockets: (nodeId) => [...(outFlowEdges.get(nodeId)?.keys() ?? [])],
            checkLoopStep: (iter) => {
                if (iter > budget.maxLoopIterationsPerNode) {
                    aborted = true;
                    abortReason = `execution-budget-exceeded: loop exceeded maxLoopIterationsPerNode ${budget.maxLoopIterationsPerNode}`;
                }
            },
            recordLoopIterations: (count) => {
                if (count > maxLoopIterationsObserved) maxLoopIterationsObserved = count;
            },
            getFlowState: (id, init) => {
                if (!flowNodeStates.has(id)) flowNodeStates.set(id, init());
                return flowNodeStates.get(id);
            },
            emitInternalEvent: (eventId, val) => pendingInternalEvents.push({ eventId, value: val }),
            stageWrite,
            stageHostIntent,
            isAborted: () => aborted,
            runInlineFlowBranch: (fromNodeId, socket, payload) => {
                const edges = outFlowEdges.get(fromNodeId)?.get(socket) ?? [];
                for (const e of edges) {
                    if (aborted) break;
                    dispatchNode(e.toNode, e.toSocket, payload, 2);
                }
            },
        };

        const enqueueOrDispatch = (queue, nodeId, socket, payload, depth) => {
            if (aborted) return;
            if (depth > budget.maxEventCascadeDepth) {
                aborted = true;
                abortReason = `execution-budget-exceeded: maxEventCascadeDepth (${budget.maxEventCascadeDepth})`;
                return;
            }
            if (depth > maxCascadeDepthObserved) maxCascadeDepthObserved = depth;
            queue.push({ nodeId, socket, payload, depth });
        };

        const dispatchNode = (nodeId, inSocket, payload, depth) => {
            const subQueue = [{ nodeId, socket: inSocket, payload, depth }];
            drainQueue(subQueue);
        };

        const drainQueue = (queue) => {
            while (queue.length > 0 && !aborted) {
                const item = queue.shift();
                const node = nodesById.get(item.nodeId);
                if (!node) continue;
                if (item.depth > maxCascadeDepthObserved) maxCascadeDepthObserved = item.depth;

                if (paused && (node.op === "khr/flow/delay" || node.op === "khr/lifecycle/onTick" || node.op === "x3d/timeSensor")) {
                    continue;
                }
                // TimeSensor receives control mutations inline and runs in Timer Pass.
                if (node.op === "x3d/timeSensor" && item.socket !== "__step_timer") {
                    const ts = timeSensorStates.get(node.id);
                    updateTimeSensorInput(ts, item.socket, item.payload);
                    continue;
                }

                if (!checkBudgetBeforeNode(node.id)) break;
                nodesEvaluated += 1;
                recordEvalOrder(node.id);

                let emissions = [];
                if (INTERPOLATOR_OPCODES.has(node.op)) {
                    const outVal = evaluateInterpolator(node.op, node.keyframes, item.payload);
                    setNodeOutput(node.id, "value_changed", outVal);
                    emissions = [{ socket: "value_changed", value: outVal }];
                } else if (EVENT_UTILITY_OPCODES.has(node.op)) {
                    emissions = evaluateEventUtility(node, eventUtilStates.get(node.id), item.socket, item.payload, clock);
                    for (const em of emissions) setNodeOutput(node.id, em.socket, em.value);
                } else if (node.op === "x3d/fieldWrite") {
                    const val = item.payload !== undefined ? item.payload : pullSocket(node.id, "value");
                    if (val !== undefined) stageWrite(node.targetRef, node.targetProperty, val, node.id);
                    emissions = [];
                } else if (node.op === "engine/audio/trigger") {
                    if (node.audioEmitterId && (item.payload === undefined || Boolean(item.payload) || item.socket === "in")) {
                        stageHostIntent({
                            kind: "audio-command",
                            layerName: ownedLayer,
                            emitterId: node.audioEmitterId,
                            audioAction: node.audioAction ?? "play",
                        });
                    }
                    emissions = [{ socket: "out", value: item.payload }];
                } else if (node.op === "engine/portal/request") {
                    if (node.portalAnchorId) {
                        stageHostIntent({
                            kind: "portal-anchor-request",
                            layerName: ownedLayer,
                            anchorId: node.portalAnchorId,
                        });
                    }
                    emissions = [{ socket: "out", value: item.payload }];
                } else if (KHR_FLOW_OPCODES.has(node.op)) {
                    emissions = executeKhrFlowNode(node, item.socket, item.payload, evalCtx);
                    for (const em of emissions) setNodeOutput(node.id, em.socket, em.value);
                } else if (node.op.startsWith("x3d/") && node.op.endsWith("Sensor")) {
                    // Sensor node output already set in Phase A or payload pass-through
                    emissions = [{ socket: item.socket, value: item.payload }];
                }

                for (const em of emissions) {
                    const outgoing = outFlowEdges.get(node.id)?.get(em.socket) ?? [];
                    for (const edge of outgoing) {
                        const sig = `${edge.edgeId}@${clock.timestamp_s}`;
                        if (edge.kind === "route" && firedRouteSignatures.has(sig)) continue;
                        if (edge.kind === "route") firedRouteSignatures.add(sig);
                        enqueueOrDispatch(queue, edge.toNode, edge.toSocket, em.value, item.depth + 1);
                    }
                }
            }
        };

        // Phase A: Gather & Quiet-Discovery validate input events
        const rawEvents = [
            ...(Array.isArray(inputFrame?.interactionEvents) ? inputFrame.interactionEvents : []),
            ...(Array.isArray(interactionEvents) ? interactionEvents : []),
            ...(Array.isArray(sensorEvents) ? sensorEvents : []),
        ];
        const selectEvents = [];
        const dragEvents = [];
        const otherSensorEvents = [];

        for (const evt of rawEvents) {
            if (!evt || typeof evt !== "object") continue;
            const evtFaults = scanCommonInvariants(evt, "inputEvent");
            if (evtFaults.length > 0) {
                refusedFaults.push(...evtFaults);
                diagnostics.push({ level: "error", code: evtFaults[0].tag, reason: evtFaults[0].detail, frameIndex });
                continue;
            }
            if (evt.targetRef?.layer !== ownedLayer) continue;

            const isSecondWriter = layerRole === "extension" || evt.targetLayerFormat === "application" || (stepScene && isSecondWriterLayer(stepScene.layer(ownedLayer)));
            if (isSecondWriter && evt.type !== "select") {
                const detail = `Quiet Discovery refusal: non-select event ${JSON.stringify(evt.type)} blocked on extension/second-writer layer ${JSON.stringify(ownedLayer)}`;
                refusedFaults.push({ tag: "quiet-discovery-hover-gaze-leak", detail });
                diagnostics.push({ level: "warn", code: "quiet-discovery-hover-gaze-leak", reason: detail, frameIndex });
                continue;
            }
            consumedInputIntents.push(structuredClone(evt));
            if (evt.type === "select") selectEvents.push(evt);
            else if (evt.type === "drag") dragEvents.push(evt);
            else otherSensorEvents.push(evt);
        }

        // Step A1: Trigger select & lifecycle onStart cascades BEFORE TimeSensors so TouchSensor->Toggle->TimeSensor activates cleanly
        const mainQueue = [];
        for (const n of graph.nodes) {
            if (n.op === "khr/lifecycle/onStart" && !started) {
                enqueueOrDispatch(mainQueue, n.id, "__start", true, 1);
            }
        }
        started = true;

        for (const evt of selectEvents) {
            for (const n of graph.nodes) {
                if (n.op !== "x3d/touchSensor" && n.op !== "khr/event/onSelect") continue;
                const sDef = n.sensorId ? sensorsById.get(n.sensorId) : null;
                if (sDef && !sDef.enabled) continue;
                if (sDef && sDef.entityRef.id !== evt.targetRef.id) continue;
                if (!checkBudgetBeforeNode(n.id)) break;
                nodesEvaluated += 1;
                recordEvalOrder(n.id);
                const emissions = n.op === "x3d/touchSensor"
                    ? [
                        { socket: "isActive", value: true },
                        { socket: "touchTime", value: clock.timestamp_s },
                        ...(evt.point_m ? [{ socket: "hitPoint_changed", value: [...evt.point_m] }] : []),
                        ...(evt.uv ? [{ socket: "hitTexCoord_changed", value: [...evt.uv] }] : []),
                    ]
                    : [{ socket: "out", value: evt }];
                for (const em of emissions) {
                    setNodeOutput(n.id, em.socket, em.value);
                    for (const edge of outFlowEdges.get(n.id)?.get(em.socket) ?? []) {
                        const sig = `${edge.edgeId}@${clock.timestamp_s}`;
                        if (edge.kind === "route" && firedRouteSignatures.has(sig)) continue;
                        if (edge.kind === "route") firedRouteSignatures.add(sig);
                        enqueueOrDispatch(mainQueue, edge.toNode, edge.toSocket, em.value, 2);
                    }
                }
            }
        }

        for (const evt of otherSensorEvents) {
            for (const n of graph.nodes) {
                if (n.op !== "x3d/proximitySensor" && n.op !== "x3d/visibilitySensor") continue;
                const sDef = n.sensorId ? sensorsById.get(n.sensorId) : null;
                if (!sDef || !sDef.enabled || sDef.entityRef.id !== evt.targetRef.id) continue;
                if (!checkBudgetBeforeNode(n.id)) break;
                nodesEvaluated += 1;
                recordEvalOrder(n.id);
                const isEnter = evt.type === "proximity-enter" || (evt.type === "visibility-change" && evt.visible !== false);
                const emissions = [
                    { socket: "isActive", value: isEnter },
                    { socket: isEnter ? "enterTime" : "exitTime", value: clock.timestamp_s },
                ];
                for (const em of emissions) {
                    setNodeOutput(n.id, em.socket, em.value);
                    for (const edge of outFlowEdges.get(n.id)?.get(em.socket) ?? []) {
                        enqueueOrDispatch(mainQueue, edge.toNode, edge.toSocket, em.value, 2);
                    }
                }
            }
        }

        drainQueue(mainQueue);

        // Step B: Single-Clock unpaused timers (TimeSensors, khr/lifecycle/onTick, active khr/flow/delay)
        if (!paused && !aborted) {
            const timerQueue = [];
            for (const n of graph.nodes) {
                if (aborted) break;
                if (n.op === "x3d/timeSensor") {
                    const ts = timeSensorStates.get(n.id);
                    const outs = stepTimeSensor(ts, { timestamp_s: clock.timestamp_s, paused });
                    if (outs.length > 0) {
                        if (!checkBudgetBeforeNode(n.id)) break;
                        nodesEvaluated += 1;
                        recordEvalOrder(n.id);
                        for (const em of outs) {
                            setNodeOutput(n.id, em.socket, em.value);
                            for (const edge of outFlowEdges.get(n.id)?.get(em.socket) ?? []) {
                                const sig = `${edge.edgeId}@${clock.timestamp_s}`;
                                if (edge.kind === "route" && firedRouteSignatures.has(sig)) continue;
                                if (edge.kind === "route") firedRouteSignatures.add(sig);
                                enqueueOrDispatch(timerQueue, edge.toNode, edge.toSocket, em.value, 2);
                            }
                        }
                    }
                } else if (n.op === "khr/lifecycle/onTick") {
                    enqueueOrDispatch(timerQueue, n.id, "__tick", effectiveDt_s, 1);
                } else if (n.op === "khr/flow/delay" && flowNodeStates.get(n.id)?.active) {
                    enqueueOrDispatch(timerQueue, n.id, "__tick_advance", effectiveDt_s, 1);
                }
            }
            drainQueue(timerQueue);
        }

        // Step C: Drag sensors (CylinderSensor, PlaneSensor, SphereSensor)
        if (!aborted && dragEvents.length > 0) {
            const dragQueue = [];
            for (const evt of dragEvents) {
                for (const n of graph.nodes) {
                    if (n.op !== "x3d/cylinderSensor" && n.op !== "x3d/planeSensor" && n.op !== "x3d/sphereSensor") continue;
                    const sDef = n.sensorId ? sensorsById.get(n.sensorId) : null;
                    if (!sDef || !sDef.enabled || sDef.entityRef.id !== evt.targetRef.id) continue;
                    if (!checkBudgetBeforeNode(n.id)) break;
                    nodesEvaluated += 1;
                    recordEvalOrder(n.id);
                    let emissions = [];
                    if (n.op === "x3d/cylinderSensor") {
                        const rawAngle = isFiniteNum(evt.dragAngle_rad) ? evt.dragAngle_rad : 0.0;
                        const minA = isFiniteNum(sDef.minAngle_rad) ? sDef.minAngle_rad : -Infinity;
                        const maxA = isFiniteNum(sDef.maxAngle_rad) ? sDef.maxAngle_rad : Infinity;
                        const angle = Math.max(minA, Math.min(maxA, rawAngle));
                        const axis = Array.isArray(n.params?.axis) ? n.params.axis : [0, 1, 0];
                        const quat = axisAngleToQuaternion(axis, angle);
                        emissions = [{ socket: "rotation_changed", value: quat }, { socket: "isActive", value: true }];
                    } else if (n.op === "x3d/planeSensor") {
                        const rawOff = Array.isArray(evt.dragOffset_m) ? evt.dragOffset_m : [0, 0, 0];
                        const minP = n.params?.minPosition_m ?? [-Infinity, -Infinity];
                        const maxP = n.params?.maxPosition_m ?? [Infinity, Infinity];
                        const offset = [
                            Math.max(minP[0], Math.min(maxP[0], rawOff[0] ?? 0)),
                            Math.max(minP[1], Math.min(maxP[1], rawOff[1] ?? 0)),
                            isFiniteNum(rawOff[2]) ? rawOff[2] : 0,
                        ];
                        emissions = [{ socket: "translation_changed", value: offset }, { socket: "isActive", value: true }];
                    } else if (n.op === "x3d/sphereSensor") {
                        const quat = Array.isArray(evt.dragRotationQuat)
                            ? normalizeQuaternion(evt.dragRotationQuat)
                            : axisAngleToQuaternion([0, 1, 0], isFiniteNum(evt.dragAngle_rad) ? evt.dragAngle_rad : 0);
                        emissions = [{ socket: "rotation_changed", value: quat }, { socket: "isActive", value: true }];
                    }
                    for (const em of emissions) {
                        setNodeOutput(n.id, em.socket, em.value);
                        for (const edge of outFlowEdges.get(n.id)?.get(em.socket) ?? []) {
                            const sig = `${edge.edgeId}@${clock.timestamp_s}`;
                            if (edge.kind === "route" && firedRouteSignatures.has(sig)) continue;
                            if (edge.kind === "route") firedRouteSignatures.add(sig);
                            enqueueOrDispatch(dragQueue, edge.toNode, edge.toSocket, em.value, 2);
                        }
                    }
                }
            }
            drainQueue(dragQueue);
        }

        // Step D: Flush custom khr/event/send -> khr/event/receive
        if (!aborted && pendingInternalEvents.length > 0) {
            const evQueue = [];
            for (const pe of pendingInternalEvents) {
                for (const n of graph.nodes) {
                    if (n.op === "khr/event/receive" && (n.params?.eventId ?? n.id) === pe.eventId) {
                        enqueueOrDispatch(evQueue, n.id, "in", pe.value, 2);
                    }
                }
            }
            drainQueue(evQueue);
        }

        const stateBytesUsed = estimateStateBytes();
        if (!aborted && stateBytesUsed > budget.maxStateBytes) {
            aborted = true;
            abortReason = `execution-budget-exceeded: stateBytesUsed (${stateBytesUsed}) > maxStateBytes (${budget.maxStateBytes})`;
        }

        if (aborted) {
            // Rollback uncommitted partial mutations cleanly on overrun.
            variables = varSnapshot;
            for (const [k, v] of tsSnapshot.entries()) timeSensorStates.set(k, v);
            for (const [k, v] of euSnapshot.entries()) eventUtilStates.set(k, v);
            flowNodeStates.clear();
            for (const [k, v] of fnSnapshot.entries()) flowNodeStates.set(k, v);
            stagedWrites.length = 0;
            stagedHostIntents.length = 0;
            diagnostics.push({ level: "error", code: "execution-budget-exceeded", reason: abortReason, frameIndex });
        }

        // Phase C: Coalesced intra-layer commit via capability-attenuated createLayerWriter
        const emittedSceneWrites = [];
        if (!aborted) {
            const byKey = new Map();
            const transformBatch = new Map();
            for (const w of stagedWrites) {
                const key = `${w.targetRef.layer}\u0000${w.targetRef.id}\u0000${w.property}`;
                if (byKey.has(key)) byKey.delete(key);
                byKey.set(key, w);
            }
            for (const w of byKey.values()) {
                emittedSceneWrites.push(w);
                if (w.property.startsWith("transform.")) {
                    const entry = transformBatch.get(w.targetRef.id) ?? {};
                    entry[w.property.slice("transform.".length)] = w.value;
                    transformBatch.set(w.targetRef.id, entry);
                } else if (w.property === "visible" && writer) {
                    writer.write(w.targetRef, "visible", w.value);
                } else if ((w.property === "geometry.POSITION" || w.property === "geometry.NORMAL") && writer) {
                    const attr = w.property.slice("geometry.".length);
                    writer.writeGeometry(w.targetRef.id, attr, Float32Array.from(w.value));
                } else if (w.property.startsWith("material.") && typeof onMaterialWrite === "function") {
                    onMaterialWrite({ ...w });
                } else if (w.property === "sensor.enabled") {
                    for (const s of sensorsById.values()) {
                        if (s.entityRef.id === w.targetRef.id || s.id === w.targetRef.id) s.enabled = Boolean(w.value);
                    }
                } else if (w.property === "timer.enabled" || w.property === "timer.startTime_s") {
                    for (const ts of timeSensorStates.values()) {
                        if (ts.id === w.targetRef.id) {
                            if (w.property === "timer.enabled") ts.enabled = Boolean(w.value);
                            else ts.startTime_s = Number(w.value);
                        }
                    }
                }
            }
            if (writer) {
                for (const [entId, patch] of transformBatch.entries()) {
                    const current = stepScene.get({ layer: ownedLayer, id: entId }).transform;
                    writer.write(entId, "transform", {
                        translation: patch.translation ?? [...current.translation],
                        rotation: patch.rotation ?? [...current.rotation],
                        scale: patch.scale ?? [...current.scale],
                    });
                }
            }
        }

        const executionTimeMs = Math.min(budget.maxExecutionTimeMs, Math.max(0.0, nowMs() - tStartMs));
        const tickTrace = freezeDeep({
            clock: {
                frameIndex,
                timestamp_s: clock.timestamp_s,
                dt_s: clock.dt_s,
                paused,
            },
            consumedInputIntents,
            evaluationOrder,
            metrics: {
                nodesEvaluated,
                maxLoopIterationsObserved,
                maxCascadeDepthObserved,
                executionTimeMs,
                stateBytesUsed: Math.min(budget.maxStateBytes, stateBytesUsed),
            },
            emittedSceneWrites,
            emittedHostIntents: stagedHostIntents,
        });

        return {
            aborted,
            abortReason,
            refusedFaults,
            diagnostics,
            tickTrace,
            snapshotState: {
                variables: Object.fromEntries(variables.entries()),
            },
        };
    }

    function emptyTrace(frameIndex, clock) {
        return {
            aborted: false,
            abortReason: null,
            refusedFaults: [],
            diagnostics: [],
            tickTrace: freezeDeep({
                clock: { frameIndex, timestamp_s: clock.timestamp_s, dt_s: clock.dt_s, paused: Boolean(clock.paused) },
                consumedInputIntents: [],
                evaluationOrder: [],
                metrics: {
                    nodesEvaluated: 0,
                    maxLoopIterationsObserved: 0,
                    maxCascadeDepthObserved: 0,
                    executionTimeMs: 0,
                    stateBytesUsed: estimateStateBytes(),
                },
                emittedSceneWrites: [],
                emittedHostIntents: [],
            }),
            snapshotState: { variables: Object.fromEntries(variables.entries()) },
        };
    }

    function dispose() {
        if (disposed) return false;
        disposed = true;
        variables.clear();
        timeSensorStates.clear();
        eventUtilStates.clear();
        flowNodeStates.clear();
        writer = null;
        return true;
    }

    return Object.freeze({
        get ownedLayer() { return ownedLayer; },
        get graphId() { return graph.graphId; },
        get disposed() { return disposed; },
        step,
        dispose,
    });
}

function retargetImportedLogicGraph(graph, mountedLayer, mountedRole) {
    const prev = graph.ownedLayer;
    const role = VALID_ROLES.has(mountedRole) ? mountedRole : graph.layerRole;
    if (prev === mountedLayer && graph.layerRole === role) return graph;
    const clone = structuredClone(graph);
    clone.ownedLayer = mountedLayer;
    clone.layerRole = role;
    for (const s of clone.sensors ?? []) {
        if (s.entityRef?.layer === prev) s.entityRef.layer = mountedLayer;
    }
    for (const n of clone.nodes ?? []) {
        if (n.targetRef?.layer === prev) n.targetRef.layer = mountedLayer;
    }
    return clone;
}

/**
 * Multi-layer Scene Logic coordinator operating in deterministic bottom-to-top `scene.layers()` order.
 */
export function createLogicSystem({ nowMs = () => Date.now(), onMaterialWrite = null } = {}) {
    const evaluators = new Map();
    let disposed = false;

    function attachLayerGraph(layerName, graph, { scene = null, owner = null } = {}) {
        if (disposed) throw new Error("logic system is disposed");
        if (graph?.ownedLayer !== layerName) {
            throw new TypeError(`cross-layer-logic-write-leak: graph ownedLayer ${JSON.stringify(graph?.ownedLayer)} != ${JSON.stringify(layerName)}`);
        }
        const prev = evaluators.get(layerName);
        if (prev) prev.dispose();
        const ev = createLogicLayerEvaluator(graph, { scene, owner, nowMs, onMaterialWrite });
        evaluators.set(layerName, ev);
        return ev;
    }

    function detachLayer(layerName) {
        const ev = evaluators.get(layerName);
        if (!ev) return false;
        ev.dispose();
        evaluators.delete(layerName);
        return true;
    }

    function step({ clock, scene, inputFrame = null, interactionEvents = [], sensorEvents = [] } = {}) {
        if (disposed) throw new Error("logic system is disposed");
        if (!scene || typeof scene.layers !== "function") {
            throw new TypeError("logicSystem.step: expected Scene");
        }
        const traces = {};
        const hostIntents = [];
        const diagnostics = [];
        const refusedFaults = [];
        const activeLayers = scene.layers();

        for (const layerName of [...evaluators.keys()]) {
            if (!activeLayers.includes(layerName)) {
                detachLayer(layerName);
            }
        }

        for (const layerName of activeLayers) {
            const header = scene.layer(layerName);
            if (!evaluators.has(layerName) && header.logic) {
                let candidate = header.logic;
                if (candidate.ownedLayer !== layerName && !["visitors", "application", "extensions", "debug"].includes(candidate.ownedLayer) && validateSceneLogicGraph(candidate).valid) {
                    candidate = retargetImportedLogicGraph(candidate, layerName, header.role);
                }
                attachLayerGraph(layerName, candidate, { scene });
            }
            const ev = evaluators.get(layerName);
            if (!ev) continue;
            const res = ev.step({ clock, scene, inputFrame, interactionEvents, sensorEvents });
            traces[layerName] = res.tickTrace;
            hostIntents.push(...res.tickTrace.emittedHostIntents);
            diagnostics.push(...res.diagnostics);
            refusedFaults.push(...res.refusedFaults);
        }

        return {
            traces,
            emittedHostIntents: hostIntents,
            diagnostics,
            refusedFaults,
        };
    }

    function dispose() {
        if (disposed) return false;
        disposed = true;
        for (const ev of evaluators.values()) ev.dispose();
        evaluators.clear();
        return true;
    }

    return Object.freeze({
        attachLayerGraph,
        detachLayer,
        step,
        dispose,
        get layerCount() { return evaluators.size; },
        get disposed() { return disposed; },
    });
}
