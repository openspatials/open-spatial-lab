// The Web of Worlds graph importer (docs/engine/SCENE-CONTRACT-V0.md, sections 4 and 14): a world file (a Spatial
// Composition Graph) becomes one Scene layer and a load report. It reads the nodes with their places and children,
// the Lab's labelled primitive shapes and lights, and the world's place on Earth (its GeoPose). A node that names a
// model or another world becomes an entity with an `include`; the Scene Manager's included sources
// (scene/includes.mjs) fetch it later. It fetches nothing, draws nothing and imports no drawing code.
// Nothing is dropped: every member the Scene has no typed place for is kept in `extras.wow` on the layer or the
// entity and listed in the report as kept. An extension's own member and the world-level `webofworlds_extension` member
// are kept whole: nothing in them becomes an entity or an include (contract, end of section 15).
import { freezeDeep } from "../../scene/check.mjs";
import { normalizeGraph, parseOslLight } from "../../scene-description.mjs";
import { decomposeMatrix } from "../../core/matrix.mjs";

export const WOW_FORMAT = "wow-graph";
const MAX_NODES = 20000;
const IDENTITY = () => ({ translation: [0, 0, 0], rotation: [0, 0, 0, 1], scale: [1, 1, 1] });
const IDENTITY_4X4 = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];
/** Top-level members read into typed places of the layer; every other one is kept in the layer's extras.wow. */
const LAYER_READ = ["spatialID", "title", "units", "root", "nodes"];
/** Node members read into the entity whatever the node is; the others are read only where the node uses them. */
const NODE_READ = ["id", "label", "parent", "children", "localTransform"];
/** The colour the Lab's viewer gives a primitive with no `osl-color:` appearance. */
const DEFAULT_PRIMITIVE_COLOR = "8899aa";

const isPlainObject = (value) => !!value && typeof value === "object" && !Array.isArray(value);
const clone = (value) => structuredClone(value);
const entityId = (nodeId) => `node:${nodeId}`;
const nodePath = (nodeId) => `nodes/${nodeId}`;

/** An sRGB channel (0..1) as linear light, as the viewer's colour management converts a hex colour. */
const linear = (c) => (c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4);
const linearRgb = (hex) => [0, 8, 16].map((shift) => linear(((hex >> (16 - shift)) & 255) / 255));

/** Column-major 4x4 product a * b. */
function multiply(a, b) {
    const out = new Array(16).fill(0);
    for (let c = 0; c < 4; c++) for (let r = 0; r < 4; r++) for (let k = 0; k < 4; k++) out[c * 4 + r] += a[k * 4 + r] * b[c * 4 + k];
    return out;
}

/** `osl-primitive:box?size_m=0.8` as a Scene shape: box, sphere or cylinder of the given size; grid has no Scene shape. */
export function readOslPrimitive(uri) {
    const match = /^osl-primitive:([a-z]+)(?:\?(.*))?$/i.exec(String(uri || ""));
    if (!match) return null;
    const params = new URLSearchParams(match[2] || "");
    const size = Number(params.get("size_m"));
    const kind = match[1].toLowerCase();
    const shape = ["sphere", "grid", "cylinder"].includes(kind) ? kind : "box";
    const divisions = Math.max(1, Math.round(Number(params.get("divisions")) || 10));
    return { kind, shape, size_m: Number.isFinite(size) && size > 0 ? size : 0.5, ...(shape === "grid" ? { divisions } : {}) };
}

/** `osl-color:2bd4ff` as a number, or null. */
function oslColor(uri) {
    const match = /^osl-color:#?([0-9a-f]{6})$/i.exec(String(uri || ""));
    return match ? parseInt(match[1], 16) : null;
}

/**
 * One layer from a parsed world file.
 * @param {object} graph The world file as JSON.
 * @param {{name?: string, uri?: string|null, mode?: "strict"|"report"}} options
 * @returns {{layer: object, report: object}}
 */
export function graphToLayer(graph, { name = "world", uri = null, mode = "strict" } = {}) {
    if (!isPlainObject(graph)) throw new TypeError("Web of Worlds importer: expected a world file (a JSON object)");
    if (!Array.isArray(graph.nodes) && !isPlainObject(graph.nodes)) throw new TypeError("Web of Worlds importer: the world file has no nodes");
    const report = { translated: {}, kept: [], skipped: [], refused: [], diagnostics: [] };
    const counted = (type) => { report.translated[type] = (report.translated[type] ?? 0) + 1; };
    const keep = (path, type, reason) => report.kept.push({ path, type, reason });
    // A fault in the graph's own structure: strict stops with its path; report skips it and goes on, as the viewer does.
    const fault = (path, type, reason) => {
        if (mode === "strict") throw new TypeError(`${path}: ${reason} (mode "report" skips it)`);
        report.skipped.push({ path, type, reason });
    };
    const { spatialID, rootId, nodes } = normalizeGraph(graph);
    const entities = [], geometries = {}, materials = {};
    const environment = { background: null, color: null, intensity: null, image: null };

    /** What an extension or fabric member holds is kept whole; the report names its parts. */
    const keepExtensionMember = (path, member) => {
        keep(path, "webofworlds_extension", "node data the Scene has no typed place for; kept whole in extras.wow");
        if (!isPlainObject(member)) return;
        const declarations = member.universal_extensions;
        if (declarations !== undefined && declarations !== null) {
            keep(`${path}/universal_extensions`, "extension declarations", "kept whole: an extension enters the Scene only when the extension mount adds it, after the viewer selects it");
            (Array.isArray(declarations) ? declarations : [declarations]).forEach((declaration, i) => {
                if (isPlainObject(declaration) && declaration.glance !== undefined) keep(`${path}/universal_extensions/${i}/glance`, "glance", "kept whole with its declaration");
            });
        }
        if (member.universal_extension_manifests !== undefined && member.universal_extension_manifests !== null) {
            keep(`${path}/universal_extension_manifests`, "extension carrier manifests", "kept whole: the extension mount fetches and checks each carrier");
        }
        if (member.spatial_fabric_subtree !== undefined && member.spatial_fabric_subtree !== null) {
            keep(`${path}/spatial_fabric_subtree`, "fabric subtree", "kept whole: the fabric mount places it; it is not an include");
        }
        if (member.asset_access !== undefined) keep(`${path}/asset_access`, "access label", "kept: the Scene has no access component");
    };

    // The walk: depth first from the root, children in order, each node placed once, as the viewer walks it.
    const placed = new Set();
    const visit = (nodeId, parent, parentWorld) => {
        if (placed.size >= MAX_NODES) throw new TypeError(`Web of Worlds importer: more than ${MAX_NODES} nodes`);
        const node = nodes.get(Number(nodeId)), path = nodePath(nodeId);
        if (!node) { fault(`${parent === null ? "root" : `${nodePath(parent.slice(5))}/children`}`, "node", `names a missing node ${JSON.stringify(nodeId)}`); return; }
        if (placed.has(Number(nodeId))) { fault(path, "node", "placed a second time (a cycle or a second parent); the first placement is kept"); return; }
        placed.add(Number(nodeId));
        const id = entityId(node.id), read = new Set(NODE_READ), extras = {}, components = {};
        let matrix = IDENTITY_4X4, transform = IDENTITY();
        if (node.localTransform !== undefined) {
            try {
                if (!Array.isArray(node.localTransform) || node.localTransform.length !== 16) throw new TypeError("expected 16 numbers");
                matrix = node.localTransform.map(Number);
                transform = decomposeMatrix(matrix);
            } catch (error) {
                matrix = IDENTITY_4X4; transform = IDENTITY();
                fault(`${path}/localTransform`, "localTransform", `${error.message}; placed at its parent's origin, as the viewer places it`);
            }
        }
        if (node.parent !== undefined && node.parent !== null && parent !== null && entityId(node.parent) !== parent) {
            report.diagnostics.push({ path: `${path}/parent`, type: "parent", reason: `names ${node.parent}, but the node is a child of ${parent.slice(5)}; the children lists place it` });
        }
        const world = parentWorld ? multiply(parentWorld, matrix) : matrix;

        const ext = isPlainObject(node.webofworlds_extension) ? node.webofworlds_extension : null;
        const asset = typeof node.spatialAssetURI === "string" && node.spatialAssetURI ? node.spatialAssetURI : null;
        const fabric = ext && ext.spatial_fabric_subtree !== undefined && ext.spatial_fabric_subtree !== null;
        const primitive = !fabric && asset ? readOslPrimitive(asset) : null;
        const light = !fabric && !primitive && asset ? parseOslLight(asset) : null;
        const portal = !fabric && asset && /^osl-portal:/i.test(asset);
        if (fabric) {
            // A fabric subtree is transcluded by the fabric mount, never loaded as a model (the viewer keeps it out of its assets).
            if (asset) keep(`${path}/spatialAssetURI`, "fabric address", "kept: the fabric mount reads it with the node's spatial_fabric_subtree");
        } else if (primitive && primitive.shape === "grid") {
            keep(`${path}/spatialAssetURI`, "grid", "the Scene has no grid shape; the viewer draws it as a line grid");
        } else if (primitive) {
            read.add("spatialAssetURI");
            const size = primitive.size_m;
            if (primitive.shape !== primitive.kind) report.diagnostics.push({ path: `${path}/spatialAssetURI`, type: "primitive", reason: `osl-primitive:${primitive.kind} is read as a box, as the viewer draws it` });
            const geometry = primitive.shape === "sphere" ? { type: "sphere", radius: size / 2 }
                : primitive.shape === "cylinder" ? { type: "cylinder", radius: size / 2, height: size }
                    : { type: "box", size: [size, size, size] };
            const color = oslColor(node.appearanceURI);
            if (node.appearanceURI !== undefined) read.add("appearanceURI");
            const base = linearRgb(color ?? parseInt(DEFAULT_PRIMITIVE_COLOR, 16));
            // A room's floor and walls are matte; other shapes keep a slight glow, as the viewer draws them.
            const room = ext && ext.role === "room";
            const key = `${id}/shape`;
            geometries[key] = geometry;
            materials[key] = { model: "pbr", colorSpace: "linear", baseColorFactor: [...base, 1], metallicFactor: room ? 0 : 0.1, roughnessFactor: room ? 0.92 : 0.55,
                emissiveFactor: room ? [0, 0, 0] : base.map((c) => c * 0.18), baseColorTexture: null, metallicRoughnessTexture: null, normalTexture: null,
                occlusionTexture: null, emissiveTexture: null, doubleSided: false, alphaMode: "OPAQUE", alphaCutoff: 0.5 };
            components.mesh = { primitives: [{ geometry: key, material: key }] };
            counted(geometry.type);
        } else if (light) {
            read.add("spatialAssetURI");
            const color = linearRgb(light.color);
            if (light.kind === "ambient") {
                if (environment.color) keep(`${path}/spatialAssetURI`, "ambient light", "only the first ambient light is the layer's environment");
                else { environment.color = color; environment.intensity = light.intensity; counted("ambient light"); }
            } else {
                // The viewer's directional light sits one metre above the node and shines at the world's origin.
                const at = [0, 1, 2].map((r) => world[4 + r] + world[12 + r]);
                const length = Math.hypot(...at);
                const toward = length > 1e-9 ? at.map((v) => -v / length) : [0, -1, 0];
                // In the node's own frame: the rotation part of its world matrix, transposed, with each column's scale removed.
                const columns = [0, 1, 2].map((c) => { const col = world.slice(c * 4, c * 4 + 3), s = Math.hypot(...col) || 1; return col.map((v) => v / s); });
                const local = columns.map((col) => col[0] * toward[0] + col[1] * toward[1] + col[2] * toward[2]);
                components.light = { type: "directional", color, intensity: light.intensity, direction: local, range: null, spot: null, scope: "global" };
                counted("directional light");
            }
        } else if (portal) {
            keep(`${path}/spatialAssetURI`, "portal", "kept: a portal is drawn by the portal layer, not through the Scene");
        } else if (asset) {
            // A model or another world, told apart by the media type of the answer, never by the address (the world
            // schema's rule): the importer writes the include and fetches nothing.
            read.add("spatialAssetURI");
            components.include = { uri: asset, mediaType: null };
            counted("include");
        }

        for (const [member, value] of Object.entries(node)) {
            if (read.has(member)) continue;
            extras[member] = clone(value);
            if (member === "webofworlds_extension") keepExtensionMember(`${path}/webofworlds_extension`, value);
            else if (member === "asset_access") keep(`${path}/asset_access`, "access label", "kept: the Scene has no access component");
            else if (member === "spatialAssetURI") continue; // named above with its reason
            else keep(`${path}/${member}`, "node member", "node data the Scene has no typed place for; kept in extras.wow");
        }
        entities.push({ id, name: node.label != null ? String(node.label) : null, parent, transform, components,
            source: { path, type: "node", id: node.id, read: [...read].filter((m) => Object.hasOwn(node, m)) },
            extras: Object.keys(extras).length ? { wow: extras } : {} });
        counted("node");
        for (const child of Array.isArray(node.children) ? node.children : []) {
            const childId = isPlainObject(child) ? child.id : child;
            visit(childId, id, world);
        }
    };
    if (rootId === null || rootId === undefined) throw new TypeError("Web of Worlds importer: the world file has no root node");
    visit(rootId, null, null);
    for (const [nodeId] of nodes) if (!placed.has(nodeId)) fault(nodePath(nodeId), "node", "not under the graph's root; the viewer does not draw it");

    // The layer's own members: the world's place on Earth is read; everything else is kept whole.
    const header = { spatialID, title: graph.title ?? null, units: graph.units ?? null, root: rootId };
    const extrasWow = {};
    let geoPose = null;
    for (const [member, value] of Object.entries(graph)) {
        if (LAYER_READ.includes(member)) continue;
        if (member === "world" && isPlainObject(value)) {
            const { geoPose: place, ...rest } = value;
            if (place !== undefined) { geoPose = clone(place); counted("geoPose"); }
            if (Object.keys(rest).length) { extrasWow.world = clone(rest); keep("$.world", "world", "the world's description: kept whole in extras.wow, its GeoPose read as the layer's place"); }
            continue;
        }
        extrasWow[member] = clone(value);
        if (member === "webofworlds_extension") keep("$.webofworlds_extension", "world extension member", "kept whole: the extension mount reads the place's store and withdrawn list");
        else if (member === "portals") keep("$.portals", "portals", "kept: portals are drawn by the portal layer, not through the Scene");
        else keep(`$.${member}`, "world member", "world data the Scene has no typed place for; kept in extras.wow");
    }
    for (const member of LAYER_READ) if (Object.hasOwn(graph, member)) counted(member === "nodes" ? "graph" : member);

    const layer = {
        schema: "scene-layer/0", name, kind: "content", visible: true, placement: IDENTITY(),
        source: { uri, format: WOW_FORMAT, header },
        info: graph.title != null ? { title: String(graph.title), notes: [] } : null,
        navigation: null, environment,
        // The world's place on Earth (OGC GeoPose, as the file gives it). The layer's placement stays the local frame.
        geoPose,
        entities, assets: { geometries, materials, textures: {}, images: {} }, report,
        extras: Object.keys(extrasWow).length ? { wow: extrasWow } : {},
    };
    return freezeDeep({ layer, report });
}

/** The importer object of the contract: the application hands over the world file's text; nothing is fetched here. */
export const wowImporter = Object.freeze({
    format: WOW_FORMAT,
    capabilities() {
        return { wow: { status: "limited", level: "Web of Worlds Spatial Composition Graph: nodes with local transforms and children, labelled primitive shapes (box, sphere, cylinder), labelled ambient and directional lights, model and world addresses as includes, the world's GeoPose",
            reason: "Grids, portals, fabric subtrees, extension declarations, glances and every other member are kept in extras.wow and listed in the report, not drawn." } };
    },
    async import(source, { signal, mode = "strict", options = {} } = {}) {
        if (mode !== "strict" && mode !== "report") throw new TypeError(`Web of Worlds importer: unknown mode ${JSON.stringify(mode)}`);
        signal?.throwIfAborted();
        const text = typeof source?.text === "string" ? source.text : source?.bytes ? new TextDecoder().decode(source.bytes) : null;
        if (text === null) throw new TypeError("Web of Worlds importer: the source has neither text nor bytes");
        let graph;
        try { graph = JSON.parse(text); } catch (error) { throw new TypeError(`Web of Worlds importer: the JSON does not parse (${error.message})`); }
        await Promise.resolve();
        signal?.throwIfAborted();
        return graphToLayer(graph, { name: options.name ?? "world", uri: source?.uri ?? null, mode });
    },
});
