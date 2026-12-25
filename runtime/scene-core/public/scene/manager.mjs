// The Scene Manager (docs/engine/SCENE-CONTRACT-V0.md, sections 3, 4, 6 and 17): the coordinator of the layer stack.
// It hands each source to the importer the application names, resolves included sources through the application's admit
// rule, puts layers into the Scene, and coordinates Interaction and Physics per content layer. It knows no format: what
// only one format needs reaches its importer as that importer's options.
import { decomposeTRS, transformPoint, IDENTITY_MAT4 } from "../core/math.mjs";
import { createSensors, pickLink } from "../interaction/sensors.mjs";
import { createSceneSink } from "../physics/bullet/soft-body.mjs";
import { freezeDeep } from "./check.mjs";
import { resolveIncludes } from "./includes.mjs";
import {
    CANONICAL_ASSET_ADD_ORDER,
    createLayerWriter,
    createScene,
    inferLayerRole,
    orphanedAttachments,
    resolveActiveEnvironment,
    resolveActiveNavigation,
    resolveArrivalCamera,
} from "./scene.mjs";

export {
    CANONICAL_ASSET_ADD_ORDER,
    createLayerWriter,
    orphanedAttachments,
    resolveActiveEnvironment,
    resolveActiveNavigation,
    resolveArrivalCamera,
};

/** What the layer records about the importer that made it: its format and its capabilities. */
const importerRecord = (importer) => ({ format: importer.format, capabilities: typeof importer.capabilities === "function" ? importer.capabilities() : {} });

function checkCanonicalAssetOrder(assetOrder, call) {
    if (!Array.isArray(assetOrder) || assetOrder.length < 4 || assetOrder.length > CANONICAL_ASSET_ADD_ORDER.length) {
        throw new TypeError(`${call}: assetOrder must match canonical prefix ["images", "textures", "materials", "geometries", ...] (bad-add-included-asset-order)`);
    }
    for (let i = 0; i < assetOrder.length; i++) {
        if (assetOrder[i] !== CANONICAL_ASSET_ADD_ORDER[i]) {
            throw new TypeError(`${call}: assetOrder[${i}]=${JSON.stringify(assetOrder[i])} violates canonical dependency order ${JSON.stringify(CANONICAL_ASSET_ADD_ORDER.slice(0, assetOrder.length))} (bad-add-included-asset-order)`);
        }
    }
}

function hasAsset(scene, layerName, kind, key) {
    try {
        scene.asset(layerName, kind, key);
        return true;
    } catch {
        return false;
    }
}

function sortEntitiesParentFirst(entities, rootId) {
    const remaining = new Map(entities.map((e) => [e.id, e]));
    const placed = new Set([rootId]);
    const ordered = [];
    let progress = true;
    while (remaining.size > 0 && progress) {
        progress = false;
        for (const [id, ent] of [...remaining]) {
            if (ent.parent === null || placed.has(ent.parent)) {
                ordered.push(ent);
                placed.add(id);
                remaining.delete(id);
                progress = true;
            }
        }
    }
    for (const ent of remaining.values()) ordered.push(ent);
    return ordered;
}

/**
 * Imports one source and puts its layer into the Scene, in place of a layer of the same name.
 * @returns {Promise<{revision: number, report: object}>}
 */
export async function loadLayer(scene, importer, source, {
    name = "world",
    role,
    owner,
    order,
    placement,
    visible,
    environmentPrecedence,
    navigationPrecedence,
    exportable,
    actor,
    signal,
    resolve,
    importers = {},
    mode = "strict",
    navigation = null,
    frame = false,
    options = {},
} = {}) {
    signal?.throwIfAborted();
    let { layer, report } = await importer.import(source, { resolve, signal, mode, options: { ...options, name } });
    signal?.throwIfAborted();
    if (layer.entities.some((entity) => entity.components?.include) && (typeof resolve === "function" || Object.keys(importers).length > 0)) {
        ({ layer, report } = await resolveIncludes({ ...layer, report: layer.report ?? report }, { resolve, importers, signal, mode }));
        signal?.throwIfAborted();
    }
    const defaults = layerDefaults(layer, { navigation, frame });
    if (scene.layers().includes(name)) scene.removeLayer(name, { actor });
    const revision = scene.addLayer(
        { ...layer, importer: importerRecord(importer), ...(defaults ? { defaults } : {}) },
        { name, role, owner, order, placement, visible, environmentPrecedence, navigationPrecedence, exportable, actor },
    );
    return { revision, report };
}

function quaternionRotation(q) {
    const length = Math.hypot(...q), w = Math.min(1, Math.max(-1, q[3] / length));
    const sine = Math.sqrt(Math.max(0, 1 - w * w));
    return sine < 1e-10 ? [0, 0, 1, 0] : [q[0] / length / sine, q[1] / length / sine, q[2] / length / sine, 2 * Math.acos(w)];
}

/** The world-space box around what a layer draws: mesh points and the extents of the parametric shapes. */
export function layerBounds(scene, layer) {
    const min = [Infinity, Infinity, Infinity], max = [-Infinity, -Infinity, -Infinity];
    const add = (matrix, point) => { const p = transformPoint(matrix, point); for (let i = 0; i < 3; i++) { min[i] = Math.min(min[i], p[i]); max[i] = Math.max(max[i], p[i]); } };
    for (const ref of scene.find({ component: "mesh", layer })) {
        const matrix = scene.worldMatrix(ref);
        if (!matrix) continue;
        for (const { geometry } of scene.get(ref).components.mesh.primitives) {
            const g = scene.asset(layer, "geometries", geometry);
            if (g.type === "mesh") { const p = g.attributes.POSITION; for (let i = 0; i < p.length; i += 3) add(matrix, [p[i], p[i + 1], p[i + 2]]); continue; }
            const half = g.type === "box" ? g.size.map((v) => v / 2) : [g.radius, g.type === "sphere" ? g.radius : g.height / 2, g.radius];
            for (const x of [-1, 1]) for (const y of [-1, 1]) for (const z of [-1, 1]) add(matrix, [x * half[0], y * half[1], z * half[2]]);
        }
    }
    // Still splats: the box around their middles, wider by three times the widest splat, as they are drawn.
    for (const ref of scene.find({ component: "splatField", layer })) {
        const matrix = scene.worldMatrix(ref);
        if (!matrix) continue;
        for (const name of scene.get(ref).components.splatField.splats) {
            const { attributes: { POSITION, SCALE }, scaleSpace } = scene.asset(layer, "splats", name);
            const low = [Infinity, Infinity, Infinity], high = [-Infinity, -Infinity, -Infinity];
            let widest = -Infinity;
            for (let i = 0; i < POSITION.length; i++) { const k = i % 3; low[k] = Math.min(low[k], POSITION[i]); high[k] = Math.max(high[k], POSITION[i]); widest = Math.max(widest, SCALE[i]); }
            const edge = 3 * (scaleSpace === "log" ? Math.exp(widest) : widest);
            for (const x of [low[0] - edge, high[0] + edge]) for (const y of [low[1] - edge, high[1] + edge]) for (const z of [low[2] - edge, high[2] + edge]) add(matrix, [x, y, z]);
        }
    }
    return min[0] <= max[0] ? { min, max } : null;
}

/**
 * The default camera for a layer with no camera (contract section 11, item 6): looking down -Z at the centre of what
 * it draws, from far enough that the whole bounding sphere fits a 45-degree view. It is not an entity; it goes to
 * `layer.defaults.camera`, in the layer's frame, marked `framed: true`.
 */
function framedCamera(scene, layer) {
    const bounds = layerBounds(scene, layer);
    const center = bounds ? bounds.min.map((v, i) => (v + bounds.max[i]) / 2) : [0, 0, 0];
    const radius = bounds ? Math.max(1e-6, Math.hypot(...bounds.max.map((v, i) => v - bounds.min[i])) / 2) : 1;
    const yfov = Math.PI / 4, distance = radius / Math.sin(yfov / 2);
    return { type: "perspective", yfov, znear: distance / 100, zfar: distance * 100,
        description: "Framed view of the layer (no camera in the source)", framed: true,
        position: [center[0], center[1], center[2] + distance], rotation: [0, 0, 0, 1], centerOfRotation: center };
}

/**
 * What the application supplies for a layer whose source gave none (contract section 11, item 6): its navigation
 * request, and a framed camera when `frame` is set and the layer has no camera entity. Null when neither applies, so a
 * layer that authored both stays exactly as the importer made it.
 */
function layerDefaults(made, { navigation = null, frame = false } = {}) {
    const defaults = { navigation: made.navigation ? null : navigation ?? null, camera: null };
    if (frame && !made.entities.some((entity) => entity.components?.camera)) {
        const probe = createScene();
        probe.addLayer(made, { name: "probe" });
        defaults.camera = framedCamera(probe, "probe");
    }
    return defaults.navigation || defaults.camera ? defaults : null;
}

/**
 * Interaction on one layer of a Scene, with the viewpoint list read from its camera entities (or, when it has none,
 * from `layer.defaults.camera`) and the navigation list given by the caller, read from the layer, or from
 * `layer.defaults.navigation`.
 * @param {{layer?: string, portalBindings?: Array<{sensor: string, anchor: string}>, navigation?: object[]|null,
 *   centerOf?: Function|null}} options centerOf(entity) gives a camera's local centre of rotation.
 */
export function createLayerRuntime(scene, { layer = "world", portalBindings = [], navigation = null, centerOf = null } = {}) {
    const sensors = createSensors(scene, { layer, portalBindings });
    const nodeId = (entity) => entity.source?.def ? `DEF:${entity.source.def}` : entity.source?.path ?? entity.id;
    const viewpoints = scene.find({ component: "camera", layer }).map((ref) => {
        const entity = scene.get(ref), pose = scene.worldMatrix(ref);
        const parent = entity.parent === null ? IDENTITY_MAT4 : scene.worldMatrix({ layer, id: entity.parent });
        return { id: nodeId(entity), instance: entity.source?.instance, description: entity.components.camera.description,
            position: transformPoint(pose, [0, 0, 0]), orientation: quaternionRotation(decomposeTRS(pose).quaternion),
            fieldOfView: entity.components.camera.yfov, centerOfRotation: transformPoint(parent, centerOf ? centerOf(entity) : [0, 0, 0]) };
    });
    const header = scene.layer(layer), defaults = header.defaults ?? {};
    if (!viewpoints.length && defaults.camera) {
        const lens = defaults.camera;
        viewpoints.push({ id: null, instance: null, description: lens.description, framed: lens.framed === true,
            position: lens.position, orientation: quaternionRotation(lens.rotation), fieldOfView: lens.yfov,
            centerOfRotation: lens.centerOfRotation, near: lens.znear, far: lens.zfar });
    }
    const authored = header.navigation ?? defaults.navigation ?? null;
    const instances = new Map(scene.find({ layer }).map((ref) => [scene.get(ref).source?.instance ?? ref.id, ref]));
    return Object.freeze({
        viewpoints: freezeDeep(viewpoints),
        navigation: freezeDeep(navigation ?? (authored ? [authored] : [])),
        scene,
        get generation() { return sensors.generation; },
        isCurrent: sensors.isCurrent,
        // Matrix copies never expose mutable runtime storage or backend handles.
        matrixOf(instance) {
            if (sensors.disposed) throw new Error("runtime is disposed");
            const ref = instances.get(instance);
            if (!ref) throw new TypeError("unknown instance");
            // A camera's own position and orientation were never part of its placement.
            const entity = scene.get(ref);
            if (entity.components.camera) return entity.parent === null ? [...IDENTITY_MAT4] : scene.worldMatrix({ layer, id: entity.parent });
            return scene.worldMatrix(ref);
        },
        step: sensors.step,
        activate: sensors.activate,
        cancel: sensors.cancel,
        dispose: sensors.dispose,
    });
}

/**
 * Opens a Scene of its own for a portal's view of another place, beside the live world's Scene. It has no sensors, no
 * physics and no renderer: the caller hands the returned Scene to a renderer. The base layer is what `importer` reads from
 * `source`, or `layer` when the application makes it itself; `complete` may add to it what a preview needs (a default light,
 * a background). `extras` are further application layers, placed as the base layer is. Includes are not resolved.
 * @returns {Promise<{scene: object, report: object|null}>}
 */
export async function openPreviewScene({ name = "preview", importer = null, source = null, layer = null, mode = "report", complete = null,
    placement = null, extras = [], signal } = {}) {
    if (!importer === !layer) throw new TypeError("openPreviewScene: give an importer and its source, or a layer");
    let made = layer, report = null;
    if (importer) {
        ({ layer: made, report } = await importer.import(source, { signal, mode, options: { name } }));
        signal?.throwIfAborted();
    }
    const scene = createScene(), placed = placement ? { placement } : {};
    scene.addLayer(complete ? complete(made) : made, { name, role: "world", ...placed, visible: true });
    for (const extra of extras) scene.addLayer(extra, { name: extra.name, role: "application", ...placed, visible: true });
    return { scene, report };
}

/**
 * The Scene Manager's multi-layer host (docs/engine/SCENE-CONTRACT-V0.md, sections 6 and 17): loads the base world
 * layer, stacks additional imported or application layers, toggles layer visibility, removes layers cleanly, and runs
 * dependency-ordered post-load `addIncluded` grafting without mutating the Scene during async resolution.
 * @param {{renderer: object, layer?: string}} options
 */
export function createSceneHost({ renderer, layer = "world" } = {}) {
    for (const call of ["attachScene", "syncScene", "pick", "detachScene"]) {
        if (typeof renderer?.[call] !== "function") throw new TypeError(`Scene host: the renderer has no ${call} (revision 3)`);
    }
    let generation = 0, state = null, disposed = false;
    let extraLayerUnits = new Map(); // layerName -> { runtime, sink, preparedPhysics, importer, report }
    const shown = (value) => !!value && renderer.attachedScene === value.scene;
    const live = () => {
        if (disposed || !shown(state)) throw new Error("No live Scene layer");
        return state;
    };
    const retireUnit = (unit) => {
        const failures = [];
        for (const release of [() => unit?.runtime?.dispose?.(), () => unit?.sink?.dispose?.()]) {
            try { release(); } catch (error) { failures.push(error); }
        }
        return failures;
    };
    const retireExtras = (units) => {
        const failures = [];
        for (const unit of units.values()) failures.push(...retireUnit(unit));
        units.clear();
        return failures;
    };
    const retire = (value, units = null) => {
        const failures = [];
        if (units) failures.push(...retireExtras(units));
        for (const release of [() => value.runtime.dispose(), () => value.realization.sink.dispose()]) {
            try { release(); } catch (error) { failures.push(error); }
        }
        return failures;
    };
    const objectsByNode = (scene, targetLayer = layer) => {
        const objects = new Map();
        if (typeof renderer.sceneRoot?.traverse !== "function") return objects;
        renderer.sceneRoot.traverse((object) => {
            const ref = object.userData.ref;
            if (!ref || ref.layer !== targetLayer) return;
            const entity = scene.get(ref), id = entity.source?.def ? `DEF:${entity.source.def}` : entity.source?.path ?? entity.id;
            if (!objects.has(id)) objects.set(id, []);
            objects.get(id).push(object);
        });
        return objects;
    };

    const host = {
        get state() { return state; },
        async load(source, {
            importer,
            mode = "strict",
            resolve,
            signal,
            options = {},
            navigation = null,
            centerOf = null,
            frame = false,
            importers = {},
            placement,
            visible = true,
            environmentPrecedence,
            navigationPrecedence,
        } = {}) {
            if (disposed) throw new Error("Scene host disposed");
            if (typeof importer?.import !== "function") throw new TypeError("Scene host: load needs an importer");
            const mine = ++generation;
            const current = () => {
                signal?.throwIfAborted();
                if (disposed || mine !== generation) throw new DOMException("Scene load superseded", "AbortError");
            };
            let preparedPhysics = null;
            const given = options.preparePhysics;
            const importOptions = { ...options, name: layer, ...(typeof given === "function" ? { preparePhysics: (input) => (preparedPhysics = given(input)) } : {}) };
            let { layer: made, report } = await importer.import(source, { resolve, signal, mode, options: importOptions });
            current();
            if (made.entities.some((entity) => entity.components?.include)) {
                ({ layer: made, report } = await resolveIncludes({ ...made, report: made.report ?? report }, { resolve, importers, signal, mode }));
                current();
            }
            const record = importerRecord(importer);
            const scene = createScene();
            const defaults = layerDefaults(made, { navigation, frame });
            scene.addLayer(
                { ...made, importer: record, ...(defaults ? { defaults } : {}) },
                { name: layer, role: "world", placement, visible, environmentPrecedence, navigationPrecedence },
            );
            const runtime = createLayerRuntime(scene, { layer, portalBindings: options.portalBindings ?? [], centerOf });
            const sink = createSceneSink(scene, layer), fresh = { runtime, realization: { sink } };
            const previous = state, previousExtras = extraLayerUnits;
            try {
                renderer.attachScene(scene);
                renderer.syncScene();
            } catch (error) {
                const failures = [];
                if (previous && !shown(previous)) { state = null; extraLayerUnits = new Map(); failures.push(...retire(previous, previousExtras)); }
                failures.push(...retire(fresh));
                if (failures.length) throw new AggregateError([error, ...failures], "Scene load and rollback failed");
                throw error;
            }
            state = null;
            extraLayerUnits = new Map();
            const failures = previous ? retire(previous, previousExtras) : [];
            if (failures.length) { retire(fresh); throw new AggregateError(failures, "Previous Scene resources failed to dispose"); }
            const realization = Object.freeze({ scene: renderer.sceneRoot, objects: objectsByNode(scene, layer), preparedPhysics, sink });
            state = Object.freeze({ scene, layer, report, importer: record, runtime, realization, camera: renderer.camera, generation: mine });
            return state;
        },

        /** Lists the ordered headers of all layers currently mounted in the live Scene. */
        layers() {
            const { scene } = live();
            return scene.layers().map((name) => scene.layer(name));
        },

        /**
         * Mounts an additional imported or application layer into the live Scene stack in place.
         * Nothing is written to the Scene while an importer or include resolver is still running.
         */
        async addLayer(sourceOrLayer, {
            name,
            role,
            owner,
            order,
            importer = null,
            mode = "report",
            resolve,
            importers = {},
            signal,
            options = {},
            placement,
            visible = true,
            environmentPrecedence,
            navigationPrecedence,
            exportable,
            navigation = null,
            centerOf = null,
            frame = false,
            portalBindings = null,
            actor = null,
        } = {}) {
            const active = live(), mine = generation;
            const current = () => {
                signal?.throwIfAborted();
                if (disposed || mine !== generation || state !== active) throw new DOMException("Layer load superseded", "AbortError");
            };
            const targetName = name ?? sourceOrLayer?.name;
            if (typeof targetName !== "string" || !targetName) throw new TypeError("Scene host: addLayer needs a layer name");

            let made = sourceOrLayer, report = sourceOrLayer?.report ?? null, record = sourceOrLayer?.importer ?? null, preparedPhysics = null;
            if (importer) {
                if (typeof importer.import !== "function") throw new TypeError("Scene host: importer has no import() method");
                const given = options.preparePhysics;
                const importOptions = { ...options, name: targetName, ...(typeof given === "function" ? { preparePhysics: (input) => (preparedPhysics = given(input)) } : {}) };
                ({ layer: made, report } = await importer.import(sourceOrLayer, { resolve, signal, mode, options: importOptions }));
                current();
                if (made.entities.some((entity) => entity.components?.include)) {
                    ({ layer: made, report } = await resolveIncludes({ ...made, report: made.report ?? report }, { resolve, importers, signal, mode }));
                    current();
                }
                record = importerRecord(importer);
            } else if (made?.entities?.some((entity) => entity.components?.include) && (typeof resolve === "function" || Object.keys(importers).length > 0)) {
                ({ layer: made, report } = await resolveIncludes({ ...made, report: made.report ?? report }, { resolve, importers, signal, mode }));
                current();
            }

            const { scene } = active;
            const effectiveRole = role ?? made?.role ?? inferLayerRole(made, targetName);
            const defaults = (effectiveRole === "world" || effectiveRole === "overlay") && made?.kind !== "meaning"
                ? layerDefaults(made, { navigation, frame })
                : null;
            const revision = scene.addLayer(
                { ...made, ...(record ? { importer: record } : {}), ...(defaults ? { defaults } : {}) },
                { name: targetName, role: effectiveRole, owner, order, placement, visible, environmentPrecedence, navigationPrecedence, exportable, actor },
            );

            let unit = null;
            try {
                const header = scene.layer(targetName);
                if (header.kind === "content" && (header.role === "world" || header.role === "overlay")) {
                    const layerRuntime = createLayerRuntime(scene, {
                        layer: targetName,
                        portalBindings: portalBindings ?? options.portalBindings ?? [],
                        centerOf,
                    });
                    const layerSink = createSceneSink(scene, targetName);
                    unit = { runtime: layerRuntime, sink: layerSink, preparedPhysics, importer: record, report };
                    extraLayerUnits.set(targetName, unit);
                }
                renderer.syncScene();
            } catch (error) {
                if (unit) { extraLayerUnits.delete(targetName); retireUnit(unit); }
                if (scene.layers().includes(targetName)) scene.removeLayer(targetName);
                throw error;
            }
            return freezeDeep({ revision, layer: scene.layer(targetName), report });
        },

        setLayerVisible(targetName, visible, { actor = null } = {}) {
            const { scene } = live();
            const revision = scene.setLayerVisible(targetName, visible, { actor });
            renderer.syncScene();
            return revision;
        },

        showLayer(targetName, options) {
            return host.setLayerVisible(targetName, true, options);
        },

        hideLayer(targetName, options) {
            return host.setLayerVisible(targetName, false, options);
        },

        removeLayer(targetName, { actor = null } = {}) {
            const { scene } = live();
            const unit = extraLayerUnits.get(targetName);
            if (unit) {
                extraLayerUnits.delete(targetName);
                const failures = retireUnit(unit);
                if (failures.length) throw new AggregateError(failures, `Layer ${JSON.stringify(targetName)} resources failed to dispose`);
            }
            const revision = scene.removeLayer(targetName, { actor });
            renderer.syncScene();
            return revision;
        },

        orphanedAttachments(targetName = null) {
            return orphanedAttachments(live().scene, targetName);
        },

        createLayerWriter(targetName, ownerInput = null) {
            return createLayerWriter(live().scene, targetName, ownerInput);
        },

        /**
         * Post-load `include` resolution & canonical dependency-ordered grafting (SCENE-CONTRACT-V0 section 17,
         * LAYERS-CONTRACT-V0 section 7). Zero Scene writes occur before async resolution completes.
         */
        async addIncluded(targetName, entity, {
            resolve,
            importers = {},
            signal,
            mode = "report",
            maxDepth = 4,
            baseUri = undefined,
            assetOrder = CANONICAL_ASSET_ADD_ORDER,
            actor = null,
        } = {}) {
            const active = live(), mine = generation, { scene } = active;
            const current = () => {
                signal?.throwIfAborted();
                if (disposed || mine !== generation || state !== active) throw new DOMException("Included load superseded", "AbortError");
            };
            checkCanonicalAssetOrder(assetOrder, "host.addIncluded");
            const targetHeader = scene.layer(targetName);
            if (actor) createLayerWriter(scene, targetName, actor);
            if (!entity || typeof entity !== "object" || typeof entity.id !== "string" || !entity.id) {
                throw new TypeError("host.addIncluded: expected an entity with a string id");
            }
            if (!entity.components?.include || typeof entity.components.include.uri !== "string" || !entity.components.include.uri) {
                throw new TypeError(`host.addIncluded: entity ${JSON.stringify(entity.id)} has no include component`);
            }
            if (scene.find({ layer: targetName }).some((r) => r.id === entity.id)) {
                throw new TypeError(`host.addIncluded: entity ${JSON.stringify(entity.id)} already exists in layer ${JSON.stringify(targetName)}`);
            }
            current();

            const probeLayer = {
                kind: "content",
                source: { uri: baseUri !== undefined ? baseUri : (targetHeader.source?.uri ?? null), format: targetHeader.source?.format ?? "application" },
                entities: [entity],
                assets: {},
                report: { translated: {}, kept: [], skipped: [], refused: [], claimed: [], diagnostics: [] },
            };
            const resolved = await resolveIncludes(probeLayer, { resolve, importers, signal, mode, maxDepth });
            current();

            const addedAssets = {};
            const orderedAssetKinds = [...assetOrder, "bodies"];
            for (const kind of orderedAssetKinds) {
                const group = resolved.layer.assets?.[kind] ?? {};
                for (const [key, value] of Object.entries(group)) {
                    if (hasAsset(scene, targetName, kind, key)) continue;
                    scene.addAsset(targetName, kind, key, value, { actor });
                    (addedAssets[kind] ??= []).push(key);
                }
            }

            const [hostOut, ...graftedChildren] = resolved.layer.entities;
            const addedEntityIds = [];
            scene.addEntity(targetName, hostOut, { actor });
            addedEntityIds.push(hostOut.id);
            for (const child of sortEntitiesParentFirst(graftedChildren, hostOut.id)) {
                scene.addEntity(targetName, child, { actor });
                addedEntityIds.push(child.id);
            }
            renderer.syncScene();
            return freezeDeep({
                revision: scene.revision,
                addedEntityIds,
                addedAssets,
                report: resolved.report,
            });
        },

        /** Supersedes a pending load and resets Interaction, so earlier intents are no longer current. */
        cancel() {
            generation++;
            state?.runtime.cancel();
            for (const unit of extraLayerUnits.values()) unit.runtime?.cancel?.();
        },
        step(frame) {
            const active = live();
            const baseResult = active.runtime.step(frame);
            if (!extraLayerUnits.size) return baseResult;
            const events = [...baseResult.events], intents = [...baseResult.intents];
            for (const unit of extraLayerUnits.values()) {
                if (!unit.runtime) continue;
                const sub = unit.runtime.step({
                    time: frame.time,
                    position: frame.position,
                    orientation: frame.orientation,
                    paused: frame.paused,
                    sensorEnabled: {},
                    allowedAnchors: [],
                });
                events.push(...sub.events);
                intents.push(...sub.intents);
            }
            return freezeDeep({ events, intents, generation: baseResult.generation });
        },
        activate(id, options) { return live().runtime.activate(id, options); },
        pick(ray, options = {}) { const { scene } = live(); return pickLink(scene, renderer, ray, { layer: options.layer ?? layer }); },
        dispose() {
            if (disposed) return;
            disposed = true;
            generation++;
            const previous = state, previousExtras = extraLayerUnits;
            state = null;
            extraLayerUnits = new Map();
            if (!previous) return;
            const failures = retire(previous, previousExtras);
            if (shown(previous)) { try { renderer.detachScene(); } catch (error) { failures.push(error); } }
            if (failures.length) throw new AggregateError(failures, "Scene host disposal failed");
        },
    };
    return Object.freeze(host);
}
