// The portal preview of a renderer without Three.js (web/neutral-portal-preview.mjs): a destination's bounded preview becomes
// a Scene of its own, opened by the Scene Manager (openPreviewScene), with a layer for the destination and a layer for the
// preview's own grid and closed-portal discs.
//   node src/neutral-portal-preview-check.mjs
import assert from "node:assert/strict";
import { composeNeutralBoundedPreview } from "../web/neutral-portal-preview.mjs";
import { openPreviewScene } from "../runtime/scene-core/public/scene/manager.mjs";
import { wowImporter, readOslPrimitive } from "../runtime/scene-core/public/import/wow/to-scene.mjs";
import { nodeChecks } from "../tools/behavior/node-checks.mjs";

const { check, finish } = nodeChecks("neutral-portal-preview");
const at = (x, y, z) => [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, x, y, z, 1];
const authored = { authored_wow_content: true };
const loadImporter = async () => ({ importer: wowImporter, readPrimitive: readOslPrimitive });
const content = (extra = {}) => ({
    kind: "wow_bounded_preview", preview_kind: "nodes", revision: 7, destination: "/w/b/", arrival: 1, radius_m: 10,
    world_transform: at(5, 0, -2), join_in_preview: true, window_frame: { ground_center: [5, 0, 1] },
    nodes: [
        { id: 1, label: "Floor", matrix: at(0, 0, 0), spatialAssetURI: "osl-primitive:grid?size_m=8&divisions=4", extension: authored },
        { id: 2, label: "Box", matrix: at(1, 0.5, 0), spatialAssetURI: "osl-primitive:box?size_m=1", appearanceURI: "osl-color:2bd4ff", extension: {} },
        { id: 3, label: "Far portal", matrix: at(-4, 0, 0), closed: true, extension: {} },
        { id: 4, label: "Way back", matrix: at(0, 0, 3), closed: true, extension: {} },
    ],
    ...extra,
});
const entitiesOf = (scene, layer) => scene.find({ layer }).map((ref) => scene.get(ref));
const flat = async (extra) => (await composeNeutralBoundedPreview(content({ nodes: [], ...extra }), () => assert.fail("a flat preview reads no nodes"))).scene.layer("preview").environment.background.skyColor;

await check("nodes", "A destination's nodes become the preview layer, placed by its world transform, with default lights added only when it gives none", async () => {
    const { scene, source, revision, presentation } = await composeNeutralBoundedPreview(content(), loadImporter);
    assert.equal(source, "world_preview_nodes");
    assert.equal(revision, 7);
    assert.deepEqual(scene.layers(), ["preview", "preview-aids"], "two layers");
    assert.equal(scene.layer("preview").role, "world");
    assert.deepEqual([...scene.layer("preview").placement.translation], [5, 0, -2], "placed by the world transform");
    assert.equal(entitiesOf(scene, "preview").filter((e) => e.components.light?.type === "directional").length, 1, "one default key light");
    assert.equal(scene.layer("preview").environment.intensity, 0.65, "default ambient light");
    assert.deepEqual(presentation.node_ids, [1, 2, 3, 4]);

    const lit = content();
    lit.nodes.push({ id: 5, label: "Sun", matrix: at(0, 3, 0), spatialAssetURI: "osl-light:directional?intensity=0.5", extension: {} });
    const own = (await composeNeutralBoundedPreview(lit, loadImporter)).scene;
    assert.deepEqual(entitiesOf(own, "preview").filter((e) => e.components.light?.type === "directional").map((e) => e.id).filter((id) => id === "preview-default-key-light"), [], "a destination's own light replaces the default");
});

await check("aids", "The preview draws the destination's grid and a disc on each closed portal, but not on the way back", async () => {
    const { scene, presentation } = await composeNeutralBoundedPreview(content(), loadImporter);
    assert.equal(scene.layer("preview-aids").role, "application");
    assert.deepEqual(entitiesOf(scene, "preview-aids").map((e) => e.id).sort(), ["closed-portal:3", "closed-portal:3:face", "grid:1"], "grid and one closed disc");
    assert.deepEqual(presentation.closed_portals.map(({ id, way_back }) => [id, way_back]), [[3, false], [4, true]]);
    assert.deepEqual([...scene.layer("preview-aids").placement.translation], [5, 0, -2], "aids placed with the destination");
});

await check("flat", "A preview with no nodes is one empty layer in the destination's color", async () => {
    const red = await flat({ preview_kind: "color", color: "#ff0000" });
    assert.deepEqual([...red], [1, 0, 0]);
    assert.notDeepEqual([...await flat({ preview_kind: "none" })], [...await flat({ preview_kind: "offline" })], "nowhere and offline differ");
    await assert.rejects(composeNeutralBoundedPreview({ kind: "world" }, loadImporter), /bounded preview/);
});

await check("open-preview-scene", "openPreviewScene takes an importer or a layer, not both and not neither, and adds nothing after it is cancelled", async () => {
    await assert.rejects(openPreviewScene({}), /give an importer and its source, or a layer/);
    await assert.rejects(openPreviewScene({ importer: wowImporter, layer: {} }), /give an importer and its source, or a layer/);
    const stop = new AbortController();
    const slow = { import: async (...args) => { stop.abort(); return wowImporter.import(...args); } };
    await assert.rejects(openPreviewScene({ importer: slow, source: { uri: "x", text: JSON.stringify({ root: 1, nodes: { 1: { id: 1 } } }) }, signal: stop.signal }), { name: "AbortError" });
});

await finish({ checkFile: "src/neutral-portal-preview-check.mjs", faults: [
    { statement: "nodes", name: "the destination is not placed", expect: /placed by the world transform/, edits: [{ file: "runtime/scene-core/public/scene/manager.mjs", find: "placed = placement ? { placement } : {};", replace: "placed = {};" }] },
    { statement: "nodes", name: "the default light is always added", expect: /own light replaces the default/, edits: [{ file: "web/neutral-portal-preview.mjs", find: "if (!hasDirectional) {", replace: "if (true) {" }] },
    { statement: "aids", name: "the way back gets a disc", expect: /grid and one closed disc/, edits: [{ file: "web/neutral-portal-preview.mjs", find: "if (!wayBack) {", replace: "if (true) {" }] },
    { statement: "flat", name: "every flat preview looks offline", expect: /strictly deep-equal|nowhere and offline differ/, edits: [{ file: "web/neutral-portal-preview.mjs", find: "? content.color", replace: "? COLOR_OFFLINE" }] },
    { statement: "open-preview-scene", name: "a cancelled preview still opens", expect: /Missing expected rejection/, edits: [{ file: "runtime/scene-core/public/scene/manager.mjs", find: "({ layer: made, report } = await importer.import(source, { signal, mode, options: { name } }));\n        signal?.throwIfAborted();", replace: "({ layer: made, report } = await importer.import(source, { mode, options: { name } }));" }] },
] });
