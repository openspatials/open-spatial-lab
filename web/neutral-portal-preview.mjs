/*
 * Adapter-neutral portal window for Scene-capable renderers without a Three.js scene graph.
 *
 * Consumes the same destination bounded preview (`resolveBoundedPreview` -> `wow_bounded_preview`),
 * imports destination nodes through the neutral Web of Worlds importer into a plain `scene/0`,
 * renders that scene into an offscreen adapter RenderTarget using the proper 180-degree portal
 * camera glue, and displays the result through a projective circular aperture on the authored
 * disc's front face. Zero Three.js imports and zero engine-specific renderer symbols.
 */
import {
  glueCameraThroughFrames,
  normalizeVec3,
  portalEntrySideAllowed,
} from "./live-adapter-portal-geometry.mjs";
import { windowEntryFrom } from "./main-demo-window.mjs";

const PORTAL_VIEWER_SIDE_TOLERANCE_M = 0.1;
const WAY_BACK_REACH_M = 0.25;
const CLOSED_RING_CENTER_Y = 1.35;
const COLOR_NOWHERE = 0x2a2d33;
const COLOR_OFFLINE = 0x28344f;
const COLOR_DEFAULT_BG = 0x0b1020;
const COLOR_CLOSED_FACE = 0x2a2d33;
const IDENTITY_TRANSFORM = Object.freeze({
  translation: Object.freeze([0, 0, 0]),
  rotation: Object.freeze([0, 0, 0, 1]),
  scale: Object.freeze([1, 1, 1]),
});

const ENGINE_MODULES = Object.freeze({
  scene: "./scene.mjs",
  wow: "../import/wow/to-scene.mjs",
  matrix: "../core/matrix.mjs",
});

let engineModulesPromise = null;
function loadEngineModules() {
  if (!engineModulesPromise) {
    const managerUrl = import.meta.resolve("#scene-manager");
    engineModulesPromise = Promise.all([
      import(new URL(ENGINE_MODULES.scene, managerUrl).href),
      import(new URL(ENGINE_MODULES.wow, managerUrl).href),
      import(new URL(ENGINE_MODULES.matrix, managerUrl).href),
    ]).then(([sceneMod, wowMod, matrixMod]) => ({
      createScene: sceneMod.createScene,
      wowImporter: wowMod.wowImporter,
      readOslPrimitive: wowMod.readOslPrimitive,
      decomposeMatrix: matrixMod.decomposeMatrix,
    }));
  }
  return engineModulesPromise;
}

function srgbToLinear(c) {
  return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
}

function parseHexColorLinear(value, fallbackHex = COLOR_OFFLINE) {
  let num = fallbackHex;
  if (typeof value === "number" && Number.isFinite(value)) {
    num = value >>> 0;
  } else if (typeof value === "string") {
    const match = /^#?([0-9a-f]{6})$/i.exec(value.trim());
    if (match) num = parseInt(match[1], 16);
  }
  return [
    srgbToLinear(((num >> 16) & 255) / 255),
    srgbToLinear(((num >> 8) & 255) / 255),
    srgbToLinear((num & 255) / 255),
  ];
}

function portalSideForLocalZ(z, toleranceM = PORTAL_VIEWER_SIDE_TOLERANCE_M) {
  const value = Number(z);
  if (!Number.isFinite(value)) return null;
  return value < -toleranceM ? "back" : "front";
}

function forwardFromQuaternion(q) {
  const x = Number(q?.[0]) || 0;
  const y = Number(q?.[1]) || 0;
  const z = Number(q?.[2]) || 0;
  const w = Number.isFinite(Number(q?.[3])) ? Number(q[3]) : 1;
  return normalizeVec3([
    -2 * (x * z + w * y),
    -2 * (y * z - w * x),
    -(1 - 2 * (x * x + y * y)),
  ], [0, 0, -1]);
}

function previewGraphFromContent(content) {
  const [rootNode, ...others] = content.nodes;
  const nodes = {};
  for (const node of content.nodes) {
    const authored = node.extension && node.extension.authored_wow_content;
    const proxy = authored && /^osl-primitive:/i.test(String(node.spatialAssetURI || ""));
    nodes[node.id] = {
      id: node.id,
      label: node.label,
      names: node.names,
      localTransform: node.matrix,
      ...(node.spatialAssetURI && !proxy && !node.closed ? { spatialAssetURI: node.spatialAssetURI } : {}),
      ...(node.appearanceURI && !proxy ? { appearanceURI: node.appearanceURI } : {}),
      children: node === rootNode ? others.map((other) => other.id) : [],
      webofworlds_extension: { ...(node.extension || {}), source_url: node.url },
    };
  }
  return { spatialID: content.arrival, root: rootNode.id, nodes };
}

function buildGridMeshGeometry(sizeM, divisions) {
  const half = sizeM * 0.5;
  const count = Math.max(1, Math.round(divisions));
  const step = sizeM / count;
  const centerIdx = count / 2;
  const centerRgb = [1, 1, 1];
  const lineRgb = parseHexColorLinear(0x88aacc);
  const positions = [];
  const colors = [];
  const indices = [];
  let v = 0;
  const pushLine = (x0, z0, x1, z1, rgb) => {
    positions.push(x0, 0, z0, x1, 0, z1);
    colors.push(rgb[0], rgb[1], rgb[2], rgb[0], rgb[1], rgb[2]);
    indices.push(v, v + 1);
    v += 2;
  };
  for (let i = 0; i <= count; i += 1) {
    const p = -half + i * step;
    const rgb = Math.abs(i - centerIdx) < 1e-6 ? centerRgb : lineRgb;
    pushLine(-half, p, half, p, rgb);
    pushLine(p, -half, p, half, rgb);
  }
  return {
    type: "mesh",
    dynamic: false,
    mode: 1,
    attributes: { POSITION: positions, COLOR_0: colors },
    indices,
  };
}

function buildDiscMeshGeometry(radius, segments = 48) {
  const positions = [0, 0, 0];
  const normals = [0, 0, 1];
  const indices = [];
  for (let i = 0; i <= segments; i += 1) {
    const angle = (i / segments) * Math.PI * 2;
    positions.push(Math.cos(angle) * radius, Math.sin(angle) * radius, 0);
    normals.push(0, 0, 1);
  }
  for (let i = 1; i <= segments; i += 1) indices.push(i, i + 1, 0);
  return {
    type: "mesh",
    dynamic: false,
    mode: 4,
    attributes: { POSITION: positions, NORMAL: normals },
    indices,
  };
}

function multiplyMat4(a, b) {
  const out = new Array(16).fill(0);
  for (let c = 0; c < 4; c += 1) {
    for (let r = 0; r < 4; r += 1) {
      for (let k = 0; k < 4; k += 1) out[c * 4 + r] += a[k * 4 + r] * b[c * 4 + k];
    }
  }
  return out;
}

/** Composes a destination bounded preview (`wow_bounded_preview`) into a neutral `scene/0`. */
export async function composeNeutralBoundedPreview(content) {
  if (content?.kind !== "wow_bounded_preview") {
    throw new Error("a portal shows only its destination's bounded preview");
  }
  const { createScene, wowImporter, readOslPrimitive, decomposeMatrix } = await loadEngineModules();
  const scene = createScene();

  if (content.preview_kind !== "nodes" || !Array.isArray(content.nodes) || !content.nodes.length) {
    const bgHex = content.preview_kind === "color" && content.color
      ? content.color
      : content.preview_kind === "none"
        ? COLOR_NOWHERE
        : COLOR_OFFLINE;
    scene.addLayer({
      schema: "scene-layer/0",
      name: "preview",
      kind: "content",
      visible: true,
      placement: IDENTITY_TRANSFORM,
      source: { uri: content.destination ?? null, format: "application" },
      info: null,
      navigation: null,
      environment: {
        background: { skyColor: parseHexColorLinear(bgHex) },
        color: null,
        intensity: null,
        image: null,
      },
      entities: [],
      assets: { geometries: {}, materials: {}, textures: {}, images: {} },
    }, { name: "preview", role: "world", visible: true });
    return {
      scene,
      source: "world_preview_flat",
      revision: content.revision,
      presentation: {
        preview_kind: content.preview_kind,
        node_ids: [],
        closed_portals: [],
      },
    };
  }

  const graph = previewGraphFromContent(content);
  const { layer: imported } = await wowImporter.import(
    { uri: content.destination || "wow:preview", text: JSON.stringify(graph) },
    { mode: "report", options: { name: "preview" } },
  );

  const worldMat = Array.isArray(content.world_transform) && content.world_transform.length === 16
    ? content.world_transform.map(Number)
    : [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];
  let placement = IDENTITY_TRANSFORM;
  try { placement = decomposeMatrix(worldMat); } catch { placement = IDENTITY_TRANSFORM; }

  const hasDirectional = imported.entities.some((entity) => entity.components?.light?.type === "directional");
  const hasAmbient = imported.environment?.color != null;
  const environment = {
    background: imported.environment?.background ?? { skyColor: parseHexColorLinear(COLOR_DEFAULT_BG) },
    color: hasAmbient ? imported.environment.color : [1, 1, 1],
    intensity: hasAmbient ? imported.environment.intensity : 0.65,
    image: imported.environment?.image ?? null,
  };
  const entities = [...imported.entities];
  if (!hasDirectional) {
    entities.push({
      id: "preview-default-key-light",
      name: "Preview key light",
      parent: null,
      transform: IDENTITY_TRANSFORM,
      components: {
        light: {
          type: "directional",
          color: [1, 1, 1],
          intensity: 0.85,
          direction: normalizeVec3([-2, -4, -3], [0, -1, 0]),
          range: null,
          spot: null,
          scope: "global",
        },
      },
      source: null,
      extras: {},
    });
  }

  scene.addLayer({
    ...imported,
    environment,
    entities,
  }, { name: "preview", role: "world", placement, visible: true });

  const aidEntities = [];
  const aidGeometries = {};
  const aidMaterials = {};
  const closed = [];
  const way = content.window_frame?.ground_center ?? null;

  for (const node of content.nodes) {
    const localMat = Array.isArray(node.matrix) && node.matrix.length === 16
      ? node.matrix.map(Number)
      : [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];
    let nodeTransform = IDENTITY_TRANSFORM;
    try { nodeTransform = decomposeMatrix(localMat); } catch { nodeTransform = IDENTITY_TRANSFORM; }

    if (node.closed) {
      const worldNode = multiplyMat4(worldMat, localMat);
      const wayBack = Boolean(
        content.join_in_preview && way
        && Math.hypot(worldNode[12] - way[0], worldNode[14] - way[2]) <= WAY_BACK_REACH_M,
      );
      closed.push({ id: node.id, label: node.label, way_back: wayBack });
      if (!wayBack) {
        if (!aidGeometries["closed-disc"]) {
          aidGeometries["closed-disc"] = buildDiscMeshGeometry(0.97, 48);
          aidMaterials["closed-face"] = {
            model: "unlit",
            baseColorFactor: [...parseHexColorLinear(COLOR_CLOSED_FACE), 1],
            doubleSided: true,
            alphaMode: "OPAQUE",
          };
        }
        const holderId = `closed-portal:${node.id}`;
        aidEntities.push({
          id: holderId,
          name: `closed-portal:${node.label || node.id}`,
          parent: null,
          transform: nodeTransform,
          components: {},
          source: null,
          extras: {},
        });
        aidEntities.push({
          id: `${holderId}:face`,
          name: "closed-portal-face",
          parent: holderId,
          transform: {
            translation: [0, CLOSED_RING_CENTER_Y, 0],
            rotation: [0, 0, 0, 1],
            scale: [0.9, 1.4, 1],
          },
          components: { mesh: { primitives: [{ geometry: "closed-disc", material: "closed-face" }] } },
          source: null,
          extras: {},
        });
      }
      continue;
    }

    const primitive = node.spatialAssetURI ? readOslPrimitive(node.spatialAssetURI) : null;
    if (primitive && primitive.shape === "grid") {
      const gKey = `grid:${node.id}`;
      const mKey = "grid-material";
      aidGeometries[gKey] = buildGridMeshGeometry(primitive.size_m, primitive.divisions);
      if (!aidMaterials[mKey]) {
        aidMaterials[mKey] = {
          model: "unlit",
          baseColorFactor: [1, 1, 1, 0.28],
          doubleSided: true,
          alphaMode: "BLEND",
        };
      }
      aidEntities.push({
        id: gKey,
        name: `osl-grid:${node.label || node.id}`,
        parent: null,
        transform: nodeTransform,
        components: { mesh: { primitives: [{ geometry: gKey, material: mKey }] } },
        source: null,
        extras: {},
      });
    }
  }

  if (aidEntities.length) {
    scene.addLayer({
      schema: "scene-layer/0",
      name: "preview-aids",
      kind: "content",
      visible: true,
      placement,
      source: { uri: null, format: "application" },
      info: null,
      navigation: null,
      environment: null,
      entities: aidEntities,
      assets: { geometries: aidGeometries, materials: aidMaterials, textures: {}, images: {} },
    }, { name: "preview-aids", role: "application", placement, visible: true });
  }

  return {
    scene,
    source: "world_preview_nodes",
    revision: content.revision,
    presentation: {
      preview_kind: "nodes",
      node_ids: content.nodes.map((node) => node.id),
      radius_m: content.radius_m ?? null,
      closed_portals: closed,
    },
  };
}

function clampRtDimension(value, fallback) {
  const n = Math.round(Number(value) || fallback);
  return Math.max(64, Math.min(1280, n));
}

function readCameraState(adapter, camera) {
  if (camera && camera.position && camera.quaternion) {
    camera.updateMatrixWorld?.(true);
    const position = typeof camera.position.toArray === "function"
      ? camera.position.toArray()
      : Array.from(camera.position);
    const quaternion = typeof camera.quaternion.toArray === "function"
      ? camera.quaternion.toArray()
      : Array.from(camera.quaternion);
    return {
      position,
      quaternion,
      fovDeg: Number(camera.fov) || 50,
      near: Number(camera.near) || 0.1,
      far: Number(camera.far) || 1000,
    };
  }
  const rig = adapter.getCameraTransform?.();
  if (rig && Array.isArray(rig.position) && Array.isArray(rig.quaternion)) {
    return {
      position: rig.position.slice(0, 3),
      quaternion: rig.quaternion.slice(0, 4),
      fovDeg: Number(rig.fovDeg) || 50,
      near: Number(rig.near) || 0.1,
      far: Number(rig.far) || 1000,
    };
  }
  return null;
}

/**
 * Mounts an adapter-neutral projective circular aperture over the authored portal disc
 * and drives an offscreen RenderTarget preview of the destination's bounded preview.
 */
export function createNeutralDocumentPortal({
  adapter,
  key,
  entry,
  disc,
  standoffM = 0.012,
  resolveDestination = null,
  isCurrent = () => true,
  signal = null,
}) {
  const initialW = clampRtDimension(adapter.canvas?.width, 640);
  const initialH = clampRtDimension(adapter.canvas?.height, 420);
  const preview = adapter.createRenderedTexture({ width: initialW, height: initialH });
  adapter.setRenderedTextureUpdate(preview, "NONE");

  const previewCamera = adapter.createPerspectiveCamera({
    fov: 50,
    aspect: initialW / initialH,
    near: 0.1,
    far: 1000,
  });

  const circleGeom = adapter.createGeometry({ type: "circle", radius: disc.radius_m, segments: 64 });
  const windowMaterial = adapter.createMaterial({
    type: "basic",
    color: 0xffffff,
    map: preview.texture,
    projective: true,
    projectiveViewport: [0, 0, 1, 1],
    side: "front",
  });
  const aperture = adapter.createMesh(circleGeom, windowMaterial);
  adapter.setName(aperture, "x3d-portal-aperture");

  const r = entry.frame.right;
  const u = entry.frame.up;
  const f = entry.frame.forward;
  const offset = disc.height_m / 2 + standoffM;
  adapter.setLocalMatrix(aperture, [
    r[0], r[1], r[2], 0,
    u[0], u[1], u[2], 0,
    f[0], f[1], f[2], 0,
    disc.center[0] + f[0] * offset,
    disc.center[1] + f[1] * offset,
    disc.center[2] + f[2] * offset,
    1,
  ]);
  adapter.add(adapter.sceneRoot, aperture);
  adapter.setVisible(aperture, false);

  let disposed = false;
  let activeEntry = entry;
  let windowTarget = entry.target_frame ?? null;
  let destinationContent = null;
  let composition = null;
  let contentStatus = "loading";
  let contentError = null;
  let resolvePromise = null;
  let appliedFrames = 0;
  let lastGate = null;

  const isAlive = () => !disposed && !signal?.aborted && isCurrent();

  function ensureDestination() {
    if (resolvePromise || !isAlive() || typeof resolveDestination !== "function") return resolvePromise;
    resolvePromise = Promise.resolve()
      .then(() => resolveDestination(entry))
      .then(async (content) => {
        if (!isAlive()) return null;
        if (!content || content.kind !== "wow_bounded_preview") {
          throw new Error("a portal shows only its destination's bounded preview");
        }
        const composed = await composeNeutralBoundedPreview(content);
        if (!isAlive()) return null;
        destinationContent = content;
        composition = composed;
        activeEntry = windowEntryFrom(entry, { status: "ready", value: content });
        windowTarget = activeEntry.target_frame ?? windowTarget;
        adapter.bindRenderedTextureScene(preview, composed.scene, previewCamera);
        contentStatus = "ready";
        contentError = null;
        return composed;
      })
      .catch((error) => {
        if (!isAlive()) return null;
        contentStatus = "error";
        contentError = error?.message ?? String(error);
        return null;
      });
    return resolvePromise;
  }

  function update(camera = null) {
    if (!isAlive()) return false;
    if (typeof resolveDestination === "function") void ensureDestination();
    const cam = readCameraState(adapter, camera);
    if (!cam) {
      adapter.setRenderedTextureUpdate(preview, "NONE");
      adapter.setVisible(aperture, false);
      lastGate = { portal_key: key, live: false, reason: "camera_unavailable", viewer_side: null };
      return false;
    }

    const camFwd = forwardFromQuaternion(cam.quaternion);
    const glued = glueCameraThroughFrames(
      activeEntry.frame,
      activeEntry.target_frame,
      cam.position,
      camFwd,
    );
    const viewerSide = glued ? portalSideForLocalZ(glued.source_local.z) : null;
    const allowed = Boolean(glued && viewerSide && portalEntrySideAllowed(activeEntry.traversal, viewerSide));
    if (!allowed) {
      adapter.setRenderedTextureUpdate(preview, "NONE");
      adapter.setVisible(aperture, false);
      lastGate = { portal_key: key, live: false, reason: "camera_on_blocked_side", viewer_side: viewerSide };
      return false;
    }

    if (contentStatus !== "ready") {
      adapter.setRenderedTextureUpdate(preview, "NONE");
      adapter.setVisible(aperture, false);
      lastGate = {
        portal_key: key,
        live: false,
        reason: contentStatus === "error" ? "canonical_destination_unavailable" : "canonical_destination_loading",
        viewer_side: viewerSide,
      };
      return false;
    }

    const targetW = clampRtDimension(adapter.canvas?.width, preview.width);
    const targetH = clampRtDimension(adapter.canvas?.height, preview.height);
    if (typeof adapter.resizeRenderedTexture === "function" && (preview.width !== targetW || preview.height !== targetH)) {
      adapter.resizeRenderedTexture(preview, { width: targetW, height: targetH });
    }

    const aspect = Number.isFinite(Number(camera?.aspect)) && Number(camera.aspect) > 0
      ? Number(camera.aspect)
      : (adapter.canvas?.width || targetW) / Math.max(1, adapter.canvas?.height || targetH);
    previewCamera.fov = cam.fovDeg;
    previewCamera.aspect = aspect;
    previewCamera.near = cam.near;
    previewCamera.far = Math.max(cam.far, 80);
    previewCamera.updateProjectionMatrix();
    adapter.setCameraPose(previewCamera, {
      position: glued.position,
      lookAt: [
        glued.position[0] + glued.forward[0] * 4,
        glued.position[1] + glued.forward[1] * 4,
        glued.position[2] + glued.forward[2] * 4,
      ],
    });

    const aw = activeEntry.preview_awareness;
    if (aw && aw.valid && !aw.flat && Array.isArray(aw.forward) && Array.isArray(aw.plane_point)) {
      const af = aw.forward;
      const pt = aw.plane_point;
      const setback = Number(aw.plane_setback_m) || 0;
      const constant = -(af[0] * pt[0] + af[1] * pt[1] + af[2] * pt[2]) + setback;
      adapter.setClipPlane(af, constant, preview);
    } else {
      adapter.setClipPlane(null, 0, preview);
    }

    adapter.setRenderedTextureUpdate(preview, "ALWAYS");
    adapter.setVisible(aperture, true);
    appliedFrames += 1;
    lastGate = { portal_key: key, live: true, reason: "canonical_destination_visible", viewer_side: viewerSide };
    return true;
  }

  function dispose() {
    if (disposed) return;
    disposed = true;
    const failures = [];
    for (const release of [
      () => adapter.setVisible(aperture, false),
      () => adapter.remove(adapter.sceneRoot, aperture),
      () => adapter.disposeRenderedTexture(preview),
      () => adapter.disposeNode(aperture),
      () => adapter.disposeNode(previewCamera),
    ]) {
      try { release(); } catch (error) { failures.push(error); }
    }
    if (failures.length) throw new AggregateError(failures, "Neutral document portal disposal failed");
  }

  const round = (values) => values.map((v) => Number(v.toFixed(6)));
  const previewStates = () => ({
    [key]: destinationContent
      ? {
          kind: destinationContent.preview_kind,
          reason: destinationContent.reason ?? null,
          destination: destinationContent.destination ?? null,
          node_ids: composition?.presentation?.node_ids ?? [],
          closed_portals: composition?.presentation?.closed_portals ?? [],
          radius_m: destinationContent.radius_m ?? null,
          status: contentStatus,
          prefetch_fed: false,
        }
      : { kind: null, status: contentStatus, reason: contentError },
  });

  const surfaceDebug = () => ({
    renderer_bound: !disposed,
    mode: "neutral_render_target",
    last_surface_attempt: lastGate,
    gates: lastGate ? { [key]: lastGate } : {},
    records: {
      [key]: {
        portal_key: key,
        content_status: contentStatus,
        source: composition?.source ?? null,
        frames_rendered: appliedFrames,
        render_target: { width: preview.width, height: preview.height },
      },
    },
  });

  const portal = Object.freeze({
    key,
    entry,
    apply() {},
    update,
    whenDestinationReady: () => ensureDestination(),
    surfaceDebug,
    previewStates,
    debug() {
      return {
        key,
        reason: null,
        entry: {
          frame: {
            position: entry.frame.position.slice(),
            forward: entry.frame.forward.slice(),
            right: entry.frame.right.slice(),
            up: entry.frame.up.slice(),
            width_m: entry.frame.width_m,
            height_m: entry.frame.height_m,
            pose_source: entry.frame.pose_source,
          },
          destination: entry.destination,
          target_location_id: entry.target_location_id,
          target_world_id: entry.target_world_id,
          traversal: { mode: entry.traversal.mode, allowed_entry_side: entry.traversal.allowed_entry_side },
          wow_resource: { ...entry.wow_resource },
          x3d_document_portal: { ...entry.x3d_document_portal },
        },
        disc: {
          center: round(disc.center),
          forward: round(disc.forward),
          radius_m: disc.radius_m,
          height_m: disc.height_m,
          semantic_matrix_residual: disc.semantic_residual,
          viewpoint_signed_distance_m: disc.viewpoint_signed_distance_m,
          metadata_radius_m: disc.metadata_radius_m,
          world_key: disc.world_key,
        },
        overlay: {
          name: aperture.name,
          visible: Boolean(aperture.visible),
          attached: Boolean(aperture.parent),
          window_material: contentStatus === "ready",
          applied_frames: appliedFrames,
        },
        window_target_frame: windowTarget
          ? {
              position: windowTarget.position.slice(),
              forward: windowTarget.forward.slice(),
              right: windowTarget.right.slice(),
              up: windowTarget.up.slice(),
              pose_source: windowTarget.pose_source ?? null,
            }
          : null,
      };
    },
  });

  return Object.freeze({ portal, dispose });
}
