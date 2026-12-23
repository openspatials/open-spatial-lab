import { normalizeGraph } from "#scene-description";
import {
  mountLiveInclusions,
  environmentAwareClone,
} from "./wow-inclusion-mount.mjs";
import { mountViewControls } from "./wow-view-controls.mjs";
import { mountViewerPortals } from "./main-demo-viewer-portals.mjs";
import { mountWowExtensions, readExtensionNodes, summarizeExtensionNodes } from "./wow-extension-mount.mjs";
import { createAssetPlaceholder, createUnavailableAssetPlaceholder, parseOslPrimitive, validateFabricSubtreeContract } from "./wow-scene.mjs";
import { createGrantStore, describeCapability, renderExtensionsPanel, sanitizePromptLabel } from "./wow-extension-consent.mjs";
import { attachCardInput, attachExtensionPointer, attachExtensionSelect } from "./wow-extension-pointer.mjs";
import { EXTENSION_LAYER, includeResolver, METRES_PER_PIXEL } from "./wow-extension-world-entities.mjs";
import { renderGlanceList } from "./wow-extension-glance.mjs";
import { renderPanelHost } from "./wow-extension-panel.mjs";
import { createFetchOnce, crowdCharacters, loadCrowdRecords, startAirportCrowd } from "./airport-crowd-controller.mjs";

// The extension host, loaded only when a world carries extensions. The Lab frontend serves runtime/extension-host/ at
// /vendor/extension-host/, beside /vendor/scene-core/.
const EXTENSION_HOST_URL = new URL("./vendor/extension-host/extension-host.mjs", import.meta.url).href;

// The engine parts the viewer loads a world through: the Scene Manager's host, the Web of Worlds and glTF importers, the
// Scene and the Three.js module's revision 3 renderer; and, for the extensions' layer, Interaction's select and the Scene
// Manager's include step. They are found beside #scene-manager (index.html's import map in the browser, package.json's
// "imports" in Node), as the X3D document route finds them, and loaded once. The airport crowd's parts (the assembly
// function, the humanoid motion driver and movement model) load only for a world that has one.
const ENGINE_FILES = Object.freeze({ wow: "../import/wow/to-scene.mjs", gltf: "../import/gltf/to-scene.mjs", scene: "./scene.mjs", renderer: "../render/three/own-x3d-render-adapter.mjs",
  sensors: "../interaction/sensors.mjs", includes: "./includes.mjs" });
const CROWD_FILES = Object.freeze({ assembly: "../assembly/avatar-record.mjs", driver: "../animation/drivers/humanoid/driver.mjs", movement: "../navigation/humanoid/locomotion.mjs" });
let engineLoading = null, engine = null;
let crowdLoading = null;
function loadCrowdParts() {
  crowdLoading ??= import(new URL(CROWD_FILES.assembly, import.meta.resolve("#scene-manager")).href)
    .then(({ assembleAvatar, placeAvatar, removeAvatar }) => Object.freeze({ assembleAvatar, placeAvatar, removeAvatar }))
    .catch((error) => { crowdLoading = null; throw error; });
  return crowdLoading;
}
function loadEngine() {
  engineLoading ??= (async () => {
    const manager = await import("#scene-manager");
    const at = (path) => import(new URL(path, import.meta.resolve("#scene-manager")).href);
    const [wow, gltf, scene, renderer, sensors, includes] = await Promise.all([at(ENGINE_FILES.wow), at(ENGINE_FILES.gltf), at(ENGINE_FILES.scene), at(ENGINE_FILES.renderer),
      at(ENGINE_FILES.sensors), at(ENGINE_FILES.includes)]);
    engine = Object.freeze({ createSceneHost: manager.createSceneHost, wowImporter: wow.wowImporter, graphToLayer: wow.graphToLayer,
      gltfImporter: gltf.gltfImporter, createScene: scene.createScene, SceneRenderer: renderer.OwnX3dRenderAdapter,
      createSelect: sensors.createSelect, resolveIncludes: includes.resolveIncludes });
    return engine;
  })().catch((error) => { engineLoading = null; throw error; });
  return engineLoading;
}
const LAYER = "world";

/**
 * The airport crowd's model reader and motion binding (application code; the crowd controller builds no Three.js object).
 * loadBody is the assembly's step 3, as the document route's record reader (app.js) does it: the avatar runtime's library
 * from the checked files, a fresh instance at rest and its avatar-render/1 bind description. bind gives one character its
 * own instance of that library and binds the Animator's humanoid motion driver to it, stepped with the movement model's
 * state of a mover that stands still (no movement); the pose reader reads the finished pose.
 */
export async function crowdAnimator(fetchOnce, base) {
  const at = (path) => import(new URL(path, import.meta.resolve("#scene-manager")).href);
  const [{ loadAvatarLibrary, createAvatarInstance }, { readAvatarBindDescription, readEvaluatedAvatarPose }, driver, movement] = await Promise.all([
    import("./avatar/runtime/clip-library.mjs"), import("./evaluated-avatar-pose.mjs"), at(CROWD_FILES.driver), at(CROWD_FILES.movement),
    import("./gltf-webp-support.mjs").catch(() => null)]);
  return {
    async loadBody({ model, bodyRecord, clipSet, tuning }) {
      if (!tuning) throw new Error("the record's prepared file was refused");
      const prepared = new URL(tuning.uri, base).href;
      const files = new Map([model, bodyRecord, clipSet, tuning].filter(Boolean).map((file) => [new URL(file.uri, base).href, file.bytes]));
      const readBytes = async (address) => {
        const href = new URL(address, prepared).href;
        if (files.has(href)) return files.get(href).slice(0);
        const response = await fetchOnce(href);
        if (!response.ok) throw new Error(`${href} answered ${response.status}`);
        return response.arrayBuffer();
      };
      const library = await loadAvatarLibrary({ readBytes, readJson: async (address) => JSON.parse(new TextDecoder().decode(await readBytes(address))), url: prepared });
      const instance = createAvatarInstance(library);
      instance.holder.updateWorldMatrix(true, true);
      return { description: readAvatarBindDescription(instance, { production: [], templates: new Map() }), library,
        model: { template: library.template, data: library.data, sourceBody: library.sourceBody, clips: library.clips, packClip: library.packClip } };
    },
    bind(library, { catalogKey = null } = {}) {
      const instance = createAvatarInstance(library);
      const tuning = movement.createTuning(library.data);
      const standing = new movement.Locomotion(tuning).motionState();
      const bound = driver.bind(instance, library, tuning, null, { readPose: (body) => readEvaluatedAvatarPose({ instance: body, catalogKey }) });
      return { idleDuration: library.clips.idle.duration, step: (dt) => bound.step(dt, standing), capabilities: () => bound.capabilities(), dispose: () => bound.dispose() };
    },
  };
}
const MODEL_TYPES = Object.freeze(["model/gltf-binary", "model/gltf+json"]);

// The viewer's own debug drawing (not world content, never in the Scene): a small marker at a transform-only node.
const COL_GROUP = 0x9d7bff, COL_ROOT = 0xffd166;
function groupGizmo(THREE, label, isRoot) {
  const color = isRoot ? COL_ROOT : COL_GROUP;
  const octa = new THREE.Mesh(new THREE.OctahedronGeometry(0.16, 0),
    new THREE.MeshStandardMaterial({ color, emissive: color, emissiveIntensity: 0.4, roughness: 0.4 }));
  octa.name = `wow-group-gizmo:${label}`;
  return octa;
}
const isPlainObject = (value) => !!value && typeof value === "object" && !Array.isArray(value);
const PLACEMENT_ROLES = new Set(["user-placement", "view-placement", "room", "portal-arrival"]);
const round4 = (n) => Number((Number(n) || 0).toFixed(4));

/** The model addresses the avatar runtime draws (airport travelers and staff on it): the viewer loads these itself. */
function avatarRuntimeAddresses(graph, baseUrl) {
  const addresses = new Set();
  for (const node of normalizeGraph(graph).nodes.values()) {
    const npc = node?.webofworlds_extension?.npc_asset;
    if (typeof node?.spatialAssetURI !== "string" || npc?.load_mode !== "actionforge-runtime" || !npc.prepared) continue;
    try { addresses.add(new URL(node.spatialAssetURI, baseUrl).href); } catch {}
  }
  return addresses;
}

/**
 * The viewer's drawing of one Scene layer: the objects the Scene view built for it (`viewRoot`), the viewer's stage
 * (background, floor, grid and lights, as before; none when `bare`), and one anchor group `wow:<label>` per node entity,
 * placed by the entity's transform under its parent's anchor. An anchor carries the viewer's own markers and what the Lab
 * draws at a node: the models it loads itself (`ownsModel(entity)`: the avatar runtime's characters, and every model of
 * included content shown bare), extensions, inclusions and portals. The result has the fields the Lab's parts read.
 */
function drawLayer({ THREE, scene, viewRoot, width = 1100, height = 660, bare = false, source = "unknown", lights = [], ownsModel = () => false, claims = () => false }) {
  const stage = new THREE.Scene();
  stage.background = new THREE.Color(0x0b1020);
  const root = new THREE.Group();
  root.name = "wow-composition-root";
  stage.add(root);
  const header = scene.layer(LAYER);
  const nodeRefs = scene.find({ layer: LAYER }).filter((ref) => !ref.id.includes("/") && scene.get(ref).source?.type === "node");
  const entities = nodeRefs.map((ref) => scene.get(ref));
  const ownRoom = entities.some((entity) => Array.isArray(entity.extras?.wow?.names) && entity.extras.wow.names.includes("room-floor"));
  const ownLights = !!header.environment?.color || scene.find({ component: "light", layer: LAYER }).length > 0;

  const floor = new THREE.Mesh(new THREE.PlaneGeometry(24, 24), new THREE.MeshStandardMaterial({ color: 0x161d31, roughness: 0.95, metalness: 0.05 }));
  floor.rotation.x = -Math.PI / 2;
  floor.name = "wow-floor";
  if (!bare && !ownRoom) root.add(floor);
  if (!bare && !ownLights) {
    for (const spec of lights) {
      const light = spec.kind === "ambient" ? new THREE.AmbientLight(spec.color, spec.intensity) : new THREE.DirectionalLight(spec.color, spec.intensity);
      if (spec.position) light.position.fromArray(spec.position);
      root.add(light);
    }
  }
  if (viewRoot) root.add(viewRoot);

  const counts = { graph_nodes: entities.length, rendered_nodes: 0, asset_placeholders: 0, group_gizmos: 0, scene_drawn: 0, scene_includes: 0,
    include_failures: 0, fabric_placeholders: 0, fabric_contract_refused: 0, osl_primitives: 0, osl_lights: 0, grids: 0 };
  const anchors = new Map(), nodeGroups = new Map(), assetNodes = [], crowdNodes = new Map();
  for (const entity of entities) {
    const nodeId = Number(entity.source.id), isRoot = entity.parent === null;
    const label = entity.name ?? String(entity.source.id);
    const anchor = new THREE.Group();
    anchor.name = `wow:${label}`;
    anchor.matrixAutoUpdate = false;
    const { translation, rotation, scale } = entity.transform;
    anchor.matrix.compose(new THREE.Vector3(...translation), new THREE.Quaternion(...rotation), new THREE.Vector3(...scale));
    (anchors.get(entity.parent) ?? root).add(anchor);
    anchors.set(entity.id, anchor);
    nodeGroups.set(nodeId, anchor);
    counts.rendered_nodes += 1;

    const wow = entity.extras?.wow ?? {}, ext = isPlainObject(wow.webofworlds_extension) ? wow.webofworlds_extension : null;
    const kept = typeof wow.spatialAssetURI === "string" ? wow.spatialAssetURI : null;
    const include = entity.components?.include ?? null;
    const fabric = !!ext && ext.spatial_fabric_subtree !== undefined && ext.spatial_fabric_subtree !== null;
    const grid = !fabric && kept ? parseOslPrimitive(kept) : null;
    const portal = !fabric && !!kept && /^osl-portal:/i.test(kept);
    const extension = !!ext && ((ext.universal_extensions ?? null) !== null || (ext.universal_extension_manifests ?? null) !== null);
    if (entity.components?.mesh) counts.osl_primitives += 1;
    if (entity.components?.light || (entity.source.read ?? []).includes("spatialAssetURI") && !entity.components?.mesh && !include) counts.osl_lights += 1;
    if (fabric) {
      // A fabric subtree is the fabric mount's; the viewer shows its labeled placeholder, warn-tinted when refused.
      const contract = validateFabricSubtreeContract(ext.spatial_fabric_subtree, { node_id: nodeId });
      const placeholder = contract.ok ? createAssetPlaceholder(THREE, label, isRoot) : createUnavailableAssetPlaceholder(THREE, label);
      placeholder.name = `${contract.ok ? "wow-fabric-placeholder" : "wow-fabric-refused"}:${label}`;
      if (!contract.ok) placeholder.userData.fabricRefusal = contract;
      anchor.add(placeholder);
      counts.fabric_placeholders += 1;
      if (!contract.ok) counts.fabric_contract_refused += 1;
    } else if (grid && grid.shape === "grid") {
      // The Scene has no grid shape; the importer keeps it, and the viewer draws it as a line grid, as before.
      const lines = new THREE.GridHelper(grid.size_m, grid.divisions, 0xffffff, 0x88aacc);
      lines.material.transparent = true;
      lines.material.opacity = 0.28;
      lines.name = `wow-osl-grid:${label}`;
      anchor.add(lines);
      counts.grids += 1;
    } else if (include) {
      counts.scene_includes += 1;
      if (entity.extras?.included) counts.scene_drawn += 1;
      else if (claims(entity)) {
        // Claimed by the airport crowd: its character is drawn from the crowd layer; a placeholder stands until then.
        const placeholder = createAssetPlaceholder(THREE, label, isRoot);
        anchor.add(placeholder);
        counts.crowd_claimed = (counts.crowd_claimed ?? 0) + 1;
        crowdNodes.set(entity.id, { id: nodeId, label, group: anchor, placeholder });
      } else if (ownsModel(entity)) {
        const placeholder = createAssetPlaceholder(THREE, label, isRoot);
        anchor.add(placeholder);
        counts.asset_placeholders += 1;
        assetNodes.push({ id: nodeId, label, uri: include.uri, group: anchor, placeholder, is_root: isRoot });
      } else {
        // An include the Scene Manager could not fetch or read: the entity stays empty and the report says why.
        anchor.add(createUnavailableAssetPlaceholder(THREE, label));
        counts.include_failures += 1;
      }
    } else if ((entity.source.read ?? []).includes("spatialAssetURI")) {
      // A primitive shape or a light: the Scene draws it.
    } else if (portal) {
      anchor.add(groupGizmo(THREE, label, isRoot));
      counts.group_gizmos += 1;
    } else if (isRoot && ownRoom) {
      // In a world that brings its own room, the root is the room's middle, not a thing to mark.
    } else if (PLACEMENT_ROLES.has(ext?.role)) {
      // A node that places a user or a view draws nothing.
    } else if (!extension) {
      anchor.add(groupGizmo(THREE, label, isRoot));
      counts.group_gizmos += 1;
    }
  }

  // The walkable extent and the camera, measured from the nodes' places in the Scene, as before.
  const placements = [], bbMin = [Infinity, Infinity, Infinity], bbMax = [-Infinity, -Infinity, -Infinity];
  nodeRefs.forEach((ref, i) => {
    const m = scene.worldMatrix(ref), at = [round4(m[12]), round4(m[13]), round4(m[14])];
    placements.push({ id: Number(entities[i].source.id), label: entities[i].name ?? String(entities[i].source.id), world_position: at });
    for (let k = 0; k < 3; k++) { bbMin[k] = Math.min(bbMin[k], at[k]); bbMax[k] = Math.max(bbMax[k], at[k]); }
  });
  const WALK_PAD_M = 2.5;
  let walkable = { minX: -12, maxX: 12, minZ: -12, maxZ: 12 }, spawn = [0, 0, 0, 0];
  if (placements.length) {
    walkable = { minX: Math.min(bbMin[0] - WALK_PAD_M, -4), maxX: Math.max(bbMax[0] + WALK_PAD_M, 4),
      minZ: Math.min(bbMin[2] - WALK_PAD_M - 2, -4), maxZ: Math.max(bbMax[2] + WALK_PAD_M, 4) };
    spawn = [round4((bbMin[0] + bbMax[0]) / 2), 0, round4(walkable.minZ + 1.5), 0];
  }
  const spanX = Math.max(2, walkable.maxX - walkable.minX), spanZ = Math.max(2, walkable.maxZ - walkable.minZ);
  const midX = (walkable.minX + walkable.maxX) / 2, midZ = (walkable.minZ + walkable.maxZ) / 2;
  floor.geometry.dispose();
  floor.geometry = new THREE.PlaneGeometry(spanX, spanZ);
  floor.position.set(midX, 0, midZ);
  if (!bare && !ownRoom) {
    const span = Math.max(spanX, spanZ), grid = new THREE.GridHelper(span, Math.max(4, Math.round(span)), 0x4f7fc4, 0x263250);
    grid.position.set(midX, 0, midZ);
    grid.material.transparent = true;
    grid.material.opacity = 0.4;
    root.add(grid);
  }
  root.updateMatrixWorld(true);
  let cx = 0, cy = 0, cz = 0, spread = 4;
  if (placements.length) {
    cx = (bbMin[0] + bbMax[0]) / 2; cy = (bbMin[1] + bbMax[1]) / 2; cz = (bbMin[2] + bbMax[2]) / 2;
    spread = Math.max(4, Math.hypot(bbMax[0] - bbMin[0], bbMax[1] - bbMin[1], bbMax[2] - bbMin[2]) + 3);
  }
  const dist = spread * 1.6 + 3;
  const camera = new THREE.PerspectiveCamera(50, width / Math.max(1, height), 0.1, 2000);
  camera.position.set(cx + dist * 0.85, cy + spread * 0.9 + 3.0, cz + dist);
  camera.lookAt(cx, Math.max(0.4, cy), cz);
  if (ownRoom && !bare) {
    camera.position.set(0, 6.2, 8.4);
    camera.lookAt(0, 0, 0);
  }
  camera.updateMatrixWorld(true);
  const report = header.report ?? null;
  return {
    scene: stage, camera, root, asset_nodes: assetNodes, node_groups: nodeGroups, extension_nodes: [], crowd_nodes: crowdNodes,
    render_summary: {
      shape: "wow-composition-graph", spatial_id: header.source?.header?.spatialID ?? null, source, graph_node_count: entities.length,
      root_id: header.source?.header?.root ?? null, rendered: counts, placements,
      engine: { drawn_from: "the Scene (Web of Worlds importer, Scene Manager host, Scene view)", layer: LAYER, entities: scene.find({ layer: LAYER }).length,
        translated: report?.translated ?? null, kept: report?.kept?.length ?? 0, skipped: report?.skipped ?? [], refused: report?.refused ?? [], claimed: report?.claimed ?? [],
        not_drawn: viewRoot?.userData?.notDrawn ?? [] },
      camera_seed: { centroid: [round4(cx), round4(cy), round4(cz)], framed_distance: round4(dist) },
      walkable_extent: { min_x: round4(walkable.minX), max_x: round4(walkable.maxX), min_z: round4(walkable.minZ), max_z: round4(walkable.maxZ),
        span_x: round4(spanX), span_z: round4(spanZ), spawn, pad_m: WALK_PAD_M,
        measured_from: "the node entities' world positions in the Scene + pad (measured per world)" },
    },
  };
}

/**
 * Included content shown bare (a live inclusion, a portal's preview): its graph read by the Web of Worlds importer into
 * a Scene of its own and drawn by a Scene view; its models are loaded by the viewer. Needs the engine loaded.
 */
function drawIncludedGraph(graph, THREE, opts = {}) {
  if (!engine) throw new Error("the engine is not loaded");
  const { layer } = engine.graphToLayer(graph, { name: LAYER, mode: "report" });
  const scene = engine.createScene();
  scene.addLayer(layer, { name: LAYER });
  const renderer = new engine.SceneRenderer(THREE, {});
  renderer.attachScene(scene);
  renderer.syncScene();
  return drawLayer({ THREE, scene, viewRoot: renderer.sceneRoot, bare: true, source: opts.source || "included", ownsModel: () => true });
}

// The page's localStorage (remembered grants and the extensions' storage), or null where it cannot be read.
function pageStorage(view) {
  try {
    const storage = view?.localStorage || null;
    if (storage) storage.getItem("ue-grants:");
    return storage;
  } catch {
    return null;
  }
}
// One grant store per page, so a grant allowed for this page session holds across worlds shown in it.
let pageGrants = null;
function grantStoreFor(view) {
  if (!pageGrants) pageGrants = createGrantStore({ storage: pageStorage(view) });
  return pageGrants;
}

/** The scene runtime owns this graph presentation and its asynchronous publications. */
/**
 * Shared same-origin, no-redirect fetch resolver for extension model includes and their linked resources.
 * Rejects non-HTTP(S) schemes, cross-origin URIs, and any redirect (both via fetch redirect:"error" and response checks).
 */
export function createPlaceModelResolver({ placeOrigin, baseUrl, fetch }) {
  const isSamePlace = (url) => (url.protocol === "http:" || url.protocol === "https:") && url.origin === placeOrigin;
  return async (uri, { signal } = {}) => {
    const resolved = new URL(uri, baseUrl);
    const address = resolved.href;
    if (!isSamePlace(resolved)) throw new Error(`${address} is not on the world file's origin`);
    const response = await fetch(address, {
      ...(signal ? { signal } : {}),
      redirect: "error",
      credentials: "omit",
      referrerPolicy: "no-referrer",
    });
    if (!response) throw new Error(`${address}: empty response`);
    let finalOk = true;
    if (response.url) {
      try { finalOk = isSamePlace(new URL(response.url, address)); } catch { finalOk = false; }
    }
    if (
      response.redirected
      || response.type === "opaqueredirect"
      || (response.status >= 300 && response.status < 400)
      || !finalOk
    ) {
      throw new Error(`${address} redirect refused`);
    }
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    return {
      uri: address,
      bytes: new Uint8Array(await response.arrayBuffer()),
      mediaType: response.headers?.get?.("content-type") ?? null,
    };
  };
}

export function createWowScenePresentation({
  THREE,
  resolved,
  loadError,
  mount,
  document,
  view,
  motionPreference,
  mountAirportTerminalContent,
  mountWowSceneAssets,
  loadGltf,
  cloneScene,
  cache,
  sceneDescription,
  composeRenderer,
  mountRenderer,
  publishTerminal,
  hideStageDebugVisuals,
  visitorPosition,
  logLine,
  loadExtension = null,
}) {
  const width = mount?.clientWidth || 1100,
    height = mount?.clientHeight || 660;
  const renderState = {
    frames: 0,
    error: loadError,
    renderer_kind: null,
    width,
    height,
  };
  let built = null,
    worldScene = null,
    sceneFrame = null,
    host = null,
    sceneRenderer = null,
    terminal = null,
    runtime = null,
    controls = null,
    inclusions = null,
    portals = null,
    extensions = null,
    extensionUi = null,
    crowd = null,
    disposed = false;
  const removers = [];
  const loading = new AbortController();
  const active = () => !disposed;
  let inclusionHost = null,
    baseUrl = null,
    worldHref = null;
  function configureAssetLocation() {
    const graphHref = resolved?.graph_url
      ? new URL(resolved.graph_url, view.location.href).href
      : null;
    inclusionHost =
      resolved?.source === "canonical-walk" &&
      graphHref &&
      /^https?:/i.test(graphHref)
        ? graphHref
        : null;
    const localFixture =
      !inclusionHost &&
      !!graphHref &&
      new URL(graphHref).origin === view.location.origin;
    baseUrl = localFixture
      ? graphHref
      : resolved?.base_url || resolved?.graph_url || view.location.href;
    worldHref = graphHref;
  }
  const assetOptions = () => ({
    loadGltf,
    cloneScene: environmentAwareClone(cloneScene),
    cache,
    baseUrl,
    shouldMount: active,
  });
  // The world into the Scene: the Scene Manager's host hands the world file to the Web of Worlds importer and resolves its
  // included models through the page's admit rule, with the glTF importer. The avatar runtime's characters are claimed for
  // the airport crowd (web/airport-crowd-controller.mjs), which draws them from its own layer, `crowd`: the host fetches
  // nothing for them and its load report lists them as claimed. A character whose model has no crowd record is not
  // admitted, and the viewer loads it itself, as before.
  const admitOwnOrigin = (url) => { try { return new URL(url, view.location.href).origin === view.location.origin; } catch { return false; } };
  const fetchOnce = createFetchOnce((url, init) => view.fetch(url, init));
  async function loadScene() {
    const actors = avatarRuntimeAddresses(resolved.graph, baseUrl);
    const [parts, records] = await Promise.all([loadEngine(),
      actors.size ? loadCrowdRecords({ fetch: fetchOnce, admit: admitOwnOrigin, base: view.location.href }) : new Map()]);
    if (!active()) throw Object.assign(new Error("scene presentation disposed"), { name: "AbortError" });
    sceneRenderer = new parts.SceneRenderer(THREE, { createCanvas: document?.createElement ? () => document.createElement("canvas") : undefined });
    host = parts.createSceneHost({ renderer: sceneRenderer, layer: LAYER });
    const claimed = new Set([...actors].filter((address) => records.has(address)));
    const resolve = async (uri, { signal } = {}) => {
      const address = new URL(uri, baseUrl).href;
      if (claimed.has(address)) return { claimed: true };
      if (actors.has(address)) throw new Error("the avatar runtime draws this character; the viewer loads it");
      const response = await view.fetch(address, { signal });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      return { uri: address, bytes: new Uint8Array(await response.arrayBuffer()), mediaType: response.headers.get("content-type") };
    };
    const state = await host.load({ uri: baseUrl, text: JSON.stringify(resolved.graph), mediaType: "application/json" }, {
      importer: parts.wowImporter, mode: "report", resolve, signal: loading.signal,
      importers: Object.fromEntries(MODEL_TYPES.map((type) => [type, parts.gltfImporter])),
    });
    const images = sceneRenderer.sceneRoot?.userData?.imagesReady;
    if (images) await images;
    return { state, actors, claimed, records };
  }
  // The airport crowd: its layer, one skinned entity per claimed character, idling; its poses go through the application's
  // mover pose writer each frame (built.application_movers, read by the scene runtime's frame).
  async function startCrowd(loaded) {
    const scene = loaded.state.scene;
    const characters = crowdCharacters(scene, LAYER, loaded.records, baseUrl).filter((c) => loaded.claimed.has(c.address));
    if (!characters.length || !active()) return { placed: 0, failed: 0 };
    try {
      const [parts, animator] = await Promise.all([loadCrowdParts(), crowdAnimator(fetchOnce, view.location.href)]);
      if (!active()) return { placed: 0, failed: 0 };
      const started = await startAirportCrowd({ scene, characters, assembly: parts, animator, admit: admitOwnOrigin, base: view.location.href, fetch: fetchOnce,
        reducedMotion: () => !!motionPreference?.isReduced?.(), onPlaced: (character) => {
          const node = built?.crowd_nodes?.get(character.ref.id);
          if (node?.placeholder?.parent) node.placeholder.parent.remove(node.placeholder);
        } });
      if (!active()) { started.dispose(); return { placed: 0, failed: 0 }; }
      crowd = started;
      built.application_movers = [{ scene, layer: started.layer, adapter: sceneRenderer, poses: (seconds) => started.poses(seconds) }];
      built.render_summary.crowd = started.report;
      view.__wowCrowd = { report: started.report, movers: started.movers, fetched: () => fetchOnce.addresses(),
        pose: (id) => scene.get({ layer: started.layer, id })?.components?.skin?.pose ?? null };
      document.body.setAttribute("data-wow-crowd", String(started.report.placed));
      logLine(`wow crowd: ${started.report.placed} of ${characters.length} characters idle from ${started.report.models} models in the layer "${started.layer}"${started.report.refused.length ? `; refused: ${started.report.refused.map((r) => r.reason).join("; ")}` : ""}`);
      return { placed: started.report.placed, failed: started.report.refused.length };
    } catch (error) {
      if (active()) logLine(`wow crowd ERROR: ${error?.message || error}`);
      return { placed: 0, failed: characters.length };
    }
  }
  function build(renderAdapter, loaded) {
    worldScene = loaded.state.scene;
    const description = sceneDescription(resolved.graph);
    built = drawLayer({ THREE, scene: loaded.state.scene, viewRoot: sceneRenderer.sceneRoot, width, height, source: resolved.source,
      lights: description?.lighting?.lights ?? [], ownsModel: (entity) => {
        // A world read from its own Spatial URL: every include the Scene did not draw is the inclusion mount's to place
        // (an included graph, a relayed part, a model or a placeholder), as it was before the viewer drew from the Scene.
        if (inclusionHost) return true;
        try { return loaded.actors.has(new URL(entity.components.include.uri, baseUrl).href); } catch { return false; }
      }, claims: (entity) => {
        try { return loaded.claimed.has(new URL(entity.components.include.uri, baseUrl).href); } catch { return false; }
      } });
    const scene = loaded.state.scene;
    const layer = { ...scene.layer(LAYER), entities: scene.find({ layer: LAYER }).map((ref) => scene.get(ref)).filter((entity) => built.node_groups.has(Number(entity.source?.id)) && !entity.id.includes("/")) };
    built.extension_nodes = readExtensionNodes(layer);
    if (built.extension_nodes.length) built.render_summary.extensions = summarizeExtensionNodes(built.extension_nodes);
    terminal = mountAirportTerminalContent(resolved.graph, built, THREE, {
      document,
      motionPreference,
    });
    hideStageDebugVisuals(built.scene);
    const counts = built.render_summary.rendered;
    renderState.asset_load = {
      status: "pending",
      requested: counts.scene_includes,
    };
    logLine(
      `M2 wow: built scene from the Scene — rendered_nodes=${counts.rendered_nodes} scene_includes=${counts.scene_includes} scene_drawn=${counts.scene_drawn} asset_placeholders=${counts.asset_placeholders} group_gizmos=${counts.group_gizmos} (the avatar runtime's characters load async)`
    );
    runtime = mountRenderer({
      built,
      renderState,
      width,
      height,
      renderAdapter,
    });
    return runtime;
  }
  function loadIncludedModels(nodes) {
    if (active() && nodes.length)
      void mountWowSceneAssets(nodes, THREE, assetOptions());
  }
  async function resolveModels() {
    const nodes = built.asset_nodes || [];
    if (!inclusionHost) return nodes;
    try {
      const mounted = await mountLiveInclusions({
        built,
        hostUrl: inclusionHost,
        THREE,
        drawGraph: drawIncludedGraph,
        document,
        fetch: view.fetch.bind(view),
        WebSocket: view.WebSocket,
        onModels: loadIncludedModels,
        onUpdate: (summary, live) => {
          if (!active()) return;
          view.__wowInclusions = { summary, live: live.live };
          document.body.setAttribute(
            "data-wow-live-updates",
            String(live.live.updates)
          );
        },
      });
      if (!active()) {
        mounted.live.close();
        mounted.current().undo();
        return [];
      }
      inclusions = mounted;
      view.__wowInclusions = {
        summary: mounted.summary,
        composition: mounted.composition,
        live: mounted.live.live,
      };
      document.body.setAttribute(
        "data-wow-inclusions",
        JSON.stringify(mounted.summary.by_status)
      );
      logLine(
        `wow inclusions: ${mounted.summary.graphs_shown} graph(s) shown, ${mounted.summary.placeholders.length} placeholder(s), ${mounted.summary.cycles} cycle(s)`
      );
      return mounted.modelNodes;
    } catch (error) {
      if (active()) logLine(`wow inclusions ERROR: ${error?.message || error}`);
      return nodes;
    }
  }
  async function loadModels(crowdDone = Promise.resolve({ placed: 0, failed: 0 })) {
    const nodes = await resolveModels();
    if (!active()) return;
    const counts = built.render_summary.rendered;
    const addedNodes = nodes.length - (built.asset_nodes || []).length;
    if (addedNodes > 0) {
      renderState.asset_load.requested = counts.scene_includes + addedNodes;
      document.body.setAttribute(
        "data-wow-asset-nodes",
        String(renderState.asset_load.requested)
      );
    }
    document.body.setAttribute("data-wow-inclusions-ready", "1");
    if (!nodes.length) {
      const crowdResult = await crowdDone;
      if (!active()) return;
      const loaded = counts.scene_drawn + crowdResult.placed;
      const failed = counts.include_failures + crowdResult.failed;
      Object.assign(renderState.asset_load, {
        status: "settled",
        loaded,
        failed,
        ...(counts.scene_includes ? {} : { note: "no spatialAssetURI nodes in this graph" }),
      });
      document.body.setAttribute("data-wow-assets-loaded", String(loaded));
      document.body.setAttribute("data-wow-assets-failed", String(failed));
      return;
    }
    try {
      const summary = await mountWowSceneAssets(nodes, THREE, {
        ...assetOptions(),
        onAsset: (asset, model, record) => {
          if (!active()) return;
          void built.airport_entity_runtime?.attachAsset(asset, model, record);
          logLine(
            `M2 wow asset ${asset.status}: ${asset.label}${
              asset.from_cache ? " (cache)" : ""
            }${asset.error ? " — " + asset.error : ""}`
          );
        },
      });
      const crowdResult = await crowdDone;
      if (!active()) return;
      Object.assign(renderState.asset_load, summary, {
        status: "settled",
        loaded: counts.scene_drawn + crowdResult.placed + summary.loaded,
        failed: counts.include_failures + crowdResult.failed + summary.failed,
      });
      document.body.setAttribute(
        "data-wow-assets-loaded",
        String(renderState.asset_load.loaded)
      );
      document.body.setAttribute(
        "data-wow-assets-failed",
        String(renderState.asset_load.failed)
      );
      logLine(
        `M2 wow: glTF ingest settled — loaded=${summary.loaded} failed=${summary.failed} network=${summary.network_loads} cache_hits=${summary.cache_hits} (real assets via reused avatar GLTFLoader)`
      );
    } catch (error) {
      const crowdResult = await crowdDone;
      if (!active()) return;
      const loaded = counts.scene_drawn + crowdResult.placed;
      const failed = counts.include_failures + crowdResult.failed + nodes.length;
      Object.assign(renderState.asset_load, {
        status: "error",
        loaded,
        failed,
        error: error?.message || String(error),
      });
      document.body.setAttribute("data-wow-assets-loaded", String(loaded));
      document.body.setAttribute("data-wow-assets-failed", String(failed));
      logLine(`M2 wow: glTF ingest ERROR: ${renderState.asset_load.error}`);
    }
  }
  // The extensions the world's nodes carry (`webofworlds_extension.universal_extensions`, read from the layer's
  // extras.wow by readExtensionNodes), after the models. A world
  // with none does nothing here. Refusals and failures are drawn as labeled markers and never break the world. Nothing
  // is fetched for an extension until the visitor selects its glance (web/wow-extension-glance.mjs).
  async function loadExtensions() {
    const nodes = built?.extension_nodes || [];
    if (!active() || !nodes.length) return;
    let extensionLoader = loadExtension;
    if (!extensionLoader) {
      try {
        extensionLoader = (await import(EXTENSION_HOST_URL)).loadExtension;
      } catch (error) {
        extensionLoader = null;
        logLine("wow extensions: the extension host did not load");
      }
    }
    if (!active()) return;
    const storage = pageStorage(view);
    // An extension's model, read only after it has started, from the world file's own origin (the place), through the
    // Scene Manager's include step.
    const placeOrigin = worldHref ? new URL(worldHref).origin : view.location.origin;
    const admitModel = createPlaceModelResolver({
      placeOrigin,
      baseUrl: worldHref || baseUrl,
      fetch: (url, init) => view.fetch(url, init),
    });
    const mounted = await mountWowExtensions(nodes, THREE, {
      scene: worldScene,
      include: includeResolver({ host, resolveIncludes: engine.resolveIncludes, resolve: admitModel, base: worldHref,
        importers: Object.fromEntries(MODEL_TYPES.map((type) => [type, engine.gltfImporter])) }),
      loadExtension: extensionLoader,
      worldUrl: worldHref,
      pageOrigin: view.location.origin,
      loadGltf,
      document,
      shouldMount: active,
      storage,
      grantStore: grantStoreFor(view),
    });
    if (!active()) {
      await mounted.unmount();
      return;
    }
    extensions = mounted;
    startSceneFrame();
    extensionUi = mountExtensionUi(mounted);
    view.__wowExtensions = {
      get summary() { return mounted.summary; },
      discovery: built.render_summary.extensions,
      get world() { return mounted.world; },
      get scene() { return worldScene; },
      screenOf: (id, u, v) => screenOf(id, u, v),
      unmount: () => mounted.unmount(),
    };
    const publishCounts = () => {
      if (!active()) return;
      document.body.setAttribute(
        "data-wow-extensions",
        JSON.stringify({
          mounted: mounted.mounted.length,
          refused: mounted.refused.length,
          failed: mounted.failed.length,
          not_started: mounted.not_started.length,
        })
      );
    };
    publishCounts();
    mounted.subscribe(publishCounts);
    logLine(
      `wow extensions: ${mounted.not_started.length} not started, ${mounted.refused.length} refused, ${mounted.failed.length} failed`
    );
    for (const record of [...mounted.refused, ...mounted.failed])
      logLine(
        `wow extension ${record.status} at ${record.stage}: ${sanitizePromptLabel(record.label)}#${record.index}`
      );
    for (const pending of mounted.needs_consent)
      logLine(
        `wow extension ${sanitizePromptLabel(pending.label)}#${pending.index}: ${pending.tokens.map(describeCapability).join(", ")} ${pending.note}`
      );
  }
  // The frame's owner syncs the Scene view once a frame when the Scene changed (contract section 13, item 5): the
  // extension mount writes its layer and never calls a renderer. The view's billboards turn to the camera the stage is
  // drawn with: the stage hands its draw to the view root's own hook (a nested scene's hook is not called by Three).
  function startSceneFrame() {
    if (sceneFrame || !worldScene || !sceneRenderer || !built) return;
    let synced = -1, drawn = sceneRenderer.sceneRoot;
    const stage = built.scene, before = stage.onBeforeRender;
    stage.onBeforeRender = function (...args) {
      before.apply(this, args);
      const root = sceneRenderer?.sceneRoot;
      if (root && typeof root.onBeforeRender === "function") root.onBeforeRender(...args);
    };
    // An extension's surface kept in front of the viewer (DW-09) attaches to an anchor the mount places from the camera's
    // pose handed in here, before the sync; the mount writes it only while such a surface shows and the pose changed.
    const camera = built.camera, at = new THREE.Vector3(), turn = new THREE.Quaternion(), size = new THREE.Vector3();
    const step = () => {
      if (!active() || !sceneRenderer) return;
      try {
        if (extensions && typeof extensions.placeViewer === "function") {
          camera.updateMatrixWorld();
          camera.matrixWorld.decompose(at, turn, size);
          extensions.placeViewer({ translation: at.toArray(), rotation: turn.toArray(), scale: [1, 1, 1] });
        }
        if (worldScene.revision !== synced) {
          sceneRenderer.syncScene();
          synced = worldScene.revision;
          if (sceneRenderer.sceneRoot !== drawn) {
            built.root.remove(drawn);
            built.root.add(sceneRenderer.sceneRoot);
            drawn = sceneRenderer.sceneRoot;
          }
        }
      } catch (error) {
        logLine("wow extensions: the Scene view did not sync");
      }
      sceneFrame = view.requestAnimationFrame(step);
    };
    sceneFrame = view.requestAnimationFrame(step);
  }
  // Where a point (u, v) of a surface of the extensions' layer is on the screen, for the checks: [x, y] or null. The point
  // is found on the surface's own mesh (the triangle whose texture coordinates hold [u, v]), flat or bent, at any size.
  function screenOf(id, u, v) {
    const canvas = runtime?._impl?.renderer?.domElement, camera = built?.camera;
    if (!canvas || !camera || !worldScene || !sceneRenderer?.sceneRoot) return null;
    let found = null;
    sceneRenderer.sceneRoot.traverse((object) => { if (!found && object.userData?.ref?.layer === EXTENSION_LAYER && object.userData.ref.id === id) found = object; });
    if (!found) return null;
    const entity = worldScene.get({ layer: EXTENSION_LAYER, id });
    const shape = worldScene.asset(EXTENSION_LAYER, "geometries", entity.components.mesh.primitives[0].geometry);
    const { POSITION: p, TEXCOORD_0: t } = shape.attributes, ix = shape.indices;
    let local = null;
    for (let i = 0; !local && i + 2 < ix.length; i += 3) {
      const [a, b, c] = [ix[i], ix[i + 1], ix[i + 2]];
      const d = (t[2 * b + 1] - t[2 * c + 1]) * (t[2 * a] - t[2 * c]) + (t[2 * c] - t[2 * b]) * (t[2 * a + 1] - t[2 * c + 1]);
      if (!d) continue;
      const wa = ((t[2 * b + 1] - t[2 * c + 1]) * (u - t[2 * c]) + (t[2 * c] - t[2 * b]) * (v - t[2 * c + 1])) / d;
      const wb = ((t[2 * c + 1] - t[2 * a + 1]) * (u - t[2 * c]) + (t[2 * a] - t[2 * c]) * (v - t[2 * c + 1])) / d, wc = 1 - wa - wb;
      if (wa < -1e-6 || wb < -1e-6 || wc < -1e-6) continue;
      local = new THREE.Vector3(...[0, 1, 2].map((k) => wa * p[3 * a + k] + wb * p[3 * b + k] + wc * p[3 * c + k]));
    }
    if (!local) return null;
    found.updateWorldMatrix(true, false);
    const point = local.applyMatrix4(found.matrixWorld).project(camera);
    const box = canvas.getBoundingClientRect();
    return [box.left + ((point.x + 1) / 2) * box.width, box.top + ((1 - point.y) / 2) * box.height];
  }
  // The glances, the panel of the selected extension (web/wow-extension-panel.mjs), the Extensions panel (opened from a
  // button in the world header, or at one extension from its panel's question mark) and pointer input on the canvas.
  // In the world: the glance marks and the card are entities of the extensions' layer; Interaction's select for that
  // layer turns a press and release on the canvas into one select event, which the mount hands to its extension.
  function mountExtensionUi(mounted) {
    const undo = [];
    let openExtensionsPanel = null;
    if (document?.body && mounted.records.some((record) => record.selectable)) {
      const camera = built?.camera || null;
      const viewer = camera
        ? () => {
            camera.updateMatrixWorld();
            const at = camera.matrixWorld.elements;
            return [at[12], at[13], at[14]];
          }
        : null;
      const glances = renderGlanceList({ document, mounted, viewer });
      document.body.append(glances.element);
      undo.push(() => glances.dispose());
      const panelHost = renderPanelHost({ document, board: mounted.panels, onHelp: (key) => openExtensionsPanel?.(key) });
      document.body.append(panelHost.element);
      undo.push(() => panelHost.dispose());
    }
    const canvas = runtime?._impl?.renderer?.domElement;
    if (canvas && built?.camera) {
      const pointer = attachExtensionPointer({ THREE, camera: built.camera, scene: built.scene, canvas, mounted });
      undo.push(() => pointer.dispose());
      if (mounted.world && engine) {
        const select = attachExtensionSelect({ THREE, camera: built.camera, canvas, mounted, select: engine.createSelect(worldScene, sceneRenderer, { layer: mounted.world.layer }) });
        undo.push(() => select.dispose());
        // A Declare widget's card takes real input (press, drag, hover, wheel, keys): the renderer's pick on that one surface.
        const { layer, card } = mounted.world;
        const cardInput = attachCardInput({ THREE, camera: built.camera, canvas, card,
          pick: (ray, ids) => { const hit = sceneRenderer.pick({ origin: ray.origin, direction: ray.direction, allowed: [].concat(ids).map((id) => ({ layer, id })) }); return hit && hit.uv ? hit.uv : null; } });
        undo.push(() => cardInput.dispose());
      }
    }
    const actions = document?.querySelector?.('[data-testid="header-actions"]');
    if (actions && mounted.records.length) {
      let panel = null;
      const button = document.createElement("button");
      button.type = "button";
      button.className = "header-icon-button extensions-toggle";
      button.setAttribute("data-testid", "extensions-toggle");
      button.setAttribute("aria-expanded", "false");
      button.title = "Extensions in this world";
      button.setAttribute("aria-label", "Open the Extensions panel");
      button.innerHTML = '<svg class="header-action-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" focusable="false"><path d="M9 4h6v4h4v6h-4v6H9v-6H5V8h4z"></path></svg>';
      const closePanel = () => {
        if (panel) panel.close();
      };
      mounted.onHelp = (key) => openExtensionsPanel?.(key);
      openExtensionsPanel = (focus = null) => {
        if (panel) return focus ? panel.focus(focus) : undefined;
        panel = renderExtensionsPanel({
          document,
          mounted,
          focus,
          onClose: () => {
            panel = null;
            button.setAttribute("aria-expanded", "false");
          },
        });
        document.body.append(panel.element);
        button.setAttribute("aria-expanded", "true");
        return undefined;
      };
      button.addEventListener("click", () => (panel ? closePanel() : openExtensionsPanel()));
      actions.prepend(button);
      undo.push(() => {
        closePanel();
        button.remove();
      });
    }
    return { dispose: () => { for (const step of undo.splice(0).reverse()) step(); } };
  }
  function bindControls() {
    const canvas = runtime?._impl?.renderer?.domElement;
    controls = canvas
      ? mountViewControls({
          THREE,
          camera: built.camera,
          canvas,
          document,
          window: view,
          onPick: (id) => view.__wowPortals?.cross?.(id),
        })
      : null;
    view.__wowViewControls = controls;
    document.body.setAttribute(
      "data-wow-asset-nodes",
      String(built.render_summary.rendered.scene_includes)
    );
    if (inclusionHost)
      portals = mountViewerPortals({
        THREE,
        document,
        built,
        hostUrl: inclusionHost,
        drawGraph: drawIncludedGraph,
        canvas,
        viewControls: controls,
        onModels: loadIncludedModels,
        visitorPosition,
        logLine,
        listen: (target, type, listener) => {
          target.addEventListener(type, listener);
          removers.push(() => target.removeEventListener(type, listener));
        },
      });
  }
  async function start() {
    try {
      if (!resolved?.graph) throw new Error(loadError || "no graph resolved");
      configureAssetLocation();
      const loaded = await loadScene();
      if (!active())
        throw Object.assign(new Error("scene presentation disposed"), {
          name: "AbortError",
        });
      await composeRenderer((renderAdapter) => build(renderAdapter, loaded));
      if (!active())
        throw Object.assign(new Error("scene presentation disposed"), {
          name: "AbortError",
        });
      if (terminal) {
        publishTerminal(resolved.spatialID);
        logLine(
          `runtime airport: mounted ${terminal.storefront_count} storefronts, ${terminal.npc_count} NPC travelers, destination ${terminal.gate.gate}`
        );
      }
      bindControls();
      const crowdDone = startCrowd(loaded);
      void loadModels(crowdDone)
        .then(loadExtensions)
        .catch((error) => {
          if (active()) logLine("wow extensions ERROR: could not load extensions");
        });
    } catch (error) {
      if (!runtime) {
        try { built?.airport_hud_overlay?.dispose(); } catch {}
        try { built?.airport_entity_runtime?.dispose(); } catch {}
        built = null;
        terminal = null;
        releaseScene();
      }
      if (!active() || error?.name === "AbortError") throw error;
      renderState.error = error?.message || String(error);
      logLine(`M2 wow RENDER ERROR: ${renderState.error}`);
    }
    return { built, alternateRuntime: runtime, renderState };
  }
  // The Scene's host and its renderer: everything drawn from the Scene is freed with them.
  function releaseScene() {
    const shown = host, renderer = sceneRenderer;
    host = sceneRenderer = null;
    try { shown?.dispose(); } catch {}
    try { renderer?.dispose(); } catch {}
  }
  function dispose() {
    if (disposed) return;
    disposed = true;
    loading.abort();
    if (sceneFrame !== null) view.cancelAnimationFrame(sceneFrame);
    sceneFrame = null;
    controls?.dispose();
    portals?.dispose();
    inclusions?.live.close();
    inclusions?.current().undo();
    const mountedExtensions = extensions;
    extensions = null;
    extensionUi?.dispose();
    extensionUi = null;
    if (mountedExtensions) {
      void mountedExtensions.unmount();
      view.__wowExtensions = null;
    }
    for (const remove of removers.splice(0).reverse()) remove();
    try { crowd?.dispose(); } catch {}
    if (crowd) view.__wowCrowd = null;
    crowd = null;
    releaseScene();
  }
  return { start, dispose, runtime: () => runtime };
}
