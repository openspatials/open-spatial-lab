// web/wow-extension-world-entities.mjs
//
// What the extension mount (web/wow-extension-mount.mjs) puts in the world, and how it takes it out again. The mount
// pass decides; this file builds and removes. Two drawings with one shape:
//
//   - createSceneDrawing({ scene, include }): the Lab viewer's. The mount is the one writer of a layer of its own,
//     `extensions` (docs/engine/SCENE-CONTRACT-V0.md, sections 15 and 16), marked `source.format: "application"`. Every
//     thing of an extension is a Scene entity in it, attached (`attach`) to the world node that carries the extension:
//     the glance mark and the card (unlit surfaces whose pictures are dynamic images, turned to the viewer by a
//     `billboard`, selectable by a `select` sensor), the refused and failed markers, and one entity per node the
//     extension makes, under a container entity. A node with a model gets an `include`; the application's `include`
//     resolver (includeResolver below: the Scene Manager's resolveIncludes through the page's admit rule) reads the
//     model, and its entities and assets are added under the node. A node update is a `scene.write` of `transform`. It
//     writes no other layer, reads no viewer pose, and never calls a renderer.
//   - createThreeDrawing({ THREE, document, loadGltf, worldUrl }): the same things as Three.js objects under the node
//     group a caller hands in (buildWowScene's `extension_nodes`), for callers that have no Scene: the discovery check and
//     the mount check's Three cases. The Lab viewer does not use it.
//
// Every entity this file adds carries `extras.ue` ({ role, key, ... }): ownerOf(ref) walks up the parents of a select
// event's ref to the entity that says which extension and which part it belongs to.
import { createUnavailableAssetPlaceholder, makeExtensionMarker, resolveAssetUri } from "./wow-scene.mjs";
import { drawLabelCanvas } from "./label-canvas.mjs";

/** The layer the extension mount writes. */
export const EXTENSION_LAYER = "extensions";
/** Metres per CSS pixel of a surface in the world (2 mm). */
export const METRES_PER_PIXEL = 0.002;
const IDENTITY = Object.freeze({ translation: Object.freeze([0, 0, 0]), rotation: Object.freeze([0, 0, 0, 1]), scale: Object.freeze([1, 1, 1]) });
const MEDIA_TYPES = Object.freeze({ glb: "model/gltf-binary", gltf: "model/gltf+json" });
const MARKER_SIZE = 0.3;
/** The columns of a bent surface (addSurface's curve). */
const CURVE_COLUMNS = 16;
/** A node with no model, or whose model did not load, is drawn as a small box, so it is seen and can be selected. */
const NODE_BOX = 0.2;
const oneLine = (error) => String((error && error.message) || error).replace(/\s+/g, " ").trim();
const poseKey = (node) => JSON.stringify([node.position || null, node.rotation || null, node.scale || null]);

/** A host node's transform ({ position, rotation, scale }) as a Scene transform. */
export function transformOf(node) {
  const position = Array.isArray(node.position) && node.position.length === 3 ? node.position.map(Number) : [0, 0, 0];
  const rotation = Array.isArray(node.rotation) && node.rotation.length === 4 ? node.rotation.map(Number) : [0, 0, 0, 1];
  const scale = Array.isArray(node.scale) && node.scale.length === 3 ? node.scale.map(Number) : [1, 1, 1];
  return { translation: position, rotation, scale };
}

/** The media type of a model address, from its file suffix (glTF only), or null. */
export function modelMediaType(uri) {
  const match = /\.([a-z0-9]+)(?:[?#].*)?$/i.exec(String(uri || ""));
  return match ? MEDIA_TYPES[match[1].toLowerCase()] || null : null;
}

/**
 * includeResolver({ host, resolveIncludes, resolve, importers, base, layer }) -> include(entity, targetLayer):
 * the Scene Manager's post-load include step for one extension entity (SCENE-CONTRACT-V0 section 17).
 * When `host.addIncluded` is supplied, delegates directly to `host.addIncluded` (canonical asset dependency order,
 * zero silent addAsset catches). Falls back to `resolveIncludes` only when a caller supplies no host.
 */
export function includeResolver({ host = null, resolveIncludes = null, resolve, importers = {}, base = null, mode = "report", layer = EXTENSION_LAYER }) {
  if (host && typeof host.addIncluded === "function") {
    return async (entity, targetLayer = layer) => {
      const added = await host.addIncluded(targetLayer, entity, { resolve, importers, baseUri: base, mode });
      const failed = [...(added.report?.skipped ?? []), ...(added.report?.refused ?? [])];
      return {
        addedEntityIds: added.addedEntityIds,
        addedAssets: added.addedAssets,
        problem: failed.length ? failed[0].reason : null,
      };
    };
  }
  return async (entity) => {
    const empty = { geometries: {}, materials: {}, textures: {}, images: {}, bodies: {} };
    const { layer: resolvedLayer } = await resolveIncludes({ kind: "content", source: { uri: base, format: "application" }, entities: [entity], assets: empty, report: {} },
      { resolve, importers, mode });
    const failed = [...(resolvedLayer.report?.skipped ?? []), ...(resolvedLayer.report?.refused ?? [])];
    return { entities: resolvedLayer.entities.filter((item) => item.id !== entity.id), assets: resolvedLayer.assets, problem: failed.length ? failed[0].reason : null };
  };
}

/**
 * The extension mount's layer in a Scene. Nothing is written until open(). Each `add*` returns the entity's id.
 * @param {{ scene: object, layer?: string, include?: Function, worldUrl?: string }} options
 */
export function createSceneDrawing({ scene, layer = EXTENSION_LAYER, include = null, worldUrl = null }) {
  let opened = false, owned = false, closed = false;
  const assets = { geometries: new Set(), materials: new Set(), textures: new Set(), images: new Set() };
  const has = (id) => scene.layers().includes(layer) && scene.find({ layer }).some((ref) => ref.id === id);
  const ref = (id) => ({ layer, id });

  function open() {
    if (opened || closed) return;
    opened = true;
    if (scene.layers().includes(layer)) return;
    scene.addLayer({ kind: "content", source: { uri: null, format: "application" }, navigation: null, environment: null, entities: [],
      assets: { geometries: {}, materials: {}, textures: {}, images: {} } }, { name: layer });
    owned = true;
  }
  function addAsset(kind, key, asset) {
    open();
    if (assets[kind].has(key)) return;
    scene.addAsset(layer, kind, key, asset);
    assets[kind].add(key);
  }
  function dropAsset(kind, key) {
    if (!assets[kind].has(key)) return;
    try { scene.removeAsset(layer, kind, key); assets[kind].delete(key); } catch {}
  }
  function addEntity(id, { parent = null, attach = null, transform = IDENTITY, components = {}, ue = null, name = id }) {
    open();
    scene.addEntity(layer, { id, name, parent, ...(attach ? { attach: { layer: attach.layer, id: attach.id } } : {}), transform,
      components, source: null, extras: ue ? { ue } : {} });
    return id;
  }
  /** The entity and everything under it, deepest first. */
  function treeOf(id) {
    if (!has(id)) return [];
    const all = scene.find({ layer }).map((item) => scene.get(item));
    const order = [];
    const walk = (at) => { for (const child of all) if (child.parent === at) walk(child.id); order.push(at); };
    walk(id);
    return order;
  }
  function removeTree(id) {
    for (const at of treeOf(id)) scene.removeEntity(ref(at));
  }
  /**
   * The mesh of a picture of widthPx by heightPx at `metresPerPixel`: a flat quad, or, with `curve` (a radius in metres),
   * a panel bent round a vertical axis on its viewer's side (+Z), in CURVE_COLUMNS columns, whose edges come forward.
   * glTF's texture coordinates either way: [0, 0] is the top left of the picture (section 15.5).
   */
  const quad = (widthPx, heightPx, metresPerPixel = METRES_PER_PIXEL, curve = null) => {
    const key = metresPerPixel === METRES_PER_PIXEL && !curve ? `ue-quad:${widthPx}x${heightPx}` : `ue-quad:${widthPx}x${heightPx}@${metresPerPixel}${curve ? `~${curve}` : ""}`;
    const w = (widthPx * metresPerPixel) / 2, h = (heightPx * metresPerPixel) / 2;
    if (!curve) {
      addAsset("geometries", key, { type: "mesh", mode: 4, dynamic: false, indices: Uint16Array.from([0, 2, 1, 1, 2, 3]),
        attributes: { POSITION: Float32Array.from([-w, h, 0, w, h, 0, -w, -h, 0, w, -h, 0]), NORMAL: Float32Array.from([0, 0, 1, 0, 0, 1, 0, 0, 1, 0, 0, 1]),
          TEXCOORD_0: Float32Array.from([0, 0, 1, 0, 0, 1, 1, 1]) } });
      return key;
    }
    // Column i has a top vertex (2i) and a bottom one (2i + 1), at angle a round the axis at [0, *, curve].
    const span = (2 * w) / curve, position = [], normal = [], uv = [], indices = [];
    for (let i = 0; i <= CURVE_COLUMNS; i += 1) {
      const u = i / CURVE_COLUMNS, a = (u - 0.5) * span, x = curve * Math.sin(a), z = curve * (1 - Math.cos(a));
      position.push(x, h, z, x, -h, z);
      normal.push(-Math.sin(a), 0, Math.cos(a), -Math.sin(a), 0, Math.cos(a));
      uv.push(u, 0, u, 1);
      if (i < CURVE_COLUMNS) indices.push(2 * i, 2 * i + 1, 2 * i + 2, 2 * i + 2, 2 * i + 1, 2 * i + 3);
    }
    addAsset("geometries", key, { type: "mesh", mode: 4, dynamic: false, indices: Uint16Array.from(indices),
      attributes: { POSITION: Float32Array.from(position), NORMAL: Float32Array.from(normal), TEXCOORD_0: Float32Array.from(uv) } });
    return key;
  };

  /**
   * A picture in the world: an unlit surface whose picture is a dynamic image of widthPx by heightPx (`metresPerPixel`,
   * 2 mm a pixel by default; flat, or bent with `curve`), attached to `attach`, turned to the viewer by `billboard`,
   * selectable. -> { id, image, write(pixels), remove() }
   */
  function addSurface(id, { attach, translation = [0, 0, 0], widthPx, heightPx, billboard, pixels, ue, metresPerPixel = METRES_PER_PIXEL, curve = null }) {
    open();
    addAsset("images", id, { dynamic: true, width: widthPx, height: heightPx, ...(pixels ? { pixels } : {}) });
    addAsset("textures", id, { image: id });
    addAsset("materials", id, { model: "unlit", baseColorFactor: [1, 1, 1, 1], baseColorTexture: { texture: id, texCoord: 0 }, doubleSided: true, alphaMode: "BLEND" });
    addEntity(id, { attach, transform: { ...IDENTITY, translation }, ue,
      components: { mesh: { primitives: [{ geometry: quad(widthPx, heightPx, metresPerPixel, curve), material: id }] }, ...(billboard ? { billboard } : {}), sensor: { type: "select", enabled: true } } });
    return {
      id, image: id,
      write(next) { return scene.writeImage(layer, id, { width: widthPx, height: heightPx, pixels: next }); },
      remove() {
        if (has(id)) removeTree(id);
        dropAsset("materials", id);
        dropAsset("textures", id);
        dropAsset("images", id);
      },
    };
  }

  /**
   * An anchor the application places (DW-09): an entity with nothing to draw and no parent, whose transform the
   * application hands in (the viewer's pose, for a surface kept in front of the viewer); surfaces attach to it.
   * -> { id, ref, place(transform), remove() }. place writes only a transform that changed.
   */
  function addAnchor(id, transform = IDENTITY) {
    let last = JSON.stringify(transform);
    if (!has(id)) addEntity(id, { transform, components: {}, ue: { role: "anchor" } });
    return {
      id, ref: ref(id),
      place(next) {
        const said = JSON.stringify(next);
        if (said === last || !has(id)) return false;
        last = said;
        scene.write(ref(id), "transform", next);
        return true;
      },
      remove() { if (has(id)) removeTree(id); },
    };
  }

  /** The mesh of a small box of `size`, warn-tinted or not. */
  function boxMesh(size, warn) {
    const geometry = `ue-box:${size}`, material = warn ? "ue-marker:warn" : "ue-marker:ok";
    addAsset("geometries", geometry, { type: "box", size: [size, size, size] });
    addAsset("materials", material, { model: "unlit", baseColorFactor: warn ? [1, 0.42, 0.23, 1] : [0.49, 0.88, 0.66, 1], doubleSided: false, alphaMode: "OPAQUE" });
    return { primitives: [{ geometry, material }] };
  }
  /** A refused or failed marker: a small box, warn-tinted, attached to the carrying node. */
  function addMarker(id, { attach, index = 0, warn = true, ue }) {
    return addEntity(id, { attach, transform: { ...IDENTITY, translation: [0.75 * index, MARKER_SIZE / 2, 0] }, ue,
      components: { mesh: boxMesh(MARKER_SIZE, warn) } });
  }

  // ---- The drawing the mount pass uses ----
  const handles = new Map();
  const nodeId = (record, composed) => `ue-node:${record.label}#${record.index}:${composed}`;

  async function includeModel(handle, node, record) {
    const reference = node.reference || "";
    handle.reference = reference;
    for (const child of [...handle.included]) removeTree(child);
    handle.included = [];
    if (!reference) return;
    const uri = resolveAssetUri(reference, worldUrl);
    // The include is written on the node entity when it is added. A node whose model changes later is put back with the
    // new one (an entity's components are not writable), when nothing else is under it yet.
    let withInclude = scene.get(ref(handle.id));
    if (withInclude.components.include?.uri !== uri) {
      withInclude = { ...withInclude, components: { ...withInclude.components, include: { uri, mediaType: modelMediaType(uri) } } };
      if (!scene.find({ layer }).some((item) => scene.get(item).parent === handle.id)) {
        scene.removeEntity(ref(handle.id));
        scene.addEntity(layer, withInclude);
      }
    }
    // A model that does not load leaves the node in place with the host's warn-tinted box.
    const unavailable = (problem) => {
      handle.problem = problem;
      const id = `${handle.id}/unavailable`;
      if (closed || !has(handle.id) || handle.reference !== reference || has(id)) return;
      addEntity(id, { parent: handle.id, components: { mesh: boxMesh(NODE_BOX, true) }, ue: { role: "model", key: handle.key, composed: handle.composed, problem } });
      handle.included.push(id);
    };
    if (typeof include !== "function") { unavailable("no include resolver"); return; }
    const includeId = `${handle.id}/include`;
    const includeEntity = {
      id: includeId,
      name: includeId,
      parent: handle.id,
      transform: IDENTITY,
      components: { include: { uri, mediaType: modelMediaType(uri) } },
      source: null,
      extras: { ue: { role: "model", key: handle.key, composed: handle.composed } },
    };
    let made;
    try { made = await include(includeEntity, layer); } catch (error) { unavailable(oneLine(error)); return; }
    if (closed || !has(handle.id) || handle.reference !== reference) {
      if (has(includeId)) removeTree(includeId);
      return;
    }
    if (made && Array.isArray(made.addedEntityIds)) {
      if (made.addedEntityIds.length > 1) {
        handle.included.push(includeId);
        handle.problem = made.problem || null;
        return;
      }
      if (has(includeId)) removeTree(includeId);
      unavailable(made.problem || "the model holds nothing to draw");
      return;
    }
    const pending = [...(made?.entities ?? [])];
    for (let guard = pending.length + 1; pending.length && guard > 0; guard -= 1) {
      for (const entity of [...pending]) {
        if (entity.parent !== handle.id && !has(entity.parent)) continue;
        scene.addEntity(layer, { ...entity, extras: { ...entity.extras, ue: { role: "model", key: handle.key, composed: handle.composed } } });
        pending.splice(pending.indexOf(entity), 1);
        if (entity.parent === handle.id) handle.included.push(entity.id);
      }
    }
    handle.problem = made?.problem || null;
    if (!handle.included.length) unavailable(made?.problem || "the model holds nothing to draw");
  }

  return {
    kind: "scene",
    layer,
    open,
    addSurface,
    addAnchor,
    addMarker,
    removeTree,
    has,
    /** The extension part an entity of this layer belongs to: its own or its nearest parent's `extras.ue`, or null. */
    ownerOf(target) {
      if (!target || target.layer !== layer) return null;
      for (let id = target.id; id && has(id);) {
        const entity = scene.get(ref(id));
        if (entity.extras && entity.extras.ue) return entity.extras.ue;
        id = entity.parent;
      }
      return null;
    },
    // A node's placeholder is the glance mark's place in the world; nothing to add or take away here.
    placeholder() { return null; },
    dropPlaceholder() {},
    marker(record, name, { status, stage, index }) {
      if (has(name)) return { id: name, name };
      addMarker(name, { attach: record.node.carrier_ref, index, ue: { role: "marker", key: `${record.label}#${record.index}`, status, stage } });
      return { id: name, name, mountMade: true };
    },
    dropMarker(handle) { if (handle && handle.mountMade && has(handle.id)) removeTree(handle.id); },
    container(record) {
      const id = `ue-extension:${record.label}#${record.index}`;
      // Everything under the container can be selected; the mount hands a select only to an extension that may take it.
      addEntity(id, { attach: record.node.carrier_ref, components: { sensor: { type: "select", enabled: true } }, ue: { role: "container", key: `${record.label}#${record.index}` } });
      return { id, kind: "container" };
    },
    dropContainer(handle) { if (handle && has(handle.id)) removeTree(handle.id); },
    node(record, node, parent) {
      const id = nodeId(record, node.composed);
      const handle = { id, key: `${record.label}#${record.index}`, composed: node.composed, parent: parent.id, poseKey: poseKey(node), reference: "", included: [], problem: null };
      const uri = node.reference ? resolveAssetUri(node.reference, worldUrl) : null;
      addEntity(id, { parent: parent.id, transform: transformOf(node), name: node.name || String(node.composed),
        components: uri ? { include: { uri, mediaType: modelMediaType(uri) } } : { mesh: boxMesh(NODE_BOX, false) },
        ue: { role: "node", key: handle.key, composed: node.composed } });
      handles.set(id, handle);
      return handle;
    },
    changed: (handle, node) => handle.poseKey !== poseKey(node),
    place(handle, node) {
      handle.poseKey = poseKey(node);
      if (has(handle.id)) scene.write(ref(handle.id), "transform", transformOf(node));
    },
    isUnder: (handle, parent) => handle.parent === parent.id,
    move(handle, parent) {
      // The Scene has no re-parenting write: the node and what is under it are taken out and put back under the parent.
      const tree = treeOf(handle.id).map((id) => scene.get(ref(id)));
      for (const entity of tree) scene.removeEntity(ref(entity.id));
      for (const entity of tree.reverse()) scene.addEntity(layer, entity.id === handle.id ? { ...entity, parent: parent.id } : entity);
      handle.parent = parent.id;
    },
    referenceOf: (handle) => handle.reference,
    resource(record, handle, node) { return includeModel(handle, node, record); },
    dropNode(handle) {
      if (has(handle.id)) removeTree(handle.id);
      handles.delete(handle.id);
    },
    /** Everything this drawing wrote goes: entities, assets and, when it made it, the layer. */
    close() {
      if (closed) return;
      closed = true;
      if (!opened || !scene.layers().includes(layer)) return;
      if (owned) { scene.removeLayer(layer); return; }
      for (const item of scene.find({ layer })) if (has(item.id) && scene.get(item).parent === null) removeTree(item.id);
      for (const kind of ["materials", "textures", "images", "geometries"]) for (const key of [...assets[kind]]) dropAsset(kind, key);
    },
  };
}

function disposeObject(root) {
  if (!root || typeof root.traverse !== "function") return;
  root.traverse((object) => {
    if (object.geometry && typeof object.geometry.dispose === "function") object.geometry.dispose();
    const materials = Array.isArray(object.material) ? object.material : object.material ? [object.material] : [];
    for (const material of materials) {
      if (material && material.map && typeof material.map.dispose === "function") material.map.dispose();
      if (material && typeof material.dispose === "function") material.dispose();
    }
  });
}

/**
 * The same parts as Three.js objects under each node's `group` (buildWowScene's extension nodes), for a mount pass that
 * is given no Scene. Labels are drawn only with a document. Models load through the injected glTF loader.
 */
export function createThreeDrawing({ THREE, document: doc = null, loadGltf = null, worldUrl = null }) {
  const gltfCache = new Map();
  let closed = false;

  function label(object, lines, warn) {
    if (!doc) return;
    const canvas = drawLabelCanvas(doc, lines, { background: "rgba(10, 12, 18, 0.85)", stroke: warn ? "#ff6b3a" : "#7ee0a8", color: "#ffffff" }, { width: 768 });
    if (!canvas) return;
    const sprite = new THREE.Sprite(new THREE.SpriteMaterial({ map: new THREE.CanvasTexture(canvas), depthTest: false, transparent: true }));
    const width = 1.4;
    sprite.scale.set(width, (width * canvas.height) / canvas.width, 1);
    sprite.position.y = 1.15;
    sprite.name = `ue-label:${lines[0]}`;
    object.add(sprite);
  }

  return {
    kind: "three",
    open() {},
    placeholder(node) {
      if (!node.group) return null;
      if (!node.placeholder) {
        node.placeholder = makeExtensionMarker(THREE, `wow-extension-placeholder:${node.label}`);
        node.group.add(node.placeholder);
      }
      return node.placeholder;
    },
    dropPlaceholder(node) {
      if (!node.placeholder || !node.placeholder.parent) return;
      node.placeholder.parent.remove(node.placeholder);
      disposeObject(node.placeholder);
    },
    marker(record, name, { status, stage, detail, index }) {
      if (!record.group) return null;
      // A declaration buildWowScene refused already has its marker.
      let marker = record.group.children.find((child) => child.name === name) || null;
      if (!marker) {
        marker = makeExtensionMarker(THREE, name, { stage, detail });
        marker.position.x = 0.75 * index;
        record.group.add(marker);
        marker.userData.ueMountMarker = true;
      }
      if (doc && !marker.children.some((child) => /^ue-label:/.test(child.name))) label(marker, [record.label, `${status} at ${stage}`], true);
      return marker;
    },
    dropMarker(marker) {
      if (!marker || !marker.userData.ueMountMarker) return;
      marker.removeFromParent();
      disposeObject(marker);
    },
    container(record) {
      const container = new THREE.Group();
      container.name = `ue-extension:${record.label}#${record.index}`;
      container.userData = { binding: record.validation.effective.module.binding, module: record.module_url, attachment: record.attachment.index };
      if (record.group) record.group.add(container);
      return container;
    },
    dropContainer(container) {
      if (!container) return;
      container.removeFromParent();
      disposeObject(container);
    },
    node(record, node, parent) {
      const object = new THREE.Group();
      object.name = `ue-node:${node.name || node.composed}`;
      object.userData = {
        composed: node.composed, reference: "", kind: node.kind || null, class: node.class ?? null,
        attachment: node.attachment, extension: `${record.label}#${record.index}`,
      };
      parent.add(object);
      this.place(object, node);
      if (doc) label(object, [node.name || String(node.composed)], false);
      return object;
    },
    changed: (object, node) => object.userData.poseKey !== poseKey(node),
    place(object, node) {
      const { translation, rotation, scale } = transformOf(node);
      object.position.fromArray(translation);
      object.quaternion.fromArray(rotation);
      object.scale.fromArray(scale);
      object.userData.poseKey = poseKey(node);
    },
    isUnder: (object, parent) => object.parent === parent,
    move(object, parent) { parent.add(object); },
    referenceOf: (object) => object.userData.reference,
    async resource(record, object, node) {
      for (const child of [...object.children]) if (child.userData && child.userData.ueResource) {
        object.remove(child);
        disposeObject(child);
      }
      const reference = node.reference || "";
      object.userData.reference = reference;
      if (!reference) return;
      const url = resolveAssetUri(reference, worldUrl);
      let model = null, error = null;
      try {
        if (!loadGltf) throw new Error("no glTF loader injected");
        if (!gltfCache.has(url)) gltfCache.set(url, Promise.resolve().then(() => loadGltf(url, { label: record.label, uri: reference })));
        const template = await gltfCache.get(url);
        if (!template) throw new Error("the loader returned no scene");
        model = template.clone(true);
        model.name = `ue-resource:${reference}`;
      } catch (failure) {
        error = oneLine(failure);
        model = createUnavailableAssetPlaceholder(THREE, `${node.name || node.composed}`);
        model.userData.ueResourceError = error;
        if (doc) label(model, [node.name || String(node.composed), "model unavailable"], true);
      }
      if (closed || object.userData.reference !== reference || !object.parent) {
        disposeObject(model);
        return;
      }
      model.userData.ueResource = true;
      object.add(model);
    },
    dropNode(object) {
      object.removeFromParent();
      disposeObject(object);
    },
    /** The extension node an object belongs to, for the pointer: { container, composed } or null. */
    targetOf(object, containers) {
      let node = null;
      for (let at = object; at; at = at.parent) {
        if (!node && typeof at.name === "string" && at.name.startsWith("ue-node:")) node = at;
        if (containers.includes(at)) return node ? { container: at, composed: node.userData.composed } : null;
      }
      return null;
    },
    close() { closed = true; },
  };
}

export default { createSceneDrawing, createThreeDrawing, includeResolver, transformOf, modelMediaType, EXTENSION_LAYER, METRES_PER_PIXEL };
