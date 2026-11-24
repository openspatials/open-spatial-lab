// The scene view kit (docs/engine/SCENE-CONTRACT-V0.md, sections 12 to 15): skins in the Scene, drawn by the Three.js
// module's scene view, one entity added or removed in place (scene.addEntity, scene.removeEntity), an image written in
// place (scene.writeImage), a pick that answers uv and primitive, and the six rulings for a second writer (assets after
// load, attach, unlit, billboard, select, where uv starts, dynamic image sizes). The skin fixture is
// renderer consumer kit 1.1.2's two-joint skin with its rest and bent completed poses
// (src/fixtures/scene-view-kit/two-joint-skin.json, a byte copy of that kit's fixture.json). Each check has one planted
// fault, run in a copy of the code after the checks pass (tools/behavior/node-checks.mjs).
//   node src/scene-view-kit-check.mjs
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { register } from "node:module";
import { nodeChecks } from "../tools/behavior/node-checks.mjs";

// The engine's bundled Three.js, as the browser's import map gives it (the renderer check's loader).
register("../tools/renderer/node-fixture-loader.mjs", import.meta.url);
const THREE = await import("three");
const ENGINE = "../runtime/scene-core/public/";
const { OwnX3dRenderAdapter } = await import(`${ENGINE}x3d/own-x3d-render-adapter.mjs`);
const { createScene } = await import(`${ENGINE}scene/scene.mjs`);
const { createSceneView } = await import(`${ENGINE}render/three/scene-view.mjs`);
const { multiplyMat4, transformPoint } = await import(`${ENGINE}core/math.mjs`);

const { check, finish } = nodeChecks("scene-view-kit");
const TYPED = { Float32Array, Uint16Array, Uint8Array };
const decodeTyped = (_key, value) => (value && Object.hasOwn(value, "$typed") ? new TYPED[value.$typed](value.values) : value);
const fixture = JSON.parse(readFileSync(new URL("./fixtures/scene-view-kit/two-joint-skin.json", import.meta.url), "utf8"), decodeTyped);
assert.equal(fixture.schema, "renderer-consumer-fixture/1");
const { descriptor, poses } = fixture;
const BODY = "two-joint";

const IDENTITY = { translation: [0, 0, 0], rotation: [0, 0, 0, 1], scale: [1, 1, 1] };
const GREY = { model: "classic", colorSpace: "linear", diffuseColor: [0.5, 0.5, 0.5], emissiveColor: [0, 0, 0], ambientIntensity: 0.2,
    specularColor: [0, 0, 0], shininess: 0.2, transparency: 0, doubleSided: false };
/** A world layer with one box: the view draws it, and a change to it rebuilds the view. */
const worldLayer = () => ({ kind: "content", source: { uri: "kit:world", format: "kit" }, navigation: null, environment: null,
    entities: [{ id: "floor", name: "floor", parent: null, transform: IDENTITY, components: { mesh: { primitives: [{ geometry: "box", material: "grey" }] } }, source: null, extras: {} }],
    assets: { geometries: { box: { type: "box", size: [4, 0.1, 4] } }, materials: { grey: GREY }, textures: {}, images: {} } });
/** The application's visitors layer: one skinned entity per id, all on the two-joint body. */
const visitorsLayer = (ids, pose = poses.rest) => ({ kind: "content", source: { uri: null, format: "application" }, navigation: null, environment: null,
    entities: ids.map((id) => ({ id, name: id, parent: null, transform: IDENTITY, components: { skin: { body: BODY, pose: structuredClone(pose) } }, source: null, extras: {} })),
    assets: { geometries: {}, materials: {}, textures: {}, images: {}, bodies: { [BODY]: descriptor } } });
const sceneWith = (ids, { pose, visible = true } = {}) => {
    const scene = createScene();
    scene.addLayer(worldLayer(), { name: "world" });
    scene.addLayer(visitorsLayer(ids, pose), { name: "visitors", visible });
    return scene;
};

/** The adapter, with every bindSkin and every disposeSkin it answers recorded per binding. */
function recordedAdapter() {
    const adapter = new OwnX3dRenderAdapter(THREE, {}), bound = [], freed = new Map();
    const bind = adapter.bindSkin.bind(adapter), free = adapter.disposeSkin.bind(adapter);
    adapter.bindSkin = (description) => { const binding = bind(description); bound.push(binding); return binding; };
    adapter.disposeSkin = (binding) => {
        const answer = free(binding), entry = freed.get(binding) ?? { calls: 0, freed: 0 };
        entry.calls += 1; if (answer) entry.freed += 1; freed.set(binding, entry);
        return answer;
    };
    return { adapter, bound, freed };
}

/** The drawn body of an entity, found by its ref under the view's root; null when nothing is drawn for it. */
function drawnBody(view, id) {
    let body = null;
    view.root.traverse((node) => { if (!body && node.userData.ref?.layer === "visitors" && node.userData.ref.id === id) body = node; });
    return body;
}
const skinnedIn = (node) => { const found = []; node.traverse((child) => { if (child.isSkinnedMesh) found.push(child); }); return found; };
/** The drawn body's points in the world, as Three.js skins them. */
function drawnPoints(view, id) {
    const body = drawnBody(view, id);
    assert.ok(body, `nothing is drawn for ${id}`);
    const [mesh] = skinnedIn(body), position = mesh.geometry.attributes.position;
    return Array.from({ length: position.count }, (_, i) => mesh.applyBoneTransform(i, new THREE.Vector3().fromBufferAttribute(position, i)).applyMatrix4(mesh.matrixWorld).toArray());
}

/**
 * Kit 1.1.2's expectation, computed here without Three.js: linear blend skinning of the fixture's weighted triangle
 * (attached bind mode) under a completed pose. Joint world = rootMatrix, then each local joint matrix down the parents.
 */
function expectedPoints(pose) {
    const mesh = descriptor.resources.meshes[0], skin = mesh.skin, attributes = descriptor.resources.geometries[0].attributes;
    assert.equal(skin.bindMode, "attached");
    const world = {};
    pose.jointIds.forEach((id, i) => { const parent = pose.parentJointIds[i]; world[id] = multiplyMat4(parent ? world[parent] : pose.rootMatrix, pose.jointLocalMatrices[i]); });
    const P = attributes.position.data, J = attributes.skinIndex.data, W = attributes.skinWeight.data;
    return Array.from({ length: P.length / 3 }, (_, v) => {
        const bound = transformPoint(skin.bindMatrix, [P[3 * v], P[3 * v + 1], P[3 * v + 2]]), out = [0, 0, 0];
        for (let k = 0; k < 4; k += 1) {
            const weight = W[4 * v + k];
            if (!weight) continue;
            const palette = J[4 * v + k], point = transformPoint(multiplyMat4(world[skin.jointIds[palette]], skin.inverseBindMatrices[palette]), bound);
            for (let a = 0; a < 3; a += 1) out[a] += weight * point[a];
        }
        return out;
    });
}
const farthest = (a, b) => Math.max(...a.map((point, i) => Math.hypot(...point.map((value, axis) => value - b[i][axis]))));
const edges = (points) => points.flatMap((p, i) => points.slice(i + 1).map((q) => Math.hypot(...p.map((value, axis) => value - q[axis]))));
const EPSILON = 1e-6;

await check("bent-pose", "A pose written to the Scene moves the drawn points as kit 1.1.2 expects, in place", async () => {
    const { adapter, bound } = recordedAdapter(), scene = sceneWith(["a"]), view = createSceneView(adapter, scene);
    const rest = drawnPoints(view, "a");
    assert.ok(farthest(rest, expectedPoints(poses.rest)) < EPSILON, `the rest pose is drawn ${farthest(rest, expectedPoints(poses.rest))} m off`);
    const seen = scene.revision;
    scene.writePose({ layer: "visitors", id: "a" }, poses.bent);
    assert.equal(view.apply(scene.changes(seen)), true, "a pose change rebuilt the view");
    const bent = drawnPoints(view, "a"), off = farthest(bent, expectedPoints(poses.bent));
    assert.ok(off < EPSILON, `the bent pose is drawn ${off} m from kit 1.1.2's skinned points`);
    const stretch = Math.max(...edges(rest).map((length, i) => Math.abs(length - edges(bent)[i])));
    assert.ok(stretch > 0.1, `the bent pose did not bend the triangle (edge change ${stretch})`);
    assert.equal(bound.length, 1, "the body was built again for a pose");
    view.dispose(); adapter.dispose();
});

await check("late-view", "A view started from revision 0 after the bent pose shows the bent pose", async () => {
    const scene = sceneWith(["a"]);
    scene.writePose({ layer: "visitors", id: "a" }, poses.bent);
    for (const label of ["first view", "a renderer swapped in beside it"]) {
        const { adapter } = recordedAdapter(), view = createSceneView(adapter, scene);
        const off = farthest(drawnPoints(view, "a"), expectedPoints(poses.bent));
        assert.ok(off < EPSILON, `the late view (${label}) is drawn ${off} m from the bent pose`);
    }
});

await check("hidden-layer", "A hidden visitors layer draws nothing, and shows the latest pose when shown again", async () => {
    const { adapter, bound, freed } = recordedAdapter(), scene = sceneWith(["a"], { visible: false }), view = createSceneView(adapter, scene);
    assert.equal(drawnBody(view, "a"), null, "the hidden visitors layer is drawn");
    assert.equal(skinnedIn(view.root).length, 0, "the hidden visitors layer draws a skinned mesh");
    assert.equal(bound.length, 0, "a body was built for the hidden visitors layer");
    let seen = scene.revision;
    scene.writePose({ layer: "visitors", id: "a" }, poses.bent);
    scene.setLayerVisible("visitors", true);
    assert.equal(view.apply(scene.changes(seen)), true, "showing the visitors layer rebuilt the view");
    const off = farthest(drawnPoints(view, "a"), expectedPoints(poses.bent));
    assert.ok(off < EPSILON, `shown again, the visitors layer is drawn ${off} m from its latest pose`);
    seen = scene.revision;
    scene.setLayerVisible("visitors", false);
    assert.equal(view.apply(scene.changes(seen)), true, "hiding the visitors layer rebuilt the view");
    assert.equal(drawnBody(view, "a"), null, "the hidden visitors layer is still drawn");
    assert.equal(skinnedIn(view.root).length, 0, "the hidden visitors layer still draws a skinned mesh");
    assert.deepEqual([...freed.values()], [{ calls: 1, freed: 1 }], "hiding did not free the body once");
    view.dispose(); adapter.dispose();
});

await check("freed-once", "A body is freed once when its entity goes, when its layer goes and when the view goes", async () => {
    const { adapter, bound, freed } = recordedAdapter(), scene = sceneWith(["a", "b"]), view = createSceneView(adapter, scene);
    const [a, b] = bound, disposals = new Map();
    for (const binding of bound) binding.root.traverse((node) => {
        for (const resource of [node.geometry, node.material, node.material?.map, node.skeleton].filter(Boolean)) {
            if (disposals.has(resource)) continue;
            disposals.set(resource, 0);
            const count = () => disposals.set(resource, disposals.get(resource) + 1);
            if (resource.addEventListener) resource.addEventListener("dispose", count);
            else { const dispose = resource.dispose.bind(resource); resource.dispose = () => { count(); return dispose(); }; }
        }
    });
    const step = (change) => { const seen = scene.revision; change(); assert.equal(view.apply(scene.changes(seen)), true, "a visitors change rebuilt the view"); };
    step(() => { scene.removeLayer("visitors"); scene.addLayer(visitorsLayer(["a"]), { name: "visitors" }); });
    assert.deepEqual(freed.get(b), { calls: 1, freed: 1 }, "the body of the entity that went was not freed once");
    assert.equal(freed.has(a), false, "the body of the entity that stayed was freed");
    assert.equal(bound.length, 2, "the body of the entity that stayed was built again");
    step(() => scene.removeLayer("visitors"));
    assert.deepEqual(freed.get(a), { calls: 1, freed: 1 }, "the body was not freed once when its layer went");
    step(() => scene.addLayer(visitorsLayer(["c"]), { name: "visitors" }));
    const c = bound[2];
    assert.equal(view.dispose(), true); assert.equal(view.dispose(), false);
    assert.deepEqual(freed.get(c), { calls: 1, freed: 1 }, "the body was not freed once when the view went");
    assert.ok([...freed.values()].every((entry) => entry.calls === 1 && entry.freed === 1), "a body was freed more than once");
    assert.ok(disposals.size > 0 && [...disposals.values()].every((count) => count === 1), "a body's geometry, material, texture or skeleton was not freed exactly once");
    adapter.dispose();
});

await check("write-pose", "scene.writePose records one change of kind pose and keeps a copy of the latest pose", async () => {
    const scene = createScene(), ref = { layer: "visitors", id: "a" };
    scene.addLayer(visitorsLayer(["a"]), { name: "visitors" });
    assert.equal(scene.asset("visitors", "bodies", BODY), descriptor);
    const before = scene.revision, written = structuredClone(poses.bent);
    assert.equal(scene.writePose(ref, written), before + 1);
    assert.deepEqual(scene.changes(before), [{ revision: before + 1, kind: "pose", ref, component: "skin" }], "writePose did not record one change of kind pose");
    assert.deepEqual(scene.get(ref).components.skin.pose, poses.bent);
    written.jointLocalMatrices[1][12] = 99;
    assert.deepEqual(scene.get(ref).components.skin.pose, poses.bent, "the Scene kept the writer's pose object, not a copy");
    assert.ok(Object.isFrozen(scene.get(ref).components.skin.pose.jointLocalMatrices[1]), "the pose in the Scene is not frozen");
    assert.throws(() => scene.writePose(ref, { ...poses.bent, rootMatrix: poses.bent.rootMatrix.slice(1) }), /rootMatrix/);
    scene.addLayer(worldLayer(), { name: "world" });
    assert.throws(() => scene.writePose({ layer: "world", id: "floor" }, poses.bent), /no skin/);
    const missing = visitorsLayer(["a"]); missing.assets.bodies = {};
    assert.throws(() => scene.addLayer(missing, { name: "others" }), /missing bodies entry/);
    assert.equal(scene.revision, before + 2, "a refused write changed the Scene");
});

await check("swap-visitor", "A renderer attached to a Scene that already has a visitor draws exactly one live skin, and still one after a full rebuild", async () => {
    const { adapter, bound, freed } = recordedAdapter(), scene = sceneWith(["a"]);
    const live = () => bound.filter((binding) => !freed.get(binding)?.freed);
    const oneLiveSkinDrawn = (label) => {
        const view = adapter._view, body = view && drawnBody(view, "a");
        assert.ok(body, `${label}: nothing is drawn for the visitor`);
        assert.equal(live().length, 1, `${label}: ${live().length} live skins, not exactly one`);
        assert.equal(adapter._skins.size, 1, `${label}: the adapter holds ${adapter._skins.size} skins, not exactly one`);
        const [binding] = live(), drawn = skinnedIn(view.root);
        assert.ok(drawn.length > 0 && drawn.every((mesh) => skinnedIn(binding.root).includes(mesh)), `${label}: the drawn skinned meshes are not the live skin's`);
    };
    adapter.attachScene(scene);
    adapter.syncScene();
    oneLiveSkinDrawn("attached mid-visit");
    scene.addLayer(worldLayer(), { name: "world-2" });
    adapter.syncScene();
    assert.equal(bound.length, 2, "the full rebuild did not build the body again");
    oneLiveSkinDrawn("after a full rebuild");
    adapter.dispose();
});

/** A skinned entity on the two-joint body, and a box entity on the world layer's assets. */
const visitor = (id, pose = poses.rest) => ({ id, name: id, parent: null, transform: IDENTITY, components: { skin: { body: BODY, pose: structuredClone(pose) } }, source: null, extras: {} });
const box = (id, { parent = null, translation = [0, 0, 0] } = {}) => ({ id, name: id, parent, transform: { ...IDENTITY, translation }, components: { mesh: { primitives: [{ geometry: "box", material: "grey" }] } }, source: null, extras: {} });
/** Every entity the view draws, as "layer/id", sorted. */
const drawnRefs = (view) => { const found = new Set(); view.root.traverse((node) => { if (node.userData.ref) found.add(`${node.userData.ref.layer}/${node.userData.ref.id}`); }); return [...found].sort(); };
const drawnObject = (view, layer, id) => { let found = null; view.root.traverse((node) => { if (!found && node.userData.ref?.layer === layer && node.userData.ref.id === id) found = node; }); return found; };
/** Counts every dispose of the geometries and materials under an object. */
const disposalsUnder = (object) => {
    const counts = new Map();
    object.traverse((node) => { for (const resource of [node.geometry, node.material].filter(Boolean)) if (!counts.has(resource)) { counts.set(resource, 0); resource.addEventListener("dispose", () => counts.set(resource, counts.get(resource) + 1)); } });
    return counts;
};

await check("entity-records", "scene.addEntity and scene.removeEntity each record one change, refuse a bad entity whole and keep the layer's order", async () => {
    const scene = sceneWith(["a"]), before = scene.revision;
    assert.equal(scene.addEntity("visitors", visitor("b")), before + 1);
    assert.equal(scene.addEntity("world", box("crate")), before + 2);
    assert.equal(scene.removeEntity({ layer: "visitors", id: "a" }), before + 3);
    assert.deepEqual(scene.changes(before), [
        { revision: before + 1, kind: "entity-added", ref: { layer: "visitors", id: "b" }, component: null },
        { revision: before + 2, kind: "entity-added", ref: { layer: "world", id: "crate" }, component: null },
        { revision: before + 3, kind: "entity-removed", ref: { layer: "visitors", id: "a" }, component: null },
    ], "addEntity and removeEntity did not record one entity-added or entity-removed change each");
    assert.deepEqual(scene.find({ layer: "visitors" }).map((ref) => ref.id), ["b"]);
    assert.deepEqual(scene.find({ layer: "world" }).map((ref) => ref.id), ["floor", "crate"]);
    assert.ok(Object.isFrozen(scene.get({ layer: "visitors", id: "b" }).components.skin.pose), "the added entity is not frozen");
    assert.throws(() => scene.get({ layer: "visitors", id: "a" }), /unknown entity/);
    const refused = scene.revision;
    assert.throws(() => scene.addEntity("visitors", visitor("b")), /already in layer/);
    assert.throws(() => scene.addEntity("world", box("lid", { parent: "nothing" })), /missing parent/);
    assert.throws(() => scene.addEntity("world", { ...visitor("ghost"), components: { skin: { body: "none", pose: poses.rest } } }), /missing bodies entry/);
    assert.throws(() => scene.addEntity("visitors", { ...visitor("bad"), components: { skin: { body: BODY, pose: { ...poses.rest, rootMatrix: [1] } } } }), /rootMatrix/);
    assert.throws(() => scene.addEntity("nowhere", box("x")), /unknown layer/);
    scene.addEntity("world", box("lid", { parent: "crate" }));
    assert.throws(() => scene.removeEntity({ layer: "world", id: "crate" }), /is the parent of lid/);
    assert.throws(() => scene.removeEntity({ layer: "world", id: "gone" }), /unknown entity/);
    assert.equal(scene.revision, refused + 1, "a refused add or remove changed the Scene");
    assert.equal(scene.find({ layer: "visitors" }).length, 1, "a refused add put an entity in the layer");
});

await check("add-entity", "An entity added to a shown layer is drawn in place: a skinned one gets its body built once, in its pose", async () => {
    const { adapter, bound } = recordedAdapter(), scene = sceneWith(["a"]), view = createSceneView(adapter, scene);
    const floor = drawnObject(view, "world", "floor"), seen = scene.revision;
    scene.addEntity("visitors", visitor("b", poses.bent));
    scene.addEntity("world", box("crate", { translation: [1, 0, 0] }));
    assert.equal(view.apply(scene.changes(seen)), true, "an added entity rebuilt the view");
    assert.ok(drawnBody(view, "b"), "the added skinned entity is not drawn");
    const off = farthest(drawnPoints(view, "b"), expectedPoints(poses.bent));
    assert.ok(off < EPSILON, `the added skinned entity is drawn ${off} m from its pose`);
    assert.equal(bound.length, 2, `the added body was built ${bound.length - 1} times, not once`);
    assert.ok(drawnObject(view, "world", "crate"), "the added world entity is not drawn");
    assert.equal(drawnObject(view, "world", "floor"), floor, "the world was rebuilt for an added entity");
    assert.deepEqual(drawnRefs(view), ["visitors/a", "visitors/b", "world/crate", "world/floor"]);
    view.dispose(); adapter.dispose();
});

await check("remove-entity", "An entity removed is freed once in place and nothing is drawn for it", async () => {
    const { adapter, bound, freed } = recordedAdapter(), scene = sceneWith(["a", "b"]);
    scene.addEntity("world", box("crate"));
    const view = createSceneView(adapter, scene), [a, b] = bound, crate = disposalsUnder(drawnObject(view, "world", "crate"));
    const floor = drawnObject(view, "world", "floor"), seen = scene.revision;
    scene.removeEntity({ layer: "visitors", id: "b" });
    scene.removeEntity({ layer: "world", id: "crate" });
    assert.equal(view.apply(scene.changes(seen)), true, "a removed entity rebuilt the view");
    assert.equal(drawnBody(view, "b"), null, "the removed skinned entity is still drawn");
    assert.deepEqual(freed.get(b), { calls: 1, freed: 1 }, "the removed body was not freed once");
    assert.equal(freed.has(a), false, "the body that stayed was freed");
    assert.equal(drawnObject(view, "world", "crate"), null, "the removed world entity is still drawn");
    assert.ok(crate.size > 0 && [...crate.values()].every((count) => count === 1), "the removed world entity's geometry or material was not freed once");
    assert.equal(drawnObject(view, "world", "floor"), floor, "the world was rebuilt for a removed entity");
    assert.equal(skinnedIn(view.root).length, skinnedIn(a.root).length, "a skinned mesh other than the staying body is drawn");
    view.dispose(); adapter.dispose();
    assert.deepEqual(freed.get(b), { calls: 1, freed: 1 }, "the removed body was freed again when the view went");
    assert.ok([...crate.values()].every((count) => count === 1), "the removed world entity's resources were freed again when the view went");
});

await check("late-membership", "A view started from revision 0 after adds and removes draws what the step-by-step view draws", async () => {
    const scene = sceneWith(["a"]), { adapter } = recordedAdapter(), stepped = createSceneView(adapter, scene);
    const step = (change) => { const seen = scene.revision; change(); assert.equal(stepped.apply(scene.changes(seen)), true, "an add or remove rebuilt the view"); };
    step(() => scene.addEntity("visitors", visitor("b")));
    step(() => scene.addEntity("world", box("crate")));
    step(() => scene.removeEntity({ layer: "visitors", id: "a" }));
    step(() => { scene.addEntity("visitors", visitor("c")); scene.writePose({ layer: "visitors", id: "c" }, poses.bent); });
    step(() => scene.addEntity("world", { id: "marker", name: "marker", parent: null, transform: { ...IDENTITY, translation: [2, 0, 1] }, components: { camera: { type: "perspective", yfov: 0.8, znear: 0.1, zfar: 100 } }, source: null, extras: {} }));
    step(() => scene.addEntity("world", box("held", { parent: "marker", translation: [0, 1, 0] })));
    step(() => scene.removeEntity({ layer: "world", id: "crate" }));
    const late = createSceneView(recordedAdapter().adapter, scene);
    const expected = ["visitors/b", "visitors/c", "world/floor", "world/held", "world/marker"];
    assert.deepEqual({ stepped: drawnRefs(stepped), late: drawnRefs(late) }, { stepped: expected, late: expected }, "the step-by-step view or the late view does not draw the Scene's entities");
    for (const view of [stepped, late]) {
        view.root.updateMatrixWorld(true);
        const held = drawnObject(view, "world", "held").matrixWorld.toArray(), want = scene.worldMatrix({ layer: "world", id: "held" });
        assert.ok(held.every((value, i) => Math.abs(value - want[i]) < EPSILON), `${view === late ? "the late view" : "the step-by-step view"} places a child of an added entity at ${held.slice(12, 15)}, not ${want.slice(12, 15)}`);
    }
    for (const [id, pose] of [["b", poses.rest], ["c", poses.bent]]) {
        const off = farthest(drawnPoints(stepped, id), drawnPoints(late, id)), want = farthest(drawnPoints(late, id), expectedPoints(pose));
        assert.ok(off < EPSILON && want < EPSILON, `${id} is drawn ${off} m apart in the two views, ${want} m from its pose in the late view`);
    }
    stepped.dispose(); late.dispose();
});

await check("hidden-membership", "An entity added to or removed from a hidden layer draws nothing and builds no body", async () => {
    const { adapter, bound, freed } = recordedAdapter(), scene = sceneWith(["a"], { visible: false });
    scene.addLayer({ ...worldLayer(), entities: [] }, { name: "props", visible: false });
    const view = createSceneView(adapter, scene), seen = scene.revision;
    scene.addEntity("visitors", visitor("b"));
    scene.removeEntity({ layer: "visitors", id: "a" });
    scene.addEntity("props", box("crate"));
    assert.equal(view.apply(scene.changes(seen)), true, "an add or remove in a hidden layer rebuilt the view");
    assert.deepEqual(drawnRefs(view), ["world/floor"], "an add or remove in a hidden layer draws something");
    assert.equal(bound.length, 0, "a body was built for an entity of a hidden layer");
    assert.equal(skinnedIn(view.root).length, 0, "a hidden layer draws a skinned mesh");
    const shownAt = scene.revision;
    scene.setLayerVisible("visitors", true);
    assert.equal(view.apply(scene.changes(shownAt)), true, "showing the visitors layer rebuilt the view");
    assert.deepEqual(drawnRefs(view), ["visitors/b", "world/floor"], "shown again, the visitors layer does not draw its entities as they now are");
    assert.equal(bound.length, 1);
    view.dispose(); adapter.dispose();
    assert.ok([...freed.values()].every((entry) => entry.calls === 1 && entry.freed === 1), "a body was not freed once");
});

// Sections 14 and 15: an image written in place, a pick that says where on the surface it landed, and the rulings for
// a second writer. The surface is src/fixtures/scene-view-kit/panel-surface.json; the X3D one textured-quad.x3d.json.
const readFixture = (name) => readFileSync(new URL(`./fixtures/scene-view-kit/${name}`, import.meta.url), "utf8");
const panel = JSON.parse(readFixture("panel-surface.json"), decodeTyped);
const { createSelect, createSensors, pickLink } = await import(`${ENGINE}interaction/sensors.mjs`);
const { x3dImporter } = await import(`${ENGINE}import/x3d/to-scene.mjs`);
const PANEL = { layer: "extensions", id: "panel" }, { width: W, height: H } = panel.image;
const UNLIT = { model: "unlit", colorSpace: "srgb", baseColorFactor: [1, 1, 1, 1], baseColorTexture: { texture: "face", texCoord: 0 }, doubleSided: false, alphaMode: "OPAQUE" };
/** A layer the application writes (a second writer's layer, section 15.1), empty: what it holds is added after load. */
const extensionsLayer = (entities = []) => ({ kind: "content", source: { uri: null, format: "application" }, navigation: null, environment: null,
    entities, assets: { geometries: {}, materials: {}, textures: {}, images: {} } });
const surface = ({ texcoords = true, shift = 0 } = {}) => ({ type: "mesh", mode: 4, dynamic: false, indices: panel.surface.indices,
    attributes: { POSITION: panel.surface.POSITION.map((v, i) => (i % 3 === 0 ? v + shift : v)), NORMAL: panel.surface.NORMAL, ...(texcoords ? { TEXCOORD_0: panel.surface.TEXCOORD_0 } : {}) } });
const pixelsOf = (width, height, paint) => { const pixels = new Uint8Array(width * height * 4); for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) pixels.set(paint(x, y), (y * width + x) * 4); return pixels; };
const thing = (id, components, { parent = null, translation = [0, 0, 0], ...more } = {}) => ({ id, name: id, parent, transform: { ...IDENTITY, translation }, components, source: null, extras: {}, ...more });
/** The world's floor and an extensions layer with the panel: a dynamic image begun with addAsset, its texture, an unlit material, the surface. */
function panelScene({ texcoords = true, components = {}, entity = {}, material = UNLIT, placement } = {}) {
    const scene = createScene();
    scene.addLayer(worldLayer(), { name: "world" });
    scene.addLayer(extensionsLayer(), { name: "extensions", ...(placement ? { placement } : {}) });
    scene.addAsset("extensions", "images", "face", { dynamic: true, width: W, height: H, pixels: pixelsOf(W, H, () => [0, 0, 255, 255]) });
    scene.addAsset("extensions", "textures", "face", { image: "face" });
    scene.addAsset("extensions", "materials", "panel", material);
    scene.addAsset("extensions", "geometries", "surface", surface({ texcoords }));
    scene.addEntity("extensions", thing("panel", { mesh: { primitives: [{ geometry: "surface", material: "panel" }] }, sensor: { type: "select", enabled: true }, ...components }, entity));
    return scene;
}
/** The Three.js module's adapter showing a Scene (revision 3), and one more sync: true when it was applied in place. */
const shown = (scene) => { const adapter = new OwnX3dRenderAdapter(THREE, {}); adapter.attachScene(scene); adapter.syncScene(); return adapter; };
const inPlace = (adapter) => { const before = adapter._view; adapter.syncScene(); return adapter._view === before; };
const along = (x, y) => ({ origin: [x, y, 5], direction: [0, 0, -1] });
const drawn = (object) => { for (let at = object; at; at = at.parent) if (!at.visible) return false; return !!object; };
const near = (a, b, within = 0.01) => a.length === b.length && a.every((v, i) => Math.abs(v - b[i]) < within);

await check("write-image", "scene.writeImage records one change of kind image and the drawn texture takes the new pixels in place: nothing is rebuilt", async () => {
    const scene = panelScene(), adapter = shown(scene), object = drawnObject(adapter._view, "extensions", "panel");
    const texture = object.material.map, floor = drawnObject(adapter._view, "world", "floor"), version = texture.version;
    const first = pixelsOf(W, H, (x, y) => [x * 30, y * 60, 0, 255]), second = pixelsOf(W, H, (x, y) => [255, x * 30, y * 60, 255]), before = scene.revision;
    assert.equal(scene.writeImage("extensions", "face", { width: W, height: H, pixels: first }), before + 1);
    scene.writeImage("extensions", "face", { width: W, height: H, pixels: second });
    const ref = { layer: "extensions", id: "face" };
    assert.deepEqual(scene.changes(before), [{ revision: before + 1, kind: "image", ref, component: "pixels" }, { revision: before + 2, kind: "image", ref, component: "pixels" }], "writeImage did not record one change of kind image");
    assert.equal(scene.asset("extensions", "images", "face").pixels, second, "the Scene copied the pixels it was handed");
    assert.equal(inPlace(adapter), true, "an image change rebuilt the view");
    assert.equal(drawnObject(adapter._view, "extensions", "panel"), object, "the surface was built again for an image change");
    assert.equal(drawnObject(adapter._view, "world", "floor"), floor, "the world was built again for an image change");
    assert.equal(object.material.map, texture, "the texture was replaced, not rewritten");
    assert.equal(texture.image.data, second, "the drawn texture does not hold the latest pixels");
    assert.equal(texture.version, version + 1, `two writes in one sync marked the texture for upload ${texture.version - version} times, not once`);
    const refused = scene.revision;
    assert.throws(() => scene.writeImage("extensions", "face", { width: W + 1, height: H, pixels: pixelsOf(W + 1, H, () => [0, 0, 0, 0]) }), /to change the size/);
    assert.throws(() => scene.writeImage("extensions", "face", { width: W, height: H, pixels: new Uint8Array(3) }), /expected \d+ bytes/);
    scene.addAsset("extensions", "images", "still", { bytes: new Uint8Array([1]), mimeType: "image/png" });
    assert.throws(() => scene.writeImage("extensions", "still", { width: 1, height: 1, pixels: new Uint8Array(4) }), /not a dynamic image/);
    assert.equal(scene.revision, refused + 1, "a refused write changed the Scene");
    adapter.dispose();
});

await check("pick-uv", "A pick on the surface answers the point's uv within 0.01 and which primitive it hit", async () => {
    const scene = panelScene();
    scene.addAsset("extensions", "geometries", "beside", surface({ shift: 3 }));
    scene.addEntity("extensions", thing("pair", { mesh: { primitives: [{ geometry: "surface", material: "panel" }, { geometry: "beside", material: "panel" }] } }, { translation: [0, 3, 0] }));
    const adapter = shown(scene);
    for (const [x, y] of [[0.5, 0.25], [-0.9, 0.45], [0, -0.4]]) {
        const hit = adapter.pick({ ...along(x, y), allowed: [PANEL] }), want = [(x + 1) / 2, 0.5 - y];
        assert.ok(hit?.uv, `the pick at ${x}, ${y} answered no uv`);
        assert.ok(near(hit.uv, want), `the pick at ${x}, ${y} answered uv ${hit.uv}, not ${want}`);
        assert.equal(hit.primitive, 0, `the pick at ${x}, ${y} answered primitive ${hit.primitive}`);
    }
    const second = adapter.pick({ ...along(3.5, 3.25), allowed: [{ layer: "extensions", id: "pair" }] });
    assert.deepEqual(second?.ref, { layer: "extensions", id: "pair" }, "a mesh of two primitives cannot be picked");
    assert.equal(second.primitive, 1, `the second primitive was answered as primitive ${second.primitive}`);
    assert.ok(near(second.uv, [0.75, 0.25]), `the second primitive answered uv ${second.uv}`);
    adapter.dispose();
});

await check("pick-no-uv", "A surface with no texture coordinates answers no uv, whatever Three.js gives its own shapes", async () => {
    const scene = panelScene({ texcoords: false });
    scene.addAsset("extensions", "geometries", "block", { type: "box", size: [1, 1, 0.2] });
    scene.addAsset("extensions", "materials", "plain", { ...UNLIT, baseColorTexture: null });
    scene.addEntity("extensions", thing("block", { mesh: { primitives: [{ geometry: "block", material: "plain" }] } }, { translation: [3, 0, 0] }));
    const adapter = shown(scene);
    for (const [id, x] of [["panel", 0.5], ["block", 3]]) {
        const hit = adapter.pick({ ...along(x, 0.2), allowed: [{ layer: "extensions", id }] });
        assert.ok(hit, `the ${id} was not picked`);
        assert.ok(!Object.hasOwn(hit, "uv"), `the ${id}, which has no texture coordinates, answered uv ${hit.uv}`);
    }
    adapter.dispose();
});

await check("assets", "scene.addAsset and scene.removeAsset record their changes, refuse a key that exists and an asset in use, and the view applies them in place", async () => {
    // A second entity stays in the layer, so what is applied in place here is the asset changes alone.
    const scene = panelScene();
    scene.addAsset("extensions", "materials", "plain", { ...UNLIT, baseColorTexture: null });
    scene.addEntity("extensions", thing("stays", { mesh: { primitives: [{ geometry: "surface", material: "plain" }] } }, { translation: [0, 3, 0] }));
    const adapter = shown(scene), floor = drawnObject(adapter._view, "world", "floor"), before = scene.revision;
    assert.equal(scene.addAsset("extensions", "images", "spare", { dynamic: true, width: 2, height: 2 }), before + 1);
    assert.equal(scene.removeAsset("extensions", "images", "spare"), before + 2);
    assert.deepEqual(scene.changes(before), [{ revision: before + 1, kind: "asset-added", ref: { layer: "extensions", id: "spare" }, component: "images" },
        { revision: before + 2, kind: "asset-removed", ref: { layer: "extensions", id: "spare" }, component: "images" }], "addAsset and removeAsset did not record one change each");
    const refused = scene.revision;
    assert.throws(() => scene.addAsset("extensions", "images", "face", { dynamic: true, width: 1, height: 1 }), /already exists/);
    assert.throws(() => scene.addAsset("extensions", "bodies", "b", descriptor), /is not "geometries"/);
    assert.throws(() => scene.addAsset("extensions", "textures", "t", { image: "none" }), /missing image/);
    assert.throws(() => scene.addAsset("extensions", "materials", "m", { ...UNLIT, baseColorTexture: { texture: "none", texCoord: 0 } }), /missing texture/);
    assert.throws(() => scene.addAsset("extensions", "materials", "m", { ...UNLIT, model: "toon" }), /is not "pbr", "classic" or "unlit"/);
    for (const [kind, key, user] of [["images", "face", 'textures "face"'], ["textures", "face", 'materials "panel"'], ["materials", "panel", 'entity "panel"'], ["geometries", "surface", 'entity "panel"']]) {
        assert.throws(() => scene.removeAsset("extensions", kind, key), new RegExp(`still used by ${user}`), `removing ${kind} ${key}, which ${user} uses, was not refused`);
    }
    assert.throws(() => scene.removeAsset("extensions", "images", "gone"), /unknown images asset/);
    assert.equal(scene.revision, refused, "a refused add or remove changed the Scene");
    const old = drawnObject(adapter._view, "extensions", "panel").material.map;
    scene.removeEntity(PANEL);
    for (const [kind, key] of [["materials", "panel"], ["textures", "face"], ["images", "face"]]) scene.removeAsset("extensions", kind, key);
    assert.equal(inPlace(adapter), true, "removing assets rebuilt the view");
    scene.addAsset("extensions", "images", "face", { dynamic: true, width: 2, height: 2, pixels: pixelsOf(2, 2, () => [255, 0, 0, 255]) });
    scene.addAsset("extensions", "textures", "face", { image: "face" });
    scene.addAsset("extensions", "materials", "panel", UNLIT);
    scene.addEntity("extensions", thing("panel", { mesh: { primitives: [{ geometry: "surface", material: "panel" }] } }));
    assert.equal(inPlace(adapter), true, "adding assets rebuilt the view");
    const map = drawnObject(adapter._view, "extensions", "panel")?.material.map;
    assert.ok(map && map !== old && map.image.width === 2 && map.image.data[0] === 255, "the asset added again under the same key is drawn from what the view cached for the old one");
    assert.equal(drawnObject(adapter._view, "world", "floor"), floor, "the world was built again for an asset change");
    adapter.dispose();
});

await check("attach", "An entity attached to another layer's entity follows its world matrix, not its own layer's placement, and is not drawn or picked while the target is gone or hidden", async () => {
    const scene = createScene(), POST = { layer: "world", id: "post" };
    scene.addLayer({ ...worldLayer(), entities: [...worldLayer().entities, box("post", { translation: [3, 1, 0] })] }, { name: "world", placement: { ...IDENTITY, translation: [0, 0, -2] } });
    scene.addLayer(extensionsLayer(), { name: "extensions", placement: { ...IDENTITY, translation: [10, 0, 0] } });
    scene.addAsset("extensions", "geometries", "surface", surface());
    scene.addAsset("extensions", "materials", "plain", { ...UNLIT, baseColorTexture: null });
    const sign = thing("panel", { mesh: { primitives: [{ geometry: "surface", material: "plain" }] } }, { translation: [0, 1, 0], attach: POST });
    scene.addEntity("extensions", sign);
    const at = () => scene.worldMatrix(PANEL)?.slice(12, 15);
    assert.deepEqual(at(), [3, 2, -2], "the attached entity's world matrix does not follow its target");
    const adapter = shown(scene), placed = () => { const object = drawnObject(adapter._view, "extensions", "panel"); object.updateMatrixWorld(true); return object; };
    assert.ok(near(placed().matrixWorld.toArray(), scene.worldMatrix(PANEL), 1e-6), "the attached entity is not drawn where scene.worldMatrix places it");
    scene.write(POST, "transform", { ...IDENTITY, translation: [4, 1, 0] });
    assert.equal(inPlace(adapter), true, "moving the target rebuilt the view");
    assert.deepEqual(at(), [4, 2, -2]);
    assert.ok(near(placed().matrixWorld.toArray(), scene.worldMatrix(PANEL), 1e-6), "the attached entity did not follow its target");
    assert.ok(drawn(placed()) && adapter.pick({ origin: [4.5, 2.25, 5], direction: [0, 0, -1], allowed: [PANEL] }), "the attached entity is not drawn or not picked");
    scene.removeEntity(POST);
    assert.equal(inPlace(adapter), true, "removing the target rebuilt the view");
    assert.ok(scene.get(PANEL), "the attached entity left the Scene with its target");
    assert.equal(scene.worldMatrix(PANEL), null, "an entity whose target is gone has a world matrix");
    assert.equal(drawn(placed()), false, "the attached entity is drawn while its target is gone");
    assert.equal(adapter.pick({ origin: [4.5, 2.25, 5], direction: [0, 0, -1], allowed: [PANEL] }), null, "the attached entity is picked while its target is gone");
    assert.throws(() => scene.addEntity("world", { ...box("post"), attach: PANEL }), /leads back to itself/);
    scene.addEntity("world", box("post", { translation: [3, 1, 0] }));
    assert.equal(inPlace(adapter), true);
    assert.ok(drawn(placed()), "the attached entity is not drawn when its target comes back");
    scene.setLayerVisible("world", false);
    adapter.syncScene();
    assert.equal(drawn(placed()), false, "the attached entity is drawn while its target's layer is hidden");
    assert.equal(adapter.pick({ origin: [3.5, 2.25, 5], direction: [0, 0, -1], allowed: [PANEL] }), null, "the attached entity is picked while its target's layer is hidden");
    assert.throws(() => scene.addEntity("extensions", { ...sign, id: "child", parent: "panel" }), /only an entity with no parent may attach/);
    assert.throws(() => scene.addEntity("extensions", { ...sign, id: "lost", attach: { layer: "world", id: "nothing" } }), /attaches to a missing entity/);
    assert.throws(() => scene.addEntity("extensions", { ...sign, id: "self", attach: { layer: "extensions", id: "self" } }), /attaches to a missing entity/);
    assert.throws(() => scene.addLayer(extensionsLayer([{ ...sign, id: "a", attach: { layer: "loop", id: "b" } }, { ...sign, id: "b", attach: { layer: "loop", id: "a" } }]), { name: "loop" }), /leads back to itself/);
    adapter.dispose();
});

await check("unlit", "The unlit model is drawn as its factor times its texture, which light and tone mapping do not change, with glTF's alpha modes", async () => {
    for (const [alphaMode, more] of [["OPAQUE", {}], ["BLEND", {}], ["MASK", { alphaCutoff: 0.3 }]]) {
        const adapter = shown(panelScene({ material: { ...UNLIT, baseColorFactor: [0.2, 0.4, 0.6, 0.5], alphaMode, ...more } }));
        const material = drawnObject(adapter._view, "extensions", "panel").material;
        assert.ok(material.isMeshBasicMaterial && material.toneMapped === false, `light or tone mapping changes the unlit surface (${material.type}, toneMapped ${material.toneMapped})`);
        assert.ok(near(material.color.toArray(), [0.2, 0.4, 0.6], 1e-6) && material.opacity === 0.5, "the unlit colour is not its factor");
        assert.equal(material.map?.name, "face", "the unlit surface does not draw its texture");
        assert.equal(material.transparent, alphaMode === "BLEND", `${alphaMode}: transparent ${material.transparent}`);
        assert.equal(material.alphaTest, alphaMode === "MASK" ? 0.3 : 0, `${alphaMode}: alphaTest ${material.alphaTest}`);
        adapter.dispose();
    }
    const scene = createScene();
    scene.addLayer(extensionsLayer(), { name: "extensions" });
    assert.throws(() => scene.addAsset("extensions", "materials", "m", { ...UNLIT, baseColorTexture: null, alphaMode: "SOMETIMES" }), /alphaMode/);
    assert.throws(() => scene.addAsset("extensions", "materials", "m", { ...UNLIT, baseColorTexture: null, baseColorFactor: [2, 0, 0, 1] }), /baseColorFactor/);
    assert.throws(() => scene.addLayer({ ...worldLayer(), assets: { ...worldLayer().assets, materials: { bad: { ...UNLIT, doubleSided: "yes" } } } }, { name: "w" }), /doubleSided/);
});

await check("billboard", "A billboard is turned to the camera it is drawn with, writes nothing to the Scene, and is picked as drawn", async () => {
    const camera = (position) => { const made = new THREE.PerspectiveCamera(); made.position.fromArray(position); made.lookAt(0, 0, 0); made.updateMatrixWorld(true); return made; };
    const facing = (object) => new THREE.Vector3().setFromMatrixColumn(object.matrixWorld, 2).normalize().toArray();
    const scene = panelScene({ components: { billboard: { axis: [0, 1, 0] } } }), adapter = shown(scene), view = adapter._view, object = drawnObject(view, "extensions", "panel");
    const across = { origin: [5, 0.25, 0.5], direction: [-1, 0, 0], allowed: [PANEL] }, before = scene.revision;
    assert.equal(adapter.pick(across), null, "the surface is picked edge-on before it is drawn");
    view.root.onBeforeRender(null, view.root, camera([5, 3, 0]));
    assert.ok(near(facing(object), [1, 0, 0], 1e-6), `the billboard did not turn about its axis to the camera: it faces ${facing(object)}`);
    assert.equal(scene.revision, before, "turning the billboard wrote to the Scene");
    assert.ok(near(scene.worldMatrix(PANEL), [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1], 1e-12), "scene.worldMatrix answers with the turn");
    const hit = adapter.pick(across);
    assert.ok(hit && near(hit.uv, [0.25, 0.25]), `the turned surface is not picked as drawn (${JSON.stringify(hit?.uv)})`);
    const free = panelScene({ components: { billboard: { axis: null } } }), freeAdapter = shown(free), freeView = freeAdapter._view;
    freeView.root.onBeforeRender(null, freeView.root, camera([0, 5, 5]));
    assert.ok(near(facing(drawnObject(freeView, "extensions", "panel")), [0, Math.SQRT1_2, Math.SQRT1_2], 1e-6), "a billboard with no axis does not face the camera");
    assert.throws(() => panelScene({ components: { billboard: { axis: [0, 0, 0] } } }), /billboard.axis/);
    adapter.dispose(); freeAdapter.dispose();
});

await check("select", "A second writer's layer holds only select sensors; a press and a release on the same entity give one select event, and nothing else leaves Interaction for that layer", async () => {
    const scene = panelScene();
    scene.addEntity("extensions", thing("other", { mesh: { primitives: [{ geometry: "surface", material: "panel" }] }, sensor: { type: "select", enabled: true } }, { translation: [0, 2, 0] }));
    scene.addEntity("extensions", thing("asleep", { mesh: { primitives: [{ geometry: "surface", material: "panel" }] }, sensor: { type: "select", enabled: false } }, { translation: [0, -2, 0] }));
    const proximity = { type: "proximity", center: [0, 0, 0], size: [1, 1, 1], enabled: true }, refused = scene.revision;
    assert.throws(() => scene.addEntity("extensions", thing("near", { sensor: proximity })), /may hold only "select" sensors/);
    assert.throws(() => scene.addLayer(extensionsLayer([thing("near", { sensor: proximity })]), { name: "more" }), /may hold only "select" sensors/);
    assert.throws(() => scene.addEntity("extensions", thing("half", { sensor: { type: "select" } })), /sensor.enabled/);
    assert.equal(scene.revision, refused, "a refused sensor changed the Scene");
    scene.addEntity("world", thing("button", { sensor: { type: "select", enabled: true } }));
    scene.addEntity("world", thing("door", { sensor: proximity }));
    createSensors(scene, { layer: "world" }).dispose();
    const adapter = shown(scene), select = createSelect(scene, adapter, { layer: "extensions" });
    assert.throws(() => createSensors(scene, { layer: "extensions" }), /select events only/);
    assert.throws(() => pickLink(scene, adapter, { ...along(0.5, 0.25), allowedIds: ["panel"] }, { layer: "extensions" }), /select events only/);
    assert.equal(select.press(along(0.5, 0.25)), undefined, "a press gave something out");
    const event = select.release(along(0.5, 0.25));
    assert.deepEqual(Object.keys(event ?? {}), ["type", "ref", "point", "uv", "primitive", "distance"], "a press and release on the panel did not give one select event");
    assert.equal(event.type, "select"); assert.deepEqual(event.ref, PANEL);
    assert.ok(near(event.uv, [0.75, 0.25]) && event.primitive === 0 && near(event.point, [0.5, 0.25, 0], 1e-6) && Math.abs(event.distance - 5) < 1e-6, `the select event says ${JSON.stringify(event)}`);
    assert.equal(select.release(along(0.5, 0.25)), null, "a release with no press gave an event");
    select.press(along(0.5, 0.25));
    assert.equal(select.release(along(0.5, 2.25)), null, "a press on one entity and a release on another gave an event");
    select.press(along(0.5, 0.25));
    assert.equal(select.release(along(8, 8)), null, "a release on nothing gave an event");
    select.press(along(0.5, -1.75));
    assert.equal(select.release(along(0.5, -1.75)), null, "an entity whose select sensor is off gave an event");
    scene.addAsset("world", "geometries", "surface", surface());
    scene.addEntity("world", thing("sign", { mesh: { primitives: [{ geometry: "surface", material: "grey" }] }, link: { url: ["/w/b/"], parameter: [], description: "", metadata: null } }, { translation: [0, 4, 1] }));
    adapter.syncScene();
    const linked = pickLink(scene, adapter, { origin: [0.5, 4.25, 5], direction: [0, 0, -1], allowedIds: ["sign"] }, { layer: "world" });
    assert.ok(linked && near(linked.uv, [0.75, 0.25]) && linked.primitive === 0, `pickLink does not pass the surface point through (${JSON.stringify(linked?.uv)})`);
    select.dispose(); adapter.dispose();
});

await check("x3d-texcoord", "uv starts at the top left: the textured X3D fixture's top left pixel is the one a pick at the quad's top left names", async () => {
    const text = readFixture("textured-quad.x3d.json"), document = JSON.parse(text).X3D.Scene["-children"][0].Shape;
    // The X3D importer: today it reads no texture coordinates and refuses the textured shape whole, so nothing it writes
    // carries TEXCOORD_0 from the bottom left. When it reads them, its TEXCOORD_0 must start at the top left.
    let imported = null, refusal = null;
    try { imported = await x3dImporter.import({ text }, { options: { name: "world" } }); } catch (error) { refusal = error; }
    if (imported) {
        const written = Object.values(imported.layer.assets.geometries).find((g) => g.attributes?.TEXCOORD_0);
        assert.ok(written, "the X3D importer read the textured quad and wrote no TEXCOORD_0");
        assert.ok(near([...written.attributes.TEXCOORD_0.slice(0, 2)], [0, 0], 1e-6), `the X3D importer wrote the top left corner's TEXCOORD_0 as ${written.attributes.TEXCOORD_0.slice(0, 2)}`);
    } else assert.match(refusal.message, /-texture: unsupported field|-geometry|IndexedFaceSet/, `the X3D importer refused the textured quad for another reason: ${refusal.message}`);
    // The rule an importer from X3D follows (section 15.5), applied by hand to the fixture: t becomes 1 - t, and the
    // PixelTexture's rows (bottom first) become the Scene's rows (top first).
    const face = document["-geometry"].IndexedFaceSet, points = face["-coord"].Coordinate["@point"], st = face["-texCoord"].TextureCoordinate["@point"];
    const [width, height, , ...values] = document["-appearance"].Appearance["-texture"].PixelTexture["@image"];
    const pixels = new Uint8Array(width * height * 4);
    values.forEach((value, i) => { const row = height - 1 - Math.floor(i / width), at = (row * width + (i % width)) * 4; pixels.set([value >>> 24, (value >>> 16) & 255, (value >>> 8) & 255, value & 255], at); });
    const scene = createScene();
    scene.addLayer(extensionsLayer(), { name: "extensions" });
    scene.addAsset("extensions", "images", "face", { dynamic: true, width, height, pixels });
    scene.addAsset("extensions", "textures", "face", { image: "face" });
    scene.addAsset("extensions", "materials", "panel", UNLIT);
    scene.addAsset("extensions", "geometries", "quad", { type: "mesh", mode: 4, dynamic: false, indices: Uint16Array.from([0, 1, 2, 0, 2, 3]),
        attributes: { POSITION: Float32Array.from(points), TEXCOORD_0: Float32Array.from(st.map((v, i) => (i % 2 ? 1 - v : v))) } });
    scene.addEntity("extensions", thing("panel", { mesh: { primitives: [{ geometry: "quad", material: "panel" }] } }));
    const adapter = shown(scene), named = (hit) => { const x = Math.min(width - 1, Math.floor(hit.uv[0] * width)), y = Math.min(height - 1, Math.floor(hit.uv[1] * height)); return [...pixels.slice((y * width + x) * 4, (y * width + x) * 4 + 4)]; };
    for (const [x, y, colour, name] of [[-0.95, 0.45, [255, 0, 0, 255], "red, the top left"], [0.95, -0.45, [0, 255, 0, 255], "green, the bottom right"]]) {
        const hit = adapter.pick({ ...along(x, y), allowed: [PANEL] });
        assert.deepEqual(named(hit), colour, `a pick at ${x}, ${y} answered uv ${hit?.uv}, which names pixel ${named(hit)}, not ${name}`);
    }
    adapter.dispose();
});

await check("image-size", "A dynamic image begins with addAsset, clear when it has no pixels, 1 to 1024 pixels a side, and is drawn with linear filtering, clamped, with no smaller copies", async () => {
    const scene = createScene();
    scene.addLayer(extensionsLayer(), { name: "extensions" });
    scene.addAsset("extensions", "images", "clear", { dynamic: true, width: 3, height: 5 });
    const clear = scene.asset("extensions", "images", "clear").pixels;
    assert.ok(clear instanceof Uint8Array && clear.length === 60 && clear.every((v) => v === 0), "an image added without pixels is not clear");
    const handed = pixelsOf(1024, 1, () => [1, 2, 3, 4]);
    scene.addAsset("extensions", "images", "wide", { dynamic: true, width: 1024, height: 1, pixels: handed });
    assert.equal(scene.asset("extensions", "images", "wide").pixels, handed, "the Scene copied the pixels it was handed");
    scene.addAsset("extensions", "images", "dot", { dynamic: true, width: 1, height: 1 });
    const refused = scene.revision;
    for (const [size, why] of [[[1025, 1], "1025 wide"], [[1, 1025], "1025 high"], [[0, 4], "0 wide"], [[2.5, 2], "2.5 wide"]]) {
        assert.throws(() => scene.addAsset("extensions", "images", `bad-${why}`, { dynamic: true, width: size[0], height: size[1] }), /1 to 1024 pixels a side/, `an image ${why} was not refused`);
    }
    assert.throws(() => scene.addAsset("extensions", "images", "short", { dynamic: true, width: 2, height: 2, pixels: new Uint8Array(15) }), /expected 16 bytes/);
    assert.throws(() => scene.addAsset("extensions", "images", "plain", { dynamic: true, width: 1, height: 1, pixels: [0, 0, 0, 0] }), /Uint8Array/);
    assert.throws(() => scene.addLayer({ ...extensionsLayer(), assets: { geometries: {}, materials: {}, textures: {}, images: { late: { dynamic: true, width: 1, height: 1 } } } }, { name: "more" }), /begins with scene.addAsset/);
    assert.equal(scene.revision, refused, "a refused image changed the Scene");
    const adapter = shown(panelScene()), texture = drawnObject(adapter._view, "extensions", "panel").material.map;
    assert.ok(texture.isDataTexture && texture.magFilter === THREE.LinearFilter && texture.minFilter === THREE.LinearFilter, "the dynamic image is not drawn with linear filtering");
    assert.ok(texture.wrapS === THREE.ClampToEdgeWrapping && texture.wrapT === THREE.ClampToEdgeWrapping && texture.generateMipmaps === false && texture.flipY === false, "the dynamic image is not clamped, or has smaller copies, or is flipped");
    adapter.dispose();
});

// Section 16, items 12 to 14: a pick always answers primitive; a skinned entity's world matrix is its pose's rootMatrix;
// an application layer that fills or empties is applied in place.
await check("pick-primitive", "A pick always answers which primitive it hit, with or without texture coordinates; only uv is left out", async () => {
    const scene = panelScene({ texcoords: false });
    scene.addAsset("extensions", "geometries", "beside", surface({ texcoords: false, shift: 3 }));
    scene.addAsset("extensions", "geometries", "block", { type: "box", size: [1, 1, 0.2] });
    scene.addAsset("extensions", "materials", "plain", { ...UNLIT, baseColorTexture: null });
    scene.addEntity("extensions", thing("pair", { mesh: { primitives: [{ geometry: "surface", material: "plain" }, { geometry: "beside", material: "plain" }] } }, { translation: [0, 3, 0] }));
    scene.addEntity("extensions", thing("block", { mesh: { primitives: [{ geometry: "block", material: "plain" }] } }, { translation: [3, 0, 0] }));
    const adapter = shown(scene);
    for (const [id, x, y, want] of [["panel", 0.5, 0.2, 0], ["pair", 0.5, 3.25, 0], ["pair", 3.5, 3.25, 1], ["block", 3, 0.2, 0]]) {
        const hit = adapter.pick({ ...along(x, y), allowed: [{ layer: "extensions", id }] });
        assert.ok(hit, `the ${id} was not picked at ${x}, ${y}`);
        assert.ok(Object.hasOwn(hit, "primitive"), `the ${id}, which has no texture coordinates, answered no primitive at ${x}, ${y}`);
        assert.equal(hit.primitive, want, `the ${id} at ${x}, ${y} answered primitive ${hit.primitive}, not ${want}`);
        assert.ok(!Object.hasOwn(hit, "uv"), `the ${id}, which has no texture coordinates, answered uv ${hit.uv}`);
    }
    adapter.dispose();
});

await check("skin-world-matrix", "scene.worldMatrix of a skinned entity answers its latest pose's rootMatrix, and an entity attached to it follows where it is drawn", async () => {
    const scene = createScene(), A = { layer: "visitors", id: "a" }, BADGE = { layer: "extensions", id: "badge" };
    const at = (x, z) => ({ ...structuredClone(poses.rest), rootMatrix: [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, x, 0, z, 1] });
    scene.addLayer(worldLayer(), { name: "world" });
    scene.addLayer({ ...visitorsLayer([]), entities: [{ ...visitor("a", at(2, 1)), transform: { ...IDENTITY, translation: [7, 7, 7] } }] }, { name: "visitors", placement: { ...IDENTITY, translation: [0, 0, -5] } });
    assert.deepEqual(scene.worldMatrix(A), at(2, 1).rootMatrix, "scene.worldMatrix of a skinned entity answers the entity's transform, not its pose's rootMatrix");
    scene.writePose(A, at(-3, 4));
    assert.deepEqual(scene.worldMatrix(A), at(-3, 4).rootMatrix, "scene.worldMatrix of a skinned entity does not follow its latest pose's rootMatrix");
    scene.addLayer(extensionsLayer(), { name: "extensions" });
    scene.addAsset("extensions", "geometries", "surface", surface());
    scene.addAsset("extensions", "materials", "plain", { ...UNLIT, baseColorTexture: null });
    scene.addEntity("extensions", thing("badge", { mesh: { primitives: [{ geometry: "surface", material: "plain" }] } }, { translation: [0, 1, 0], attach: A }));
    assert.ok(near(scene.worldMatrix(BADGE).slice(12, 15), [-3, 1, 4]), `the badge attached to the avatar is at ${scene.worldMatrix(BADGE).slice(12, 15)}, not on its pose's rootMatrix`);
    const adapter = shown(scene), where = () => { const object = drawnObject(adapter._view, "extensions", "badge"); object.updateWorldMatrix(true, false); return new THREE.Vector3().setFromMatrixPosition(object.matrixWorld).toArray(); };
    assert.ok(near(where(), [-3, 1, 4]), `the badge attached to the avatar is drawn at ${where()}, not on its pose's rootMatrix`);
    scene.writePose(A, at(5, 0));
    assert.equal(inPlace(adapter), true, "a pose change rebuilt the view");
    assert.ok(near(where(), [5, 1, 0]), `after a new pose the badge attached to the avatar is drawn at ${where()}, not on its pose's rootMatrix`);
    adapter.dispose();
});

await check("application-layer-in-place", "The first entity added to an empty application layer, and the last one removed, are applied in place: the view is not rebuilt", async () => {
    const scene = createScene();
    scene.addLayer(worldLayer(), { name: "world" });
    scene.addLayer(extensionsLayer(), { name: "extensions" });
    scene.addAsset("extensions", "geometries", "surface", surface());
    scene.addAsset("extensions", "materials", "plain", { ...UNLIT, baseColorTexture: null });
    const panelEntity = () => thing("panel", { mesh: { primitives: [{ geometry: "surface", material: "plain" }] } });
    const adapter = shown(scene), floor = drawnObject(adapter._view, "world", "floor");
    scene.addEntity("extensions", panelEntity());
    assert.equal(inPlace(adapter), true, "the first entity added to an empty application layer rebuilt the view");
    assert.ok(drawn(drawnObject(adapter._view, "extensions", "panel")), "the first entity added to an empty application layer is not drawn");
    scene.removeEntity(PANEL);
    assert.equal(inPlace(adapter), true, "the last entity removed from an application layer rebuilt the view");
    assert.equal(drawnObject(adapter._view, "extensions", "panel"), null, "the last entity removed from an application layer is still drawn");
    scene.addEntity("extensions", panelEntity());
    assert.equal(inPlace(adapter), true, "an entity added again to the emptied application layer rebuilt the view");
    scene.setLayerVisible("extensions", false);
    assert.equal(inPlace(adapter), true, "hiding the application layer rebuilt the view");
    assert.equal(drawnObject(adapter._view, "extensions", "panel"), null, "the hidden application layer is still drawn");
    scene.setLayerVisible("extensions", true);
    assert.equal(inPlace(adapter), true, "showing the application layer again rebuilt the view");
    assert.ok(drawn(drawnObject(adapter._view, "extensions", "panel")), "the application layer shown again does not draw its entity");
    assert.equal(drawnObject(adapter._view, "world", "floor"), floor, "the world was built again while the application layer filled and emptied");
    adapter.dispose();
});

const VIEW = "runtime/scene-core/public/render/three/scene-view.mjs", SCENE = "runtime/scene-core/public/scene/scene.mjs";
const ADAPTER = "runtime/scene-core/public/x3d/own-x3d-render-adapter.mjs", SENSORS = "runtime/scene-core/public/interaction/sensors.mjs";
const fault = (statement, name, file, find, replace, expect, more = []) => ({ statement, name, expect, edits: [{ file, find, replace }, ...more.map((edit) => ({ file, ...edit }))] });
await finish({ checkFile: "src/scene-view-kit-check.mjs", faults: [
    fault("bent-pose", "a written pose is not applied", VIEW, "adapter.setSkinPose(body.binding, scene.get(ref).components.skin.pose);", "void body;", /bent pose is drawn/),
    fault("late-view", "a new body is drawn in its bind pose, not its latest pose", VIEW, "adapter.setSkinPose(binding, entity.components.skin.pose);", "void entity;", /late view/),
    fault("hidden-layer", "mover layers are drawn whether shown or hidden", VIEW, "const shownMovers = () => shown().filter(isMoverLayer);", "const shownMovers = () => scene.layers().filter(isMoverLayer);", /hidden visitors layer is drawn/),
    fault("freed-once", "the body of an entity that goes is dropped, not freed", VIEW, "if (!keep) freeBody(body);", "if (!keep) bodies.delete(key(body.ref));", /entity that went was not freed once/),
    fault("write-pose", "writePose records an entity change", SCENE, `return record("pose", { layer: ref.layer, id: entity.id }, "skin");`, `return record("entity", { layer: ref.layer, id: entity.id }, "skin");`, /kind pose/),
    fault("entity-records", "removeEntity records an entity change", SCENE, `return record("entity-removed", { layer: ref.layer, id: entity.id });`, `return record("entity", { layer: ref.layer, id: entity.id });`, /entity-removed/),
    fault("add-entity", "an added entity does not make the view build its body", VIEW, `change.kind.startsWith("layer-") || MEMBERSHIP.includes(change.kind)) && !reconcile()`, `change.kind.startsWith("layer-")) && !reconcile()`, /added skinned entity is not drawn/),
    fault("remove-entity", "a removed world entity's objects stay in the view", VIEW, "for (const object of piece.added) object.removeFromParent();", "void piece.added;", /removed world entity is still drawn/),
    fault("late-membership", "a child added in place sits in its grandparent's frame", VIEW, "if (piece && !piece.own && !bodies.has(key(parentRef))) {", "if (false) {", /does not draw the Scene.s entities|places a child of an added entity/),
    fault("hidden-membership", "an entity added to a hidden layer is built", VIEW, "if (!layers.includes(change.ref.layer)) continue;", "if (!layers.includes(change.ref.layer) && !MEMBERSHIP.includes(change.kind)) continue;", /hidden layer draws something/, [{ find: "|| layerGroups.get(layer);", replace: "|| layerGroups.get(layer) || root;" }]),
    fault("write-image", "an image change is taken in and not written to the texture", VIEW, "for (const imageId of images) setPixels(imageId);", "void images;", /does not hold the latest pixels/),
    fault("pick-uv", "every pick answers primitive 0", ADAPTER, "primitive: hit.object.userData.primitive ?? 0 };", "primitive: 0 };", /answered as primitive 0/),
    fault("pick-no-uv", "a pick answers Three.js's own uv for a shape the Scene gave no texture coordinates", ADAPTER, "if (hit.uv && hit.object.geometry?.userData.texcoord)", "if (hit.uv)", /no texture coordinates, answered uv/),
    fault("assets", "removeAsset removes an asset that is still in use", SCENE, "if (user) throw new TypeError(", "if (false) throw new TypeError(", /uses, was not refused/),
    fault("attach", "an attached entity stays drawn when its target goes", VIEW, "anchor.group.visible = !!matrix;", "anchor.group.visible = true;", /drawn while its target is gone/),
    fault("unlit", "the unlit model is drawn by a lit material", VIEW, "new THREE.MeshBasicMaterial({ color: new THREE.Color().setRGB(r, g, b, THREE.LinearSRGBColorSpace)", "new THREE.MeshLambertMaterial({ color: new THREE.Color().setRGB(r, g, b, THREE.LinearSRGBColorSpace)", /light or tone mapping changes the unlit surface/),
    fault("billboard", "the view does not turn billboards when it is drawn", VIEW, "viewer = drawnWith.matrixWorld.clone(); face(viewer);", "void drawnWith;", /did not turn about its axis/),
    fault("select", "a release gives an event whatever the press hit", SENSORS, "if (!was || !found || found.ref.layer !== was.layer || found.ref.id !== was.id) return null;", "if (!was || !found) return null;", /release on another gave an event/),
    fault("x3d-texcoord", "the renderer answers uv from the bottom left", ADAPTER, "uv: [hit.uv.x, hit.uv.y]", "uv: [hit.uv.x, 1 - hit.uv.y]", /names pixel/),
    fault("image-size", "a dynamic image 1025 pixels a side is admitted", SCENE, "image[side] > IMAGE_SIDE)", "image[side] > IMAGE_SIDE + 1)", /1025 wide was not refused/),
    fault("pick-primitive", "primitive is answered only with uv", ADAPTER, "primitive: hit.object.userData.primitive ?? 0 };", "};", /answered no primitive/,
        [{ find: "Object.assign(answer, { uv: [hit.uv.x, hit.uv.y] });", replace: "Object.assign(answer, { uv: [hit.uv.x, hit.uv.y], primitive: hit.object.userData.primitive ?? 0 });" }]),
    fault("skin-world-matrix", "scene.worldMatrix places a skinned entity by its transform", SCENE, "if (skin) { layer.matrices.set(id, skin.pose.rootMatrix); return skin.pose.rootMatrix; }", "void skin;", /not its pose's rootMatrix/),
    fault("application-layer-in-place", "an application layer that fills or empties rebuilds the view", VIEW, 'return header.source?.format === "application" &&', 'return false && header.source?.format === "application" &&', /first entity added to an empty application layer rebuilt the view/),
    fault("swap-visitor", "the rebuild retires the skins the new view just bound", "runtime/scene-core/public/x3d/own-x3d-render-adapter.mjs", "...skins.map((skin) => () => this.disposeSkin(skin)),", "...[...this._skins].map((skin) => () => this.disposeSkin(skin)),", /live skins, not exactly one|nothing is drawn for the visitor|not the live skin's/),
] });
