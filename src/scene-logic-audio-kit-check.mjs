// Runtime & Conformance Kit verification for M5 Scene Logic (scene-logic/1) and Spatial Audio (scene-audio/1).
// Covers:
//   - All 5 positive conformance fixtures + 6 negative refusal fixtures + NaN/Infinity/cycle probes
//   - Live Scene Execution: X3D TimeSensor enabled=false at t=0, PumpHouse routes & CylinderSensor, all 6 interpolators,
//     all 7 EventUtilities, same-timestamp ROUTE loop suppression, glTF KHR_interactivity forLoop/pointer/branch,
//     clock.paused=true suppression, Quiet Discovery extension select-only isolation, mid-tick budget overrun rollback,
//     cross-layer write refusal
//   - Interaction Sensors (touch, visibility, cylinder-drag, plane-drag, sphere-drag) + Quiet Discovery gate
//   - X3D (.x3d PumpHouse/BooleanToggle/CylinderSensor + Script refusal) & glTF (KHR_interactivity/KHR_audio_emitter) lowering
//   - Spatial Audio Slot (Web Audio HRTF w/ mock AudioContext + Null/BLE adapter): SRI/CAS admission, PCM tier caps,
//     pre-gesture queue + expiry/sync-to-clock unlock, hidden layer mute, pause/resume/removeLayer, 20x dispose 0-leak
//   - Planted behavioral faults verifying 0 missed faults.
// The evaluator's time budget is a safety limit in real milliseconds. Every evaluator here gets a clock that stands still, so
// a busy machine cannot abort a tick; the budget itself is checked with a clock that runs too fast.

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(HERE, "..");
const ENGINE = join(ROOT, "runtime/scene-core/public");
const KIT_DIR = join(HERE, "fixtures/scene-logic-audio");
const X3D_OUTSIDE_DIR = join(HERE, "fixtures/asset-admission-kit/x3d-outside");

const { createScene } = await import(`${ENGINE}/scene/scene.mjs`);
const { createSensors, normalizeSensorInteractionEvent } = await import(`${ENGINE}/interaction/sensors.mjs`);
const { x3dImporter } = await import(`${ENGINE}/import/x3d/to-scene.mjs`);
const { gltfImporter } = await import(`${ENGINE}/import/gltf/to-scene.mjs`);
const { lowerGltfInteractivity } = await import(`${ENGINE}/import/gltf/lower-extensions.mjs`);
const { computeDigestSRI, sriToBase64UrlPrefix } = await import(`${ENGINE}/assets/cas-store.mjs`);
const {
    validateSceneLogicGraph,
    assertValidSceneLogicGraph,
    createLogicLayerEvaluator,
    createLogicSystem,
    evaluateInterpolator,
} = await import(`${ENGINE}/logic/index.mjs`);
const {
    validateSceneAudioDoc,
    TIER_PCM_BUDGET_BYTES,
} = await import(`${ENGINE}/audio/audio-slot.mjs`);
const { createNullAudioSlot } = await import(`${ENGINE}/audio/null-audio.mjs`);
const { createWebAudioHrtfSlot } = await import(`${ENGINE}/audio/web-audio-hrtf.mjs`);

const STILL = () => 0;
/** A clock that moves `ms` on every reading. */
const runningClock = (ms) => { let now = 0; return () => (now += ms); };

function near(actual, expected, eps = 1e-5, label = "vec") {
    assert.equal(actual.length, expected.length, `${label}: length mismatch`);
    for (let i = 0; i < expected.length; i++) {
        assert.ok(Math.abs(actual[i] - expected[i]) <= eps, `${label}[${i}]: ${actual[i]} != ${expected[i]}`);
    }
}

function makeMockAudioContextFactory() {
    const state = {
        currentTime: 0.0,
        state: "suspended",
        ramps: [],
        createdSources: [],
        disconnectedCount: 0,
        closedCount: 0,
    };
    const makeParam = (name, init = 0) => ({
        value: init,
        linearRampToValueAtTime(val, endTime) {
            this.value = val;
            state.ramps.push({ name, val, endTime });
        },
    });
    const makeNode = (kind) => ({
        kind,
        gain: makeParam(`${kind}.gain`, 1),
        threshold: makeParam(`${kind}.threshold`, -1),
        ratio: { value: 12 },
        positionX: makeParam(`${kind}.px`), positionY: makeParam(`${kind}.py`), positionZ: makeParam(`${kind}.pz`),
        orientationX: makeParam(`${kind}.ox`), orientationY: makeParam(`${kind}.oy`), orientationZ: makeParam(`${kind}.oz`),
        panningModel: "HRTF",
        distanceModel: "inverse",
        refDistance: 1,
        maxDistance: 100,
        rolloffFactor: 1,
        coneInnerAngle: 360,
        coneOuterAngle: 360,
        coneOuterGain: 0,
        playbackRate: { value: 1 },
        loop: false,
        buffer: null,
        connected: [],
        stopped: false,
        connect(dest) { this.connected.push(dest); return dest; },
        disconnect() { this.connected.length = 0; state.disconnectedCount += 1; },
        start(when, offset) { this.startedAt = { when, offset }; },
        stop() { this.stopped = true; },
    });
    const factory = () => ({
        get currentTime() { return state.currentTime; },
        get state() { return state.state; },
        destination: { kind: "destination" },
        listener: {
            positionX: makeParam("listener.px"), positionY: makeParam("listener.py"), positionZ: makeParam("listener.pz"),
            forwardX: makeParam("listener.fx"), forwardY: makeParam("listener.fy"), forwardZ: makeParam("listener.fz", -1),
            upX: makeParam("listener.ux"), upY: makeParam("listener.uy", 1), upZ: makeParam("listener.uz"),
        },
        createDynamicsCompressor() { return makeNode("compressor"); },
        createGain() { return makeNode("gain"); },
        createPanner() { return makeNode("panner"); },
        createBuffer(ch, frames, sr) { return { numberOfChannels: ch, length: frames, sampleRate: sr }; },
        createBufferSource() {
            const n = makeNode("source");
            state.createdSources.push(n);
            return n;
        },
        async suspend() { state.state = "suspended"; },
        async resume() { state.state = "running"; },
        close() { state.state = "closed"; state.closedCount += 1; },
    });
    return { factory, state };
}

function makeWorldLayerBase(name, role, entities = [], extra = {}) {
    return {
        schema: "scene-layer/0",
        name,
        role,
        kind: "content",
        visible: true,
        placement: { translation: [0, 0, 0], rotation: [0, 0, 0, 1], scale: [1, 1, 1] },
        source: { format: role === "extension" || role === "application" ? "application" : "lab-scene", header: {} },
        info: null,
        navigation: null,
        environment: role === "extension" || role === "application" ? null : { background: null, color: null, intensity: null, image: null },
        entities,
        assets: { geometries: {}, materials: {}, textures: {}, images: {} },
        report: { translated: {}, kept: [], skipped: [], refused: [], diagnostics: [] },
        ...extra,
    };
}

function makeEntity(id, components = {}, extras = {}) {
    return {
        id,
        name: id,
        parent: null,
        transform: { translation: [0, 0, 0], rotation: [0, 0, 0, 1], scale: [1, 1, 1] },
        components,
        source: { path: id, type: "node", instance: id },
        extras,
    };
}

const results = [];
let passed = 0;
async function check(name, fn) {
    await fn();
    passed += 1;
    results.push({ check: name, ok: true });
}

// 1. Positive & Negative conformance fixtures + probes
await check("fixtures-5-positive-and-6-negative-plus-probes", async () => {
    const posLogic = [
        "fixture-logic-x3d-pumphouse-routes.json",
        "fixture-logic-gltf-khr-interactivity-door.json",
        "fixture-logic-paused-clock-and-extension-isolation.json",
    ];
    for (const file of posLogic) {
        const doc = JSON.parse(readFileSync(join(KIT_DIR, file), "utf8"));
        const res = validateSceneLogicGraph(doc);
        assert.equal(res.valid, true, `${file} failed JS validation: ${JSON.stringify(res.faults)}`);
    }
    const posAudio = [
        "fixture-audio-spatial-hrtf-and-buses.json",
        "fixture-audio-autoplay-gesture-unlock-and-dispose.json",
    ];
    for (const file of posAudio) {
        const doc = JSON.parse(readFileSync(join(KIT_DIR, file), "utf8"));
        const res = validateSceneAudioDoc(doc);
        assert.equal(res.valid, true, `${file} failed JS audio validation: ${JSON.stringify(res.faults)}`);
    }

    const negLogic = [
        ["bad-logic-cross-layer-write-leak.json", "cross-layer-logic-write-leak"],
        ["bad-logic-unbounded-loop-missing-budget.json", "unbounded-loop-or-missing-budget"],
        ["bad-logic-dom-and-three-handle-leak.json", "dom-or-three-handle-leak"],
    ];
    for (const [file, tag] of negLogic) {
        const doc = JSON.parse(readFileSync(join(KIT_DIR, file), "utf8"));
        const res = validateSceneLogicGraph(doc);
        assert.equal(res.valid, false, `${file} should be rejected`);
        assert.ok(res.faults.some((f) => f.tag === tag), `${file}: missing fault ${tag}, got ${JSON.stringify(res.faults)}`);
    }

    const negAudio = [
        ["bad-audio-autoplay-bypass-without-gesture.json", "autoplay-bypass-without-gesture"],
        ["bad-audio-non-finite-transform-and-gain.json", "non-finite-or-invalid-numeric"],
        ["bad-audio-unadmitted-url-and-dispose-leak.json", "unadmitted-audio-or-dispose-leak"],
    ];
    for (const [file, tag] of negAudio) {
        const doc = JSON.parse(readFileSync(join(KIT_DIR, file), "utf8"));
        const res = validateSceneAudioDoc(doc);
        assert.equal(res.valid, false, `${file} should be rejected`);
        assert.ok(res.faults.some((f) => f.tag === tag), `${file}: missing fault ${tag}`);
    }

    // In-memory IEEE-754 NaN / Infinity / cycle probes
    const pump = JSON.parse(readFileSync(join(KIT_DIR, "fixture-logic-x3d-pumphouse-routes.json"), "utf8"));
    const nanProbe = structuredClone(pump);
    nanProbe.tickTrace.emittedSceneWrites[0].value[1] = Number.NaN;
    assert.ok(validateSceneLogicGraph(nanProbe).faults.some((f) => f.tag === "non-finite-or-invalid-numeric"));

    const cycleProbe = structuredClone(pump);
    cycleProbe.nodes.push({ id: "val-a", op: "khr/math/float" }, { id: "val-b", op: "khr/math/float" });
    cycleProbe.edges.push(
        { edgeId: "vc1", kind: "value", fromNode: "val-a", fromSocket: "value", toNode: "val-b", toSocket: "a" },
        { edgeId: "vc2", kind: "value", fromNode: "val-b", fromSocket: "value", toNode: "val-a", toSocket: "a" },
    );
    assert.equal(validateSceneLogicGraph(cycleProbe, { checkTrace: false }).valid, false);
});

// 2. Runtime execution: TimeSensor t=0 disabled=false, PumpHouse fixture live execution
await check("runtime-x3d-timesensor-and-pumphouse-live-mutation", async () => {
    const scene = createScene();
    const pumpGraph = JSON.parse(readFileSync(join(KIT_DIR, "fixture-logic-x3d-pumphouse-routes.json"), "utf8"));

    // Verify disabled TimeSensor at t=0 emits ZERO initial fraction_changed
    const disabledClockGraph = {
        schema: "scene-logic/1",
        graphId: "disabled-t0",
        sourceFormat: "x3d-routes",
        ownedLayer: "world",
        layerRole: "world",
        externalSchemaRefs: ["scene/0", "scene-layers/1"],
        securityPolicy: { allowEval: false, allowDynamicCode: false, allowNetworkIo: false, allowCrossLayerWrites: false, allowDomOrEngineHandles: false },
        executionBudget: pumpGraph.executionBudget,
        variables: [],
        sensors: [{ id: "ts0", entityRef: { layer: "world", id: "ts0" }, sensorKind: "time", enabled: false, cycleInterval_s: 2.0, loop: true, startTime_s: 0.0, stopTime_s: 0.0 }],
        nodes: [
            { id: "nt", op: "x3d/timeSensor", sensorId: "ts0" },
            { id: "np", op: "x3d/positionInterpolator", keyframes: { keys: [0, 1], values: [[0, 0, 0], [0, 5, 0]] } },
            { id: "nw", op: "x3d/fieldWrite", targetRef: { layer: "world", id: "DEF:PistonRod" }, targetProperty: "transform.translation" },
        ],
        edges: [
            { edgeId: "e1", kind: "route", fromNode: "nt", fromSocket: "fraction_changed", toNode: "np", toSocket: "set_fraction" },
            { edgeId: "e2", kind: "route", fromNode: "np", fromSocket: "value_changed", toNode: "nw", toSocket: "value" },
        ],
        tickTrace: pumpGraph.tickTrace,
    };

    const worldLayer = makeWorldLayerBase("world", "world", [
        makeEntity("DEF:PumpTouch", { sensor: { type: "touch", enabled: true } }),
        makeEntity("DEF:ValveCylinder", { sensor: { type: "cylinder-drag", enabled: true, minAngle: -1.57, maxAngle: 1.57 } }),
        makeEntity("DEF:PistonRod"),
        makeEntity("DEF:RockerArm"),
        makeEntity("DEF:ValveWheel"),
    ]);
    worldLayer.assets.geometries["geom-bellows-dyn"] = {
        type: "mesh",
        dynamic: true,
        attributes: {
            POSITION: new Float32Array([0, 0, 0, 1, 0, 0, 0.5, 0.8, 0]),
            NORMAL: new Float32Array([0, 0, 1, 0, 0, 1, 0, 0, 1]),
        },
        indices: new Uint16Array([0, 1, 2]),
    };
    scene.addLayer(worldLayer, { name: "world", role: "world" });

    const disEval = createLogicLayerEvaluator(disabledClockGraph, { scene, nowMs: STILL });
    const t0Res = disEval.step({ clock: { frameIndex: 0, timestamp_s: 0.0, dt_s: 0.016, paused: false } });
    assert.equal(t0Res.tickTrace.evaluationOrder.length, 0, "disabled TimeSensor at t=0 emitted outputs");
    assert.equal(t0Res.tickTrace.emittedSceneWrites.length, 0);
    disEval.dispose();

    // Live PumpHouse evaluation at t=4.5
    const ev = createLogicLayerEvaluator(pumpGraph, { scene, nowMs: STILL });
    const stepOut = ev.step({
        clock: pumpGraph.tickTrace.clock,
        interactionEvents: pumpGraph.tickTrace.consumedInputIntents,
    });
    assert.equal(stepOut.aborted, false);
    assert.deepEqual(stepOut.tickTrace.evaluationOrder, pumpGraph.tickTrace.evaluationOrder);
    assert.equal(stepOut.tickTrace.metrics.nodesEvaluated, 12);
    near(scene.get({ layer: "world", id: "DEF:PistonRod" }).transform.translation, [0, 1.5, 0], 1e-6, "PistonRod");
    near(scene.get({ layer: "world", id: "DEF:RockerArm" }).transform.rotation, [0, 0, 0.1950903, 0.9807853], 1e-5, "RockerArm");
    near(scene.get({ layer: "world", id: "DEF:ValveWheel" }).transform.rotation, [0, 0.258819, 0, 0.9659258], 1e-5, "ValveWheel");
    near(Array.from(scene.asset("world", "geometries", "geom-bellows-dyn").attributes.POSITION), [0, 0.025, 0, 1, 0.025, 0, 0.5, 0.8375, 0], 1e-5, "Bellows");
    assert.equal(stepOut.snapshotState.variables.pumpEnabled, true);
    assert.equal(stepOut.tickTrace.emittedHostIntents.length, 1);
    assert.equal(stepOut.tickTrace.emittedHostIntents[0].emitterId, "emit-pump-chug");
    ev.dispose();
});

/** One tick of the door graph on `nowMs`, on its own evaluator. */
function stepDoor(nowMs, doorGraph, scene) {
    const evaluator = createLogicLayerEvaluator({ ...structuredClone(doorGraph), graphId: "timed-door" }, { scene, nowMs });
    try {
        return evaluator.step({ clock: { frameIndex: 312, timestamp_s: 5.6, dt_s: 0.016, paused: false }, interactionEvents: doorGraph.tickTrace.consumedInputIntents });
    } finally {
        evaluator.dispose();
    }
}

// 3. Runtime: KHR_interactivity door puzzle, paused clock + Quiet Discovery, all 6 interps + 7 utils + budget overrun
await check("runtime-khr-door-paused-extension-budget-and-utilities", async () => {
    const scene = createScene();
    const doorGraph = JSON.parse(readFileSync(join(KIT_DIR, "fixture-logic-gltf-khr-interactivity-door.json"), "utf8"));
    // Provide authored emissiveColor parameter on pointer/set for live execution check
    const ledNode = doorGraph.nodes.find((n) => n.id === "khr-ptr-led-color");
    ledNode.params = { value: [0.1, 0.9, 0.25] };

    const overlayLayer = makeWorldLayerBase("props-gltf", "overlay", [
        makeEntity("nodes/2", { sensor: { type: "touch", enabled: true } }),
        makeEntity("nodes/4"),
    ]);
    scene.addLayer(overlayLayer, { name: "props-gltf", role: "overlay" });

    const extGraph = JSON.parse(readFileSync(join(KIT_DIR, "fixture-logic-paused-clock-and-extension-isolation.json"), "utf8"));
    const extShowNode = extGraph.nodes.find((n) => n.id === "ext-show-card");
    extShowNode.params = { value: true };
    const extLayer = makeWorldLayerBase("extensions", "extension", [
        makeEntity("ue-glance:bakery#0", { sensor: { type: "select", enabled: true } }),
        makeEntity("ue-card:bakery#0"),
    ]);
    extLayer.entities[1].visible = false;
    scene.addLayer(extLayer, { name: "extensions", role: "extension" });

    const matWrites = [];
    const sys = createLogicSystem({ nowMs: STILL, onMaterialWrite: (w) => matWrites.push(w) });
    sys.attachLayerGraph("props-gltf", doorGraph, { scene });
    sys.attachLayerGraph("extensions", extGraph, { scene });

    // Door puzzle live step + paused extension step (sending forbidden hover AND allowed select)
    const doorRes = sys.step({
        clock: doorGraph.tickTrace.clock,
        scene,
        interactionEvents: [
            ...doorGraph.tickTrace.consumedInputIntents,
            { eventId: "bad-hover", type: "hover", targetRef: { layer: "extensions", id: "ue-glance:bakery#0" }, targetLayerFormat: "application", triggerGesture: "pointer-hover" },
        ],
    });
    assert.equal(doorRes.traces["props-gltf"].metrics.nodesEvaluated, 14);
    assert.equal(doorRes.traces["props-gltf"].metrics.maxLoopIterationsObserved, 4);
    near(scene.get({ layer: "props-gltf", id: "nodes/4" }).transform.translation, [1.35, 0, 0], 1e-6, "doorPos");
    assert.equal(matWrites.length, 1);
    near(matWrites[0].value, [0.1, 0.9, 0.25], 1e-6, "ledEmissive");
    assert.equal(doorRes.emittedHostIntents.length, 2);
    assert.ok(doorRes.refusedFaults.some((f) => f.tag === "quiet-discovery-hover-gaze-leak"));

    // Paused extension select works, delay node never fires
    const extPausedRes = sys.step({
        clock: extGraph.tickTrace.clock,
        scene,
        interactionEvents: extGraph.tickTrace.consumedInputIntents,
    });
    assert.ok(!extPausedRes.traces.extensions.evaluationOrder.includes("ext-paused-delay"));
    assert.equal(scene.get({ layer: "extensions", id: "ue-card:bakery#0" }).visible, true);

    // Budget overrun mid-tick abort must roll back uncommitted mutations cleanly
    const overGraph = structuredClone(doorGraph);
    overGraph.graphId = "over-budget-door";
    overGraph.ownedLayer = "props-gltf";
    overGraph.executionBudget.maxNodesEvaluatedPerTick = 5;
    overGraph.nodes.find((n) => n.id === "khr-bolt-loop").loopBound = 20;
    const overEval = createLogicLayerEvaluator(overGraph, { scene, nowMs: STILL });
    // First reset node 4 translation to verify rollback preserves prior state
    const beforePos = [...scene.get({ layer: "props-gltf", id: "nodes/4" }).transform.translation];
    const abortRes = overEval.step({ clock: { frameIndex: 311, timestamp_s: 5.5, dt_s: 0.016, paused: false }, interactionEvents: doorGraph.tickTrace.consumedInputIntents });
    assert.equal(abortRes.aborted, true, "expected mid-tick budget overrun abort");
    assert.equal(abortRes.tickTrace.emittedSceneWrites.length, 0);
    assert.ok(abortRes.diagnostics.some((d) => d.code === "execution-budget-exceeded"));
    near(scene.get({ layer: "props-gltf", id: "nodes/4" }).transform.translation, beforePos, 1e-6, "rollbackPreserved");
    overEval.dispose();

    // The time budget: the same graph on a clock that reaches the limit mid-tick aborts for that reason and writes nothing.
    const slowRes = stepDoor(runningClock(doorGraph.executionBudget.maxExecutionTimeMs / 4), doorGraph, scene);
    assert.equal(slowRes.aborted, true, "expected a time budget abort");
    assert.equal(slowRes.tickTrace.emittedSceneWrites.length, 0);
    assert.ok(slowRes.diagnostics.some((d) => d.code === "execution-budget-exceeded"));
    assert.ok(slowRes.tickTrace.metrics.nodesEvaluated > 0 && slowRes.tickTrace.metrics.nodesEvaluated < 14, "the abort comes mid-tick");
    near(scene.get({ layer: "props-gltf", id: "nodes/4" }).transform.translation, beforePos, 1e-6, "timeRollbackPreserved");

    // Verify all 6 interpolators (including Scalar, Color, Normal unit-norm)
    assert.ok(Math.abs(evaluateInterpolator("x3d/scalarInterpolator", { keys: [0, 1], values: [2, 10] }, 0.25) - 4) < 1e-9);
    near(evaluateInterpolator("x3d/colorInterpolator", { keys: [0, 1], values: [[0, 0, 0], [1, 0.5, 0]] }, 0.5), [0.5, 0.25, 0]);
    const normOut = evaluateInterpolator("x3d/normalInterpolator", { keys: [0, 1], values: [[0, 1, 0], [1, 0, 0]] }, 0.5);
    assert.ok(Math.abs(Math.hypot(...normOut) - 1.0) < 1e-6, "NormalInterpolator output must stay unit-length");

    // Cross-layer attach guard
    const crossBad = structuredClone(doorGraph);
    crossBad.nodes[0].targetRef = { layer: "visitors", id: "v0" };
    assert.throws(() => createLogicLayerEvaluator(crossBad, { scene }), /cross-layer-logic-write-leak/);

    // Verify all 7 EventUtilities + same-timestamp loop suppression
    const utilGraph = {
        schema: "scene-logic/1",
        graphId: "utils-and-route-loop",
        sourceFormat: "x3d-routes",
        ownedLayer: "props-gltf",
        layerRole: "overlay",
        externalSchemaRefs: ["scene/0", "scene-layers/1"],
        securityPolicy: { allowEval: false, allowDynamicCode: false, allowNetworkIo: false, allowCrossLayerWrites: false, allowDomOrEngineHandles: false },
        executionBudget: { maxNodesEvaluatedPerTick: 64, maxLoopIterationsPerNode: 16, maxEventCascadeDepth: 16, maxExecutionTimeMs: 4.0, maxStateBytes: 8192, maxEmittedWritesPerTick: 16 },
        variables: [],
        sensors: [{ id: "s-u", entityRef: { layer: "props-gltf", id: "nodes/2" }, sensorKind: "touch-select", enabled: true }],
        nodes: [
            { id: "u-touch", op: "x3d/touchSensor", sensorId: "s-u" },
            { id: "u-filter", op: "x3d/booleanFilter" },
            { id: "u-btrig", op: "x3d/booleanTrigger" },
            { id: "u-itrig", op: "x3d/integerTrigger", params: { integerKey: 7 } },
            { id: "u-ttrig", op: "x3d/timeTrigger" },
            { id: "u-iseq", op: "x3d/integerSequencer", keyframes: { keys: [0, 0.5, 1], values: [10, 20, 30] } },
            { id: "u-bseq", op: "x3d/booleanSequencer", keyframes: { keys: [0, 1], values: [true, false] } },
            { id: "u-loopback", op: "x3d/booleanToggle", params: { toggle: false } },
        ],
        edges: [
            { edgeId: "e-f", kind: "route", fromNode: "u-touch", fromSocket: "isActive", toNode: "u-filter", toSocket: "set_boolean" },
            { edgeId: "e-bt", kind: "route", fromNode: "u-touch", fromSocket: "touchTime", toNode: "u-btrig", toSocket: "set_triggerTime" },
            { edgeId: "e-it", kind: "route", fromNode: "u-filter", fromSocket: "inputTrue", toNode: "u-itrig", toSocket: "set_boolean" },
            { edgeId: "e-tt", kind: "route", fromNode: "u-btrig", fromSocket: "triggerTrue", toNode: "u-ttrig", toSocket: "set_boolean" },
            { edgeId: "e-is", kind: "route", fromNode: "u-filter", fromSocket: "inputTrue", toNode: "u-iseq", toSocket: "next" },
            { edgeId: "e-bs", kind: "route", fromNode: "u-filter", fromSocket: "inputTrue", toNode: "u-bseq", toSocket: "next" },
            { edgeId: "e-lb1", kind: "route", fromNode: "u-filter", fromSocket: "inputTrue", toNode: "u-loopback", toSocket: "set_boolean" },
            { edgeId: "e-lb2", kind: "route", fromNode: "u-loopback", fromSocket: "toggle_changed", toNode: "u-filter", toSocket: "set_boolean" },
        ],
        tickTrace: doorGraph.tickTrace,
    };
    const uEval = createLogicLayerEvaluator(utilGraph, { scene, nowMs: STILL });
    const uRes = uEval.step({
        clock: { frameIndex: 1, timestamp_s: 1.0, dt_s: 0.016, paused: false },
        interactionEvents: [{ eventId: "ev-u", type: "select", targetRef: { layer: "props-gltf", id: "nodes/2" }, targetLayerFormat: "gltf", triggerGesture: "click" }],
    });
    assert.equal(uRes.aborted, false, "same-timestamp ROUTE cycle did not suppress cleanly");
    uEval.dispose();
    sys.dispose();
});

// 4. Sensors + X3D/glTF Importer Lowering
await check("sensors-touch-visibility-drag-and-x3d-gltf-lowering", async () => {
    const scene = createScene();
    const touchWorld = readFileSync(join(X3D_OUTSIDE_DIR, "TouchSensorPumpHouse.x3d"), "utf8");
    const cylWorld = readFileSync(join(X3D_OUTSIDE_DIR, "CylinderSensorPumpHouse.x3d"), "utf8");
    const toggleWorld = readFileSync(join(X3D_OUTSIDE_DIR, "BooleanToggleExample.x3d"), "utf8");

    for (const [label, xmlText] of [["TouchPumpHouse", touchWorld], ["CylPumpHouse", cylWorld], ["BooleanToggle", toggleWorld]]) {
        const { layer } = await x3dImporter.import({ uri: `${label}.x3d`, text: xmlText }, { mode: "report", options: { name: label } });
        assert.ok(layer.logic && layer.logic.schema === "scene-logic/1", `${label}: missing lowered layer.logic`);
        const valRes = validateSceneLogicGraph(layer.logic);
        assert.equal(valRes.valid, true, `${label}: lowered logic invalid: ${JSON.stringify(valRes.faults)}`);
    }

    // Mount CylinderSensorPumpHouse and run logicSystem + createSensors together!
    const { layer: cylLayer } = await x3dImporter.import({ uri: "CylinderSensorPumpHouse.x3d", text: cylWorld }, { mode: "report", options: { name: "world" } });
    scene.addLayer(cylLayer, { name: "world", role: "world" });
    const sensors = createSensors(scene, { layer: "world" });
    const stepSensorOut = sensors.step({
        time: 1.0,
        position: [0, 0, 5],
        dragInputs: [{ type: "drag", targetRef: { layer: "world", id: "DEF:Mover" }, dragAngle_rad: 1.2 }],
    });
    const rotEv = stepSensorOut.events.find((e) => e.field === "rotation_changed");
    assert.ok(rotEv, "CylinderSensor failed to emit clamped rotation_changed");
    // Mover maxAngle is 0.3 rad -> cos(0.15) ~ 0.98877
    assert.ok(Math.abs(rotEv.dragAngle_rad - 0.3) < 1e-6, `CylinderSensor did not clamp to maxAngle 0.3: ${rotEv.dragAngle_rad}`);
    sensors.dispose();

    // Verify all 5 interactive sensor types (touch, visibility, cylinder-drag, plane-drag, sphere-drag)
    const sensScene = createScene();
    sensScene.addLayer(makeWorldLayerBase("world", "world", [
        makeEntity("s-touch", { sensor: { type: "touch", enabled: true } }),
        makeEntity("s-vis", { sensor: { type: "visibility", enabled: true, center: [0, 0, 0], size: [2, 2, 2] } }),
        makeEntity("s-plane", { sensor: { type: "plane-drag", enabled: true, minPosition: [-1, -1], maxPosition: [1, 1] } }),
        makeEntity("s-sphere", { sensor: { type: "sphere-drag", enabled: true } }),
    ]), { name: "world", role: "world" });
    const allSens = createSensors(sensScene, { layer: "world" });
    const sensOut = allSens.step({
        time: 2.0,
        position: [0, 0, 3],
        visibleEntities: new Set(["s-vis"]),
        interactionEvents: [
            { type: "select", targetRef: { layer: "world", id: "s-touch" }, point_m: [0, 0, 0], uv: [0.5, 0.5] },
            { type: "drag", targetRef: { layer: "world", id: "s-plane" }, dragOffset_m: [3.5, -2.5, 0] },
            { type: "drag", targetRef: { layer: "world", id: "s-sphere" }, dragRotationQuat: [0, 0, 2, 2] },
        ],
    });
    assert.ok(sensOut.events.some((e) => e.nodeId === "s-touch" && e.field === "touchTime" && e.value === 2.0));
    assert.ok(sensOut.events.some((e) => e.nodeId === "s-vis" && e.field === "enterTime" && e.value === 2.0));
    const planeEv = sensOut.events.find((e) => e.nodeId === "s-plane" && e.field === "translation_changed");
    assert.ok(planeEv);
    near(planeEv.value, [1, -1, 0], 1e-6, "PlaneSensor clamped");
    const sphereEv = sensOut.events.find((e) => e.nodeId === "s-sphere" && e.field === "rotation_changed");
    assert.ok(sphereEv && Math.abs(Math.hypot(...sphereEv.value) - 1.0) < 1e-6, "SphereSensor normalized unit quaternion");
    allSens.dispose();

    // Run lowered logic on CylinderSensorPumpHouse -> moves DEF:Handle rotation!
    const logicSys = createLogicSystem({ nowMs: STILL });
    logicSys.step({
        clock: { frameIndex: 1, timestamp_s: 1.0, dt_s: 0.016, paused: false },
        scene,
        interactionEvents: [{ eventId: "d1", type: "drag", targetRef: { layer: "world", id: "DEF:Mover" }, targetLayerFormat: "x3d-xml", triggerGesture: "pointer-drag", dragAngle_rad: 0.25 }],
    });
    const handleRot = scene.get({ layer: "world", id: "DEF:Handle" }).transform.rotation;
    assert.ok(Math.abs(handleRot[1] - Math.sin(0.125)) < 1e-5, `lowered X3D ROUTE did not rotate DEF:Handle: ${JSON.stringify(handleRot)}`);
    logicSys.dispose();

    // Script node refusal per X3D R1.6
    const scriptXml = `<X3D profile='Immersive' version='3.3'><Scene><Script DEF='Bad'><field name='x' type='SFBool' accessType='inputOnly'/></Script></Scene></X3D>`;
    await assert.rejects(() => x3dImporter.import({ uri: "script.x3d", text: scriptXml }, { mode: "strict" }), /refused: .*Script/);
    const { report: scriptReport } = await x3dImporter.import({ uri: "script.x3d", text: scriptXml }, { mode: "report" });
    assert.ok(scriptReport.refused.some((r) => r.type === "Script"));

    // Quiet Discovery normalization check on extension layer
    scene.addLayer(makeWorldLayerBase("extensions", "extension", [makeEntity("ext-card", { sensor: { type: "select", enabled: true } })]), { name: "extensions", role: "extension" });
    assert.throws(() => normalizeSensorInteractionEvent(scene, "extensions", { type: "hover", targetRef: { layer: "extensions", id: "ext-card" } }), /quiet-discovery-hover-gaze-leak/);

    // glTF KHR_interactivity + KHR_audio_emitter lowering
    const oggMock = new Uint8Array([0x4f, 0x67, 0x67, 0x53, 1, 2, 3, 4]);
    const bin = new Uint8Array([...oggMock]);
    const gltfDoc = {
        asset: { version: "2.0" },
        extensionsUsed: ["KHR_interactivity", "KHR_audio_emitter"],
        extensionsRequired: ["KHR_interactivity"],
        buffers: [{ byteLength: bin.byteLength }],
        bufferViews: [{ buffer: 0, byteOffset: 0, byteLength: oggMock.byteLength }],
        scenes: [{ nodes: [0, 1] }],
        nodes: [
            { name: "Btn", extensions: { KHR_audio_emitter: { emitter: 0 } } },
            { name: "SlidingDoor", translation: [0, 0, 0] },
        ],
        extensions: {
            KHR_interactivity: {
                graphs: [{
                    variables: [{ id: "doorPos", type: "vec3", value: [2.0, 0.0, 0.0], mutable: false }],
                    nodes: [
                        { id: "n0", op: "event/onSelect", configuration: { nodeIndex: 0 }, flows: { out: { node: 1, socket: "in" } } },
                        { id: "n1", op: "flow/forLoop", configuration: { loopBound: 2 }, flows: { loopBody: { node: 2, socket: "in" }, completed: { node: 3, socket: "in" } } },
                        { id: "n2", op: "audio/trigger", configuration: { emitterId: "DoorBeep", action: "play" } },
                        { id: "n3", op: "pointer/set", configuration: { pointer: "/nodes/1/translation" }, values: { value: { node: 4, socket: "value" } } },
                        { id: "n4", op: "variable/get", configuration: { variable: 0 } },
                    ],
                }],
            },
            KHR_audio_emitter: {
                sources: [{ name: "BeepSrc", bufferView: 0, mimeType: "audio/ogg", gain: 0.8 }],
                emitters: [{ name: "DoorBeep", type: "positional", gain: 0.9, sources: [0], positional: { refDistance: 1, maxDistance: 15, rolloffFactor: 1 } }],
            },
        },
    };
    const gltfBytes = new TextEncoder().encode(JSON.stringify(gltfDoc));
    const binUri = `data:application/octet-stream;base64,${Buffer.from(bin).toString("base64")}`;
    gltfDoc.buffers[0].uri = binUri;
    const { layer: gltfLayer } = await gltfImporter.import(
        { uri: "interactive-door.gltf", text: JSON.stringify(gltfDoc) },
        { mode: "report", options: { name: "props" } },
    );
    assert.ok(gltfLayer.logic && validateSceneLogicGraph(gltfLayer.logic).valid);
    assert.ok(gltfLayer.audio && gltfLayer.audio.admittedBuffers[0].digestSRI.startsWith("sha256-"));

    const gScene = createScene();
    gScene.addLayer(gltfLayer, { name: "props", role: "overlay" });
    const gSys = createLogicSystem({ nowMs: STILL });
    gSys.step({
        clock: { frameIndex: 1, timestamp_s: 0.5, dt_s: 0.016, paused: false },
        scene: gScene,
        interactionEvents: [{ eventId: "gs1", type: "select", targetRef: { layer: "props", id: "nodes/0" }, targetLayerFormat: "gltf", triggerGesture: "click" }],
    });
    near(gScene.get({ layer: "props", id: "nodes/1" }).transform.translation, [2, 0, 0]);
    gSys.dispose();

    // Unbounded glTF loop rejected cleanly at import time
    const badGltf = structuredClone(gltfDoc);
    badGltf.extensions.KHR_interactivity.graphs[0].nodes[1].configuration = {};
    await assert.rejects(() => gltfImporter.import({ uri: "bad-loop.gltf", text: JSON.stringify(badGltf) }, { mode: "report" }), /unbounded-loop-or-missing-budget/);
});

/**
 * A glTF graph in the Khronos form (types, declarations, typed literals): selecting node 0 moves node 1 to `yes` when the
 * comparison `op` of `a` and `b` holds, or else to `no`. `lower` is the importer's lowering step.
 */
function comparedMove(lower, op, a, b) {
    const graph = lower({ graphs: [{
        types: [{ signature: "float" }, { signature: "float3" }, { signature: "bool" }],
        declarations: [{ op: "event/onSelect" }, { op }, { op: "math/select" }, { op: "pointer/set" }],
        variables: [],
        nodes: [
            { declaration: 0, configuration: { nodeIndex: 0 }, flows: { out: { node: 3, socket: "in" } } },
            { declaration: 1, values: { a, b } },
            { declaration: 2, values: { condition: { node: 1, socket: "value" }, a: { type: 1, value: [1, 0, 0] }, b: { type: 1, value: [0, 0, 1] } } },
            { declaration: 3, configuration: { pointer: { value: ["/nodes/1/translation"] } }, values: { value: { node: 2, socket: "value" } } },
        ],
    }] }, { layerName: "props" });
    assertValidSceneLogicGraph(graph);
    const scene = createScene();
    scene.addLayer(makeWorldLayerBase("props", "overlay", [makeEntity("nodes/0", { sensor: { type: "touch", enabled: true } }), makeEntity("nodes/1")]), { name: "props", role: "overlay" });
    const evaluator = createLogicLayerEvaluator(graph, { scene, nowMs: STILL });
    try {
        evaluator.step({ clock: { frameIndex: 1, timestamp_s: 0.5, dt_s: 0.016, paused: false },
            interactionEvents: [{ eventId: "c1", type: "select", targetRef: { layer: "props", id: "nodes/0" }, targetLayerFormat: "gltf", triggerGesture: "click" }] });
    } finally {
        evaluator.dispose();
    }
    const [x, , z] = scene.get({ layer: "props", id: "nodes/1" }).transform.translation;
    assert.equal(x + z, 1, "the graph moved the node");
    return x === 1;
}
const plain = (value) => ({ value });

await check("khronos-comparison-names", () => {
    for (const [op, below, same, above] of [["math/eq", false, true, false], ["math/lt", true, false, false], ["math/le", true, true, false], ["math/gt", false, false, true], ["math/ge", false, true, true]]) {
        assert.deepEqual([1, 2, 3].map((a) => comparedMove(lowerGltfInteractivity, op, plain(a), plain(2))), [below, same, above], op);
    }
    assert.throws(() => comparedMove(lowerGltfInteractivity, "math/unknown", plain(1), plain(1)), /forbidden or unknown opcode/);
});

const typed = (type, ...value) => ({ type, value });
await check("typed-literals", () => {
    assert.equal(comparedMove(lowerGltfInteractivity, "math/eq", typed(0, 1), typed(0, 1)), true, "equal typed numbers take the equal branch");
    assert.equal(comparedMove(lowerGltfInteractivity, "math/eq", typed(0, 1), typed(0, 2)), false);
    assert.equal(comparedMove(lowerGltfInteractivity, "math/lt", typed(0, 1), typed(0, 2)), true);
    assert.equal(comparedMove(lowerGltfInteractivity, "math/eq", typed(2, false), typed(2, false)), true, "typed booleans");
    assert.equal(comparedMove(lowerGltfInteractivity, "math/eq", typed(1, 1, 2, 3), typed(1, 1, 2, 3)), true, "equal vectors");
    assert.equal(comparedMove(lowerGltfInteractivity, "math/eq", typed(1, 1, 2, 3), typed(1, 1, 2, 4)), false, "different vectors");
    assert.throws(() => comparedMove(lowerGltfInteractivity, "math/eq", typed(0, 1, 2), typed(0, 1)), /a float literal has 2 values, not 1/);
    const { variables } = lowerGltfInteractivity({ graphs: [{ types: [{ signature: "int" }, { signature: "float3" }], variables: [{ type: 0, value: [4] }, { type: 1, value: [1, 2, 3] }], nodes: [{ op: "event/onSelect" }] }] });
    assert.deepEqual(variables.map((x) => x.initialValue), [4, [1, 2, 3]], "typed variables");
});

// 5. Spatial Audio Slot (Web Audio HRTF w/ mock AudioContext + Null/BLE + 20x dispose leak check)
await check("spatial-audio-hrtf-autoplay-pcm-cap-mute-and-20x-dispose", async () => {
    const audioBytes = new Uint8Array([0x4f, 0x67, 0x67, 0x53, 10, 20, 30, 40]);
    const digestSRI = await computeDigestSRI(audioBytes, "SHA-256");
    const casStoreKey = `${sriToBase64UrlPrefix(digestSRI)}.opus`;

    const { factory, state: ctxState } = makeMockAudioContextFactory();
    const slot = createWebAudioHrtfSlot({
        audioContextFactory: factory,
        sessionId: "m5-audio-test",
        deviceTier: "mobile",
        viewLadderRung: "3d-twin",
    });

    const scene = createScene();
    scene.addLayer(makeWorldLayerBase("world", "world", [makeEntity("DEF:PumpHouse")]), { name: "world", role: "world" });
    scene.addLayer(makeWorldLayerBase("props-gltf", "overlay", [makeEntity("nodes/4")]), { name: "props-gltf", role: "overlay" });
    slot.attachScene(scene);

    // Reject un-admitted URL or tampered SRI or decompression bomb (>16 MiB mobile PCM)
    await assert.rejects(() => slot.admitBuffer({ bufferId: "b-bad", layerName: "world", admissionSchemaRef: "asset-admission/1", casStoreKey, digestSRI }, "https://evil.example/a.ogg"), /unadmitted-audio-or-dispose-leak/);
    await assert.rejects(() => slot.admitBuffer({ bufferId: "b-sri", layerName: "world", admissionSchemaRef: "asset-admission/1", casStoreKey, digestSRI: "sha256-AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=" }, audioBytes), /sri-digest-mismatch/);
    await assert.rejects(() => slot.admitBuffer({
        bufferId: "b-bomb", layerName: "world", admissionSchemaRef: "asset-admission/1",
        casStoreKey, digestSRI, mimeType: "audio/opus", sampleRate_hz: 48000, channels: 2, duration_s: 120.0,
        decodedPcmBytes: TIER_PCM_BUDGET_BYTES.mobile + 1024,
    }, audioBytes), /decompression-tier-cap-exceeded/);

    // Valid buffer admission
    await slot.admitBuffer({
        bufferId: "buf-wind", layerName: "world", admissionSchemaRef: "asset-admission/1",
        casStoreKey, digestSRI, mimeType: "audio/opus", sampleRate_hz: 48000, channels: 1, duration_s: 10.0, decodedPcmBytes: 1920000,
    }, audioBytes);
    await slot.admitBuffer({
        bufferId: "buf-sfx", layerName: "props-gltf", admissionSchemaRef: "asset-admission/1",
        casStoreKey, digestSRI, mimeType: "audio/opus", sampleRate_hz: 48000, channels: 1, duration_s: 1.0, decodedPcmBytes: 192000,
    }, audioBytes);

    slot.registerEmitter({
        emitterId: "emit-wind", layerName: "world", entityRef: { layer: "world", id: "DEF:PumpHouse" },
        bus: "ambient", emitterType: "positional", sourceKind: "admitted-buffer", bufferId: "buf-wind",
        gain: 0.7, pitchRate: 1.0, loop: true,
        spatialConfig: { panningModel: "HRTF", distanceModel: "inverse", refDistance_m: 1.0, maxDistance_m: 30.0, rolloffFactor: 1.0, coneInnerAngle_rad: 1.5, coneOuterAngle_rad: 3.1, coneOuterGain: 0.3 },
    });
    slot.registerEmitter({
        emitterId: "emit-chime", layerName: "props-gltf", entityRef: { layer: "props-gltf", id: "nodes/4" },
        bus: "sfx", emitterType: "global", sourceKind: "admitted-buffer", bufferId: "buf-sfx",
        gain: 0.8, pitchRate: 1.0, loop: false, spatialConfig: null,
    });

    // Pre-gesture commands queue instead of playing
    const snapBefore = slot.stepFrame({
        clock: { timestamp_s: 1.0, dt_s: 0.016, paused: false },
        listener: { position_m: [0, 1.6, 2], orientationQuat: [0, 0, 0, 1], forward: [0, 0, -1], up: [0, 1, 0], smoothingTimeConstant_ms: 15 },
        audioCommands: [
            { emitterId: "emit-wind", layerName: "world", audioAction: "play", catchUpPolicy: "sync-to-scene-clock", maxQueueAge_s: 60 },
            { emitterId: "emit-chime", layerName: "props-gltf", audioAction: "play", catchUpPolicy: "drop-if-expired", maxQueueAge_s: 1.0 },
        ],
    });
    assert.equal(snapBefore.autoplayGate.contextState, "suspended");
    assert.equal(snapBefore.autoplayGate.queuedCommands.length, 2);
    assert.equal(ctxState.ramps.length > 0, true, "expected linearRampToValueAtTime listener updates");

    // Unlock at t=4.0 -> emit-chime expired (>1.0s), emit-wind synced to offset 3.0s
    const unlock = await slot.unlockFromUserGesture({ gestureType: "pointerdown-up", timestamp_s: 4.0 });
    assert.equal(unlock.flushedCount, 1);
    assert.equal(unlock.droppedCount, 1);

    // Layer hide -> effectiveGain === 0.0
    const snapMuted = slot.stepFrame({
        clock: { timestamp_s: 4.1, dt_s: 0.016, paused: false },
        layerVisibility: { world: false },
    });
    const worldSubmix = snapMuted.busGraph.layerSubmixes.find((s) => s.layerName === "world");
    assert.equal(worldSubmix.effectiveGain, 0.0);

    // pause / resume / removeLayer / dispose
    slot.pause(4.2);
    await slot.resume(4.5);
    const removedWorld = slot.removeLayer("world");
    assert.equal(removedWorld.freedBuffers, 1);
    const disp = slot.dispose();
    assert.deepEqual(disp, { activeSourceNodes: 0, retainedBuffers: 0, contextState: "closed" });
    assert.equal(validateSceneAudioDoc(slot.exportSnapshot()).valid, true);

    // 20x mount/step/dispose leak loop with null-audio + glasses profile check
    for (let k = 0; k < 20; k++) {
        const nullSlot = createNullAudioSlot({ slotImplementation: k % 2 === 0 ? "null-headless-audio" : "glasses-ble-audio-companion", viewLadderRung: "audio-first-glasses" });
        await nullSlot.admitBuffer({
            bufferId: "b0", layerName: "world", admissionSchemaRef: "asset-admission/1",
            casStoreKey, digestSRI, mimeType: "audio/opus", sampleRate_hz: 48000, channels: 1, duration_s: 2.0, decodedPcmBytes: 384000,
        }, audioBytes);
        nullSlot.registerEmitter({ emitterId: "e0", layerName: "world", entityRef: { layer: "world", id: "ent0" }, bus: "ambient", emitterType: "global", sourceKind: "admitted-buffer", bufferId: "b0", spatialConfig: null });
        nullSlot.stepFrame({ clock: { timestamp_s: 0.5, dt_s: 0.016, paused: false }, audioCommands: [{ emitterId: "e0", layerName: "world", audioAction: "play" }] });
        await nullSlot.unlockFromUserGesture({ gestureType: "glasses-temple-tap", timestamp_s: 0.6 });
        const end = nullSlot.dispose();
        assert.deepEqual(end, { activeSourceNodes: 0, retainedBuffers: 0, contextState: "closed" });
        const finalSnap = nullSlot.exportSnapshot();
        assert.equal(validateSceneAudioDoc(finalSnap).valid, true);
    }
});

// 6. Planted functional faults (verify tests catch broken invariants with 0 missed)
const planted = [];
class HarnessError extends Error {}
async function plantFault(name, fn) {
    let caught = false;
    try {
        await fn();
    } catch (error) {
        if (error instanceof HarnessError) throw error;
        caught = true;
    }
    planted.push({ fault: name, caught });
}

await plantFault("accepting cross-layer write onto visitors", async () => {
    const doc = JSON.parse(readFileSync(join(KIT_DIR, "bad-logic-cross-layer-write-leak.json"), "utf8"));
    assertValidSceneLogicGraph(doc);
});
await plantFault("accepting unbounded whileLoop without loopBound", async () => {
    const doc = JSON.parse(readFileSync(join(KIT_DIR, "bad-logic-unbounded-loop-missing-budget.json"), "utf8"));
    assertValidSceneLogicGraph(doc);
});
await plantFault("accepting autoplay playback without user gesture", async () => {
    const slot = createNullAudioSlot();
    await slot.unlockFromUserGesture({ gestureType: "none", timestamp_s: 0 });
});
await plantFault("accepting non-unit listener orientation", async () => {
    const slot = createNullAudioSlot();
    slot.stepFrame({
        clock: { timestamp_s: 0.1, dt_s: 0.016, paused: false },
        listener: { position_m: [0, 0, 0], orientationQuat: [0, 0, 0, 2], forward: [0, 0, -1], up: [0, 1, 0], smoothingTimeConstant_ms: 15 },
    });
});
await plantFault("accepting X3D Script node in strict importer", async () => {
    await x3dImporter.import({ uri: "s.x3d", text: "<X3D profile='Immersive' version='3.3'><Scene><Script DEF='S'/></Scene></X3D>" }, { mode: "strict" });
});
await plantFault("accepting a tick that ran past its time budget", async () => {
    const doorGraph = JSON.parse(readFileSync(join(KIT_DIR, "fixture-logic-gltf-khr-interactivity-door.json"), "utf8"));
    const scene = createScene();
    scene.addLayer(makeWorldLayerBase("props-gltf", "overlay", [makeEntity("nodes/2", { sensor: { type: "touch", enabled: true } }), makeEntity("nodes/4")]), { name: "props-gltf", role: "overlay" });
    // On a still clock this tick must finish, so the abort below comes from the clock alone.
    if (stepDoor(STILL, doorGraph, scene).aborted) return;
    if (stepDoor(runningClock(doorGraph.executionBudget.maxExecutionTimeMs + 1), doorGraph, scene).aborted) throw new Error("time budget kept");
});
/** The importer's lowering step with one edit planted in its source, which imports nothing. */
async function plantedLowering(find, replace) {
    const source = readFileSync(join(ENGINE, "import/gltf/lower-extensions.mjs"), "utf8");
    if (source.split(find).length !== 2) throw new HarnessError(`a planted fault no longer applies: ${find}`);
    return (await import(`data:text/javascript;base64,${Buffer.from(source.replace(find, () => replace)).toString("base64")}`)).lowerGltfInteractivity;
}
await plantFault("the lowering step without math/eq", async () => {
    comparedMove(await plantedLowering('"math/eq": "eq", ', ""), "math/eq", plain(1), plain(1));
});
await plantFault("typed literals left as arrays", async () => {
    const lower = await plantedLowering('if (!Array.isArray(value) || !["bool", "int", "float"].includes(signature)) return value;', "return value;");
    assert.equal(comparedMove(lower, "math/lt", typed(0, 1), typed(0, 2)), true);
});

const faultsMissed = planted.filter((p) => !p.caught).length;
console.log(JSON.stringify({
    kit: "scene-logic-audio/1",
    checks: passed,
    failed: results.length - passed,
    faultsPlanted: planted.length,
    faultsCaught: planted.length - faultsMissed,
    faultsMissed,
    results,
    planted,
}, null, 2));
assert.equal(faultsMissed, 0, "planted runtime fault(s) missed");
console.log(`scene-logic-audio kit: ${passed}/${results.length} checks pass; ${planted.length - faultsMissed}/${planted.length} planted faults caught`);
