import { userLabel } from "./wow-handshake.mjs";
import { createLayerWriter } from "#scene-manager";

const MATH_MODULE = "../core/math.mjs";
const WIRE_MODULE = "../process/body/visitor-wire.mjs";
const { composeTRS, decomposeTRS } = await import(new URL(MATH_MODULE, import.meta.resolve("#scene-manager")).href);

const PEER_AVATAR_MIN_PLAYER_VIEW_SEPARATION_M = 0.72;
const PEER_AVATAR_OVERLAP_DISTANCE_M = 0.48;
/** This client's target height for a User that carries a body and no drawn height (RB.5), in meters. */
const RECEIVER_TARGET_HEIGHT_M = 1.7;

export function playerViewSeparatedPeerAvatar(
  peerAvatar,
  peerIndex,
  isPlayer,
  local
) {
  if (!isPlayer || !local) return peerAvatar;
  if (!Array.isArray(peerAvatar.position)) return peerAvatar;
  if (!Array.isArray(local.position)) return peerAvatar;

  const localX = Number(local.position[0]) || 0;
  const localZ = Number(local.position[2]) || 0;
  const peerX = Number(peerAvatar.position[0]) || 0;
  const peerZ = Number(peerAvatar.position[2]) || 0;
  const dx = peerX - localX;
  const dz = peerZ - localZ;
  const distance = Math.hypot(dx, dz);
  if (distance >= PEER_AVATAR_OVERLAP_DISTANCE_M) return peerAvatar;

  let ux = 0;
  let uz = 0;
  if (distance > 0.001) {
    ux = dx / distance;
    uz = dz / distance;
  } else {
    const side = peerIndex % 2 === 0 ? 1 : -1;
    const yaw = Number(local.rotation_y) || 0;
    ux = Math.cos(yaw) * side;
    uz = -Math.sin(yaw) * side;
  }

  const position = peerAvatar.position.slice(0, 3);
  position[0] = localX + ux * PEER_AVATAR_MIN_PLAYER_VIEW_SEPARATION_M;
  position[2] = localZ + uz * PEER_AVATAR_MIN_PLAYER_VIEW_SEPARATION_M;
  return {
    ...peerAvatar,
    position,
    visual_separation: {
      applied: true,
      reason: "same_spawn_player_view_overlap",
      original_position: peerAvatar.position.slice(0, 3),
      rendered_position: position.slice(0, 3),
      distance_before_m: Number(distance.toFixed(4)),
      min_separation_m: PEER_AVATAR_MIN_PLAYER_VIEW_SEPARATION_M,
    },
  };
}

function peerPose(peer) {
  return {
    avatar_id: peer.avatar_id,
    continuity_id: peer.continuity_id,
    display_name: peer.display_name,
    position: peer.position,
    rotation_y: peer.rotation_y,
    avatar_variant: peer.avatar_variant,
    equippedItems: peer.equippedItems,
    locomotion: peer.locomotion,
    transition_visual: peer.transition_visual,
  };
}

/**
 * The fit a User carries (contract RB.4, RB.5, RB.11): when the world copied the visitor's `body` and `items` onto its
 * User, this client draws the visitor from them, not from its own copy. The receiver (the engine's process/body/visitor-wire.mjs)
 * checks the body against the avatar file it fetches (RB.4), sizes it to the height the world set (RB.5) and checks
 * each item against its file. The visitor is drawn as the avatar variant whose file is the User's AvatarURI, at that
 * height, with the accepted items; a body that does not match its file is drawn with no fitting and no items. Returns
 * null for a User with no body (no module is loaded then).
 */
async function fitFromUser(user, variants) {
  if (!user || !user.body) return null;
  const [wire, avatar] = await Promise.all([import(new URL(WIRE_MODULE, import.meta.resolve("#scene-manager")).href), import("./avatar/actionforge-avatar.mjs")]);
  const labIdOf = Object.fromEntries(Object.entries(avatar.RUNTIME_ITEMS).map(([lab, runtime]) => [runtime, lab]));
  const readBytes = async (url) => {
    const response = await fetch(url);
    if (!response.ok) throw new Error(`${url} answered ${response.status}`);
    return response.arrayBuffer();
  };
  const fit = await wire.receiveVisitor(user, { readBytes, targetHeight: RECEIVER_TARGET_HEIGHT_M, knownItem: (id) => !!labIdOf[id] });
  const pathOf = (url) => {
    try { return new URL(url, globalThis.location ? globalThis.location.href : undefined).pathname; } catch { return null; }
  };
  const variant = fit.model && fit.model.ok
    ? Object.values(variants || {}).find((v) => v && v.url && pathOf(v.url) === pathOf(user.AvatarURI))
    : null;
  return {
    wire,
    fit,
    variant: variant ? variant.key : null,
    records: fit.items.map((item) => ({ itemId: labIdOf[item.id], mode: item.mode })),
  };
}

/** The pose a fitted peer is drawn with: the User's avatar and items in place of what its live pose names. */
function withFit(layer, pose) {
  const fitted = layer.__peerFit;
  if (!fitted || !pose) return pose;
  // The live pose carries no height: the drawn height of an accepted body rides with it, or each pose would put the
  // peer back at its variant's own height (setAvatar reads preferred_height_m from the avatar state).
  const height = fitted.fit && fitted.fit.body ? fitted.fit.drawn_height_m : undefined;
  return {
    ...pose,
    avatar_variant: fitted.variant || pose.avatar_variant,
    equippedItems: fitted.records,
    ...(Number.isFinite(height) ? { preferred_height_m: height } : {}),
  };
}

/**
 * Render lifetime only. The existing peer reducer owns membership and self-identity filtering.
 * Each peer is a present user of the world: its avatar carries the shared user label (web/wow-handshake.mjs,
 * userLabel), with the name and pilot the world reads for that user (`readUser(playerId)`, GET /wow/user/{id}).
 * A present user who made no handshake reads pilot "unstated", so its label says "pilot not stated".
 * A visitor for whom the world has no User (one met on the live line only) has no pilot to show: the label is the name.
 * `makeLabel(text)` draws the label (a three.js object placed above the avatar), or returns null.
 */
export function createPeerAvatarPresentation({
  createLayer,
  getLocalAvatar,
  isPlayer,
  variants,
  logLine,
  readUser,
  makeLabel,
  livePlace = () => null,
}) {
  const layers = new Map();
  let disposed = false;
  function remove(clientId, layer) {
    try {
      layer.dispose();
    } catch {}
    layers.delete(clientId);
  }
  async function prime(clientId, layer, pose) {
    try {
      await layer.ready;
      await layer.__fitting;
      if (disposed || layers.get(clientId) !== layer) return;
      while (true) {
        const wanted = withFit(layer, layer.__latestPeerAvatar || pose)?.avatar_variant;
        if (wanted && !variants[wanted])
          throw new Error(`unknown peer avatar variant '${wanted}'`);
        if (wanted && wanted !== layer.status.avatar_variant) {
          const result = await layer.switchAvatarVariant(wanted);
          if (disposed || layers.get(clientId) !== layer) return;
          if (result?.ok === false)
            throw new Error(result.error || `peer avatar '${wanted}' unavailable`);
          if (layer.status.avatar_variant !== wanted)
            throw new Error(`peer avatar '${wanted}' is not active`);
        }
        if (withFit(layer, layer.__latestPeerAvatar || pose)?.avatar_variant !== wanted) continue;
        break;
      }
      layer.__variantPrimed = true;
      layer.setAvatar(withFit(layer, layer.__latestPeerAvatar || pose));
      await applyFit(clientId, layer);
    } catch (error) {
      if (!disposed && layers.get(clientId) === layer)
        logLine(
          `co-presence: peer avatar unavailable: ${error?.message || error}`
        );
    }
  }
  /** Draw the peer at the height its User's fit sets, and state the fit on its rig (userData.peerFit, peerState). */
  async function applyFit(clientId, layer) {
    const fitted = layer.__peerFit;
    if (!fitted) return;
    if (!fitted.fit.body) {
      // RB.4: details that do not belong to the file are not used; the visitor is drawn plain, and the page says why.
      if (layer.avatarRig) layer.avatarRig.userData.peerFit = { model: fitted.fit.model, drawn_height_m: fitted.fit.drawn_height_m, variant: null, items: [], refused: fitted.fit.refused, user_measures: null, drawn_measures: null };
      logLine(`co-presence: peer ${clientId.slice(0, 18)}… not fitted from its User: ${(fitted.fit.model && fitted.fit.model.reason) || "no details"}`);
      return;
    }
    if (typeof layer.applyPreferredHeightM === "function") await layer.applyPreferredHeightM(fitted.fit.drawn_height_m);
    if (disposed || layers.get(clientId) !== layer || !layer.avatarRig) return;
    // The measures of the body this client draws with, at the same height, beside those of the User's details.
    const drawnBody = layer._actionForge && layer._actionForge.library ? layer._actionForge.library.body : null;
    let drawnMeasures = null;
    if (drawnBody) {
      const k = fitted.fit.drawn_height_m / drawnBody.measures.height_m;
      drawnMeasures = Object.fromEntries(Object.entries(fitted.wire.measuresOf(drawnBody)).map(([name, value]) => [name, value * k]));
    }
    const { fit } = fitted;
    layer.avatarRig.userData.peerFit = {
      model: fit.model,
      drawn_height_m: fit.drawn_height_m,
      height_from: fit.height_from,
      variant: fitted.variant,
      items: fit.items.map((item) => item.id),
      refused: fit.refused,
      user_measures: fit.measures,
      drawn_measures: drawnMeasures,
    };
    layer.avatarRig.userData.peerState = () => ({
      variant: layer.status ? layer.status.avatar_variant : null,
      model_height_m: layer.status ? layer.status.avatar_model_height_m : null,
      height_applied: layer.status ? layer.status.avatar_height_applied === true : false,
      attached: ((layer.status && layer.status.attachedItems) || []).map((a) => ({ itemId: a.itemId, runtime_item: a.runtime_item || null })),
    });
    logLine(`co-presence: peer ${clientId.slice(0, 18)}… drawn from its User: ${fitted.variant || "its own avatar"} at ${fit.drawn_height_m} m, items ${fit.items.map((item) => item.id).join(", ") || "none"}${fit.refused.length ? `, refused ${fit.refused.map((r) => `${r.itemId} (${r.reason})`).join(", ")}` : ""}`);
  }
  async function label(clientId, layer, peer) {
    if (typeof readUser !== "function") return;
    let user = null;
    try {
      user = await (layer.__user || readUser(peer.player_id || clientId));
    } catch {
      user = null;
    }
    if (disposed || layers.get(clientId) !== layer) return;
    const text = user ? userLabel({ ...user, name: user.name || peer.display_name }) : peer.display_name || "Visitor";
    layer.__peerLabel = text;
    const sprite = typeof makeLabel === "function" ? makeLabel(text) : null;
    if (sprite && layer.avatarRig) {
      sprite.name = "peer-label";
      layer.avatarRig.add(sprite);
    }
  }
  function update(peer, index) {
    const pose = playerViewSeparatedPeerAvatar(
      peerPose(peer),
      index,
      isPlayer,
      getLocalAvatar()
    );
    let layer = layers.get(peer.client_id);
    if (!layer) {
      layer = createLayer();
      layer.__isPeer = true;
      layer.__latestPeerAvatar = pose;
      // Keep the rig hidden until its own variant is active, including delayed first loads.
      layer.__variantPrimed = false;
      layers.set(peer.client_id, layer);
      // The peer's User, read once: its label, and the fit it carries (body and items through a join).
      layer.__user = typeof readUser === "function"
        ? Promise.resolve().then(() => readUser(peer.player_id || peer.client_id)).catch(() => null)
        : Promise.resolve(null);
      layer.__fitting = layer.__user
        .then((user) => fitFromUser(user, variants))
        .then((fitted) => { layer.__peerFit = fitted; return fitted; })
        .catch((error) => {
          layer.__peerFit = null;
          logLine(`co-presence: peer fit unavailable: ${error?.message || error}`);
          return null;
        });
      void prime(peer.client_id, layer, pose);
      void label(peer.client_id, layer, peer);
      logLine(
        `co-presence: peer ${peer.client_id.slice(0, 18)}… co-present in ${
          peer.location_id
        } — rendering peer avatar`
      );
    }
    layer.__latestPeerAvatar = pose;
    layer.__peerPlayerId = peer.player_id || peer.client_id;
    layer.__peerVisualSeparation = pose.visual_separation || null;
    if (layer.__variantPrimed && layer.isSettled && layer.isSettled())
      layer.setAvatar(withFit(layer, pose));
  }
  function sync(debug) {
    if (disposed) return;
    const peers = (
      Array.isArray(debug.peer_players) ? debug.peer_players : []
    ).filter((peer) => peer && peer.co_present && peer.client_id);
    const liveIds = new Set(peers.map((peer) => peer.client_id));
    for (const [clientId, layer] of layers)
      if (!liveIds.has(clientId)) {
        remove(clientId, layer);
        logLine(
          `co-presence: peer ${clientId.slice(
            0,
            18
          )}… left this world — peer avatar removed`
        );
      }
    peers.forEach(update);
  }
  /** Before each frame: every visitor whose place between updates is known is put there. */
  function place() {
    if (disposed) return;
    let index = 0;
    for (const [clientId, layer] of layers) {
      const live = layer.__variantPrimed && layer.placeAvatar ? livePlace(clientId) : null;
      if (live) layer.placeAvatar({ ...playerViewSeparatedPeerAvatar({ position: live.position, rotation_y: live.rotation_y }, index, isPlayer, getLocalAvatar()), locomotion: live.locomotion });
      index += 1;
    }
  }
  function dispose() {
    if (disposed) return;
    disposed = true;
    for (const [id, layer] of layers) remove(id, layer);
  }
  return Object.freeze({ sync, place, layers, dispose });
}

const VISITORS_LAYER_NAME = "visitors";
const VISITORS_OWNER = Object.freeze({ writerKind: "application", writerId: "app:visitors" });
const IDENTITY_PLACEMENT = Object.freeze({ translation: [0, 0, 0], rotation: [0, 0, 0, 1], scale: [1, 1, 1] });
const REWRITE_TEXTURE_SLOTS = [
  "baseColorTexture",
  "normalTexture",
  "metallicRoughnessTexture",
  "occlusionTexture",
  "emissiveTexture",
];

function yawQuaternion(yawRad) {
  const half = (Number(yawRad) || 0) * 0.5;
  return [0, Math.sin(half), 0, Math.cos(half)];
}

function ensureVisitorsLayer(scene) {
  if (!scene.layers().includes(VISITORS_LAYER_NAME)) {
    scene.addLayer({
      kind: "content",
      role: "application",
      visible: true,
      placement: IDENTITY_PLACEMENT,
      owner: VISITORS_OWNER,
      source: { uri: null, format: "application" },
      info: { title: "Visitors", notes: [] },
      navigation: null,
      environment: null,
      entities: [],
      assets: { geometries: {}, materials: {}, textures: {}, images: {}, bodies: {}, skeletons: {}, splats: {} },
    }, { name: VISITORS_LAYER_NAME, role: "application", owner: VISITORS_OWNER });
  }
  return createLayerWriter(scene, VISITORS_LAYER_NAME, VISITORS_OWNER);
}

/**
 * Synchronizes remote visitors across all 3 modular body providers (`glb-body`, `procedural-body`,
 * `ragdoll-splat-body`) directly into the Scene `"visitors"` layer using `createLayerWriter`
 * with in-place entity/pose/MORPH_WEIGHTS updates and zero world rebuilds.
 */
export function createVisitorsLayerPeerSync({
  scene,
  onWrite = () => {},
} = {}) {
  if (!scene || typeof scene.addLayer !== "function") {
    throw new TypeError("createVisitorsLayerPeerSync requires a Scene instance");
  }
  const writer = ensureVisitorsLayer(scene);
  const visitors = new Map();
  let disposed = false;

  function emitWrite(op, entityId, extra = {}) {
    onWrite({
      op,
      targetLayer: VISITORS_LAYER_NAME,
      layerRole: "application",
      sourceFormat: "application",
      writerKind: VISITORS_OWNER.writerKind,
      writerId: VISITORS_OWNER.writerId,
      entityId,
      syncKind: "in-place",
      worldRebuilds: 0,
      ...extra,
    });
  }

  function entityPresent(entityId) {
    return scene.find({ layer: VISITORS_LAYER_NAME }).some((ref) => ref.id === entityId);
  }

  function mountVisitor(visitorId, { bodyKind, sceneBundle, position_m = [0, 0, 0], yaw_rad = 0, name = null } = {}) {
    if (disposed) return null;
    if (visitors.has(visitorId)) return visitors.get(visitorId);
    if (!sceneBundle || !sceneBundle.entity || !sceneBundle.assets) {
      throw new TypeError(`mountVisitor(${visitorId}): valid body sceneBundle required`);
    }

    const prefix = `v::${visitorId}::`;
    const ns = (key) => `${prefix}${key}`;
    const entityId = `visitor::${visitorId}`;
    const addedAssets = [];
    const morphGeometries = [];

    const addTrackedAsset = (kind, key, asset) => {
      writer.addAsset(kind, key, asset);
      addedAssets.push({ kind, key });
      emitWrite("addAsset", key);
    };

    const srcAssets = sceneBundle.assets;
    for (const [k, img] of Object.entries(srcAssets.images || {})) {
      addTrackedAsset("images", ns(k), structuredClone(img));
    }
    for (const [k, tex] of Object.entries(srcAssets.textures || {})) {
      const cloned = structuredClone(tex);
      if (cloned.image != null) cloned.image = ns(cloned.image);
      addTrackedAsset("textures", ns(k), cloned);
    }
    for (const [k, mat] of Object.entries(srcAssets.materials || {})) {
      const cloned = structuredClone(mat);
      for (const slot of REWRITE_TEXTURE_SLOTS) {
        if (cloned[slot]?.texture != null) cloned[slot].texture = ns(cloned[slot].texture);
      }
      addTrackedAsset("materials", ns(k), cloned);
    }
    for (const [k, geom] of Object.entries(srcAssets.geometries || {})) {
      const cloned = structuredClone(geom);
      const nsKey = ns(k);
      addTrackedAsset("geometries", nsKey, cloned);
      if (cloned.dynamic === true && Array.isArray(cloned.morphTargets) && cloned.morphTargets.length > 0) {
        morphGeometries.push({
          key: nsKey,
          length: cloned.morphTargets.length,
          names: cloned.morphTargets.map((mt, idx) => mt?.name || mt?.targetName || `target_${idx}`),
        });
      }
    }
    for (const [k, skel] of Object.entries(srcAssets.skeletons || {})) {
      addTrackedAsset("skeletons", ns(k), structuredClone(skel));
    }
    for (const [k, splat] of Object.entries(srcAssets.splats || {})) {
      const cloned = structuredClone(splat);
      if (cloned.skeletonOrProxy?.skeleton) cloned.skeletonOrProxy.skeleton = ns(cloned.skeletonOrProxy.skeleton);
      if (cloned.skeletonOrProxy?.cageGeometry) cloned.skeletonOrProxy.cageGeometry = ns(cloned.skeletonOrProxy.cageGeometry);
      addTrackedAsset("splats", ns(k), cloned);
    }

    const baseEntity = structuredClone(sceneBundle.entity);
    baseEntity.id = entityId;
    baseEntity.name = name || baseEntity.name || visitorId;
    baseEntity.parent = null;
    if (baseEntity.components?.skin) {
      const skin = baseEntity.components.skin;
      skin.skeleton = ns(skin.skeleton);
      skin.meshes = (skin.meshes || []).map((meshEntry) => ({
        ...meshEntry,
        primitives: (meshEntry.primitives || []).map((prim) => ({
          ...prim,
          geometry: ns(prim.geometry),
          material: ns(prim.material),
        })),
      }));
      skin.pose.rootMatrix = composeTRS(position_m, yawQuaternion(yaw_rad), [1, 1, 1]);
    }
    if (baseEntity.components?.splat) {
      const splat = baseEntity.components.splat;
      splat.asset = ns(splat.asset);
      if (splat.skeletonOrProxy?.skeleton) splat.skeletonOrProxy.skeleton = ns(splat.skeletonOrProxy.skeleton);
      if (splat.skeletonOrProxy?.cageGeometry) splat.skeletonOrProxy.cageGeometry = ns(splat.skeletonOrProxy.cageGeometry);
      splat.pose.rootMatrix = composeTRS(position_m, yawQuaternion(yaw_rad), [1, 1, 1]);
    }

    writer.addEntity(baseEntity);
    emitWrite("addEntity", entityId);

    const skelAsset = Object.values(srcAssets.skeletons || {})[0] || null;
    const jointIds = skelAsset?.jointIds || sceneBundle.initialPose?.jointIds || [];
    const jointIndexToRole = {};
    if (skelAsset?.roleMap) {
      for (const [role, jointName] of Object.entries(skelAsset.roleMap)) {
        const idx = jointIds.indexOf(jointName);
        if (idx >= 0) jointIndexToRole[idx] = role;
      }
    }
    for (let idx = 0; idx < jointIds.length; idx += 1) {
      if (!jointIndexToRole[idx]) jointIndexToRole[idx] = jointIds[idx];
    }

    const record = {
      visitorId,
      entityId,
      bodyKind: bodyKind || sceneBundle.bodyKind,
      representation: sceneBundle.representation,
      entityTemplate: baseEntity,
      addedAssets,
      morphGeometries,
      baseJointIds: jointIds.slice(),
      baseJointLocalMatrices: structuredClone(sceneBundle.initialPose?.jointLocalMatrices || []),
      baseProxyTransforms: structuredClone(sceneBundle.initialPose?.proxyTransforms || null),
      jointIndexToRole,
      culled: false,
    };
    visitors.set(visitorId, record);
    return record;
  }

  function setVisitorCulled(visitorId, culled) {
    const rec = visitors.get(visitorId);
    if (!rec) return false;
    if (Boolean(culled) === rec.culled) return false;
    rec.culled = Boolean(culled);
    if (rec.culled) {
      if (entityPresent(rec.entityId)) {
        writer.removeEntity(rec.entityId);
        emitWrite("removeEntity", rec.entityId);
      }
    } else if (!entityPresent(rec.entityId)) {
      writer.addEntity(rec.entityTemplate);
      emitWrite("addEntity", rec.entityId);
    }
    return true;
  }

  function syncVisitorState(sampled) {
    if (disposed || !sampled) return false;
    const rec = visitors.get(sampled.visitorId);
    if (!rec) return false;
    if (sampled.assignedLodTier === "culled") {
      setVisitorCulled(sampled.visitorId, true);
      return true;
    }
    if (rec.culled) setVisitorCulled(sampled.visitorId, false);
    if (!entityPresent(rec.entityId)) return false;

    const jointLocalMatrices = rec.baseJointLocalMatrices.map((baseMat, idx) => {
      const role = rec.jointIndexToRole[idx];
      const rot = role && sampled.jointLocalRotations?.[role];
      if (!rot) return baseMat.slice();
      const baseTrs = decomposeTRS(baseMat);
      return composeTRS(baseTrs.translation, rot, baseTrs.scale);
    });

    let proxyTransforms;
    if (rec.representation === "articulated-splat" && rec.baseProxyTransforms) {
      proxyTransforms = {};
      for (const [pid, baseEntry] of Object.entries(rec.baseProxyTransforms)) {
        const nextProxy = sampled.proxyTransforms?.[pid];
        if (nextProxy) {
          proxyTransforms[pid] = {
            role: nextProxy.role || baseEntry.role,
            position_m: [...nextProxy.position_m],
            rotation: [...nextProxy.rotation],
            scale: [...(nextProxy.scale || baseEntry.scale)],
            localOrHolderMatrix: composeTRS(
              nextProxy.position_m,
              nextProxy.rotation,
              nextProxy.scale || baseEntry.scale || [1, 1, 1],
            ),
          };
        } else {
          proxyTransforms[pid] = structuredClone(baseEntry);
        }
      }
    }

    writer.writePose(rec.entityId, {
      rootMatrix: composeTRS(sampled.position_m, yawQuaternion(sampled.yaw_rad), [1, 1, 1]),
      jointIds: rec.baseJointIds,
      jointLocalMatrices,
      attachments: [],
      ...(proxyTransforms ? { proxyTransforms } : {}),
    });
    emitWrite("writePose", rec.entityId);

    const expr = sampled.expressionState;
    if (expr && rec.morphGeometries.length > 0) {
      const combined = { ...(expr.presetWeights || {}), ...(expr.visemeWeights || {}) };
      if (Object.keys(combined).length > 0) {
        for (const mg of rec.morphGeometries) {
          const prevWeights = scene.asset(VISITORS_LAYER_NAME, "geometries", mg.key)?.morphWeights;
          const weights = new Float32Array(mg.length);
          let matched = false;
          for (let i = 0; i < mg.length; i += 1) {
            const name = mg.names[i];
            if (name && combined[name] !== undefined) {
              weights[i] = combined[name];
              matched = true;
            } else if (prevWeights && prevWeights[i] !== undefined) {
              weights[i] = prevWeights[i];
            }
          }
          if (matched) {
            writer.writeGeometry(mg.key, "MORPH_WEIGHTS", weights);
            emitWrite("writeGeometry", rec.entityId, { attribute: "MORPH_WEIGHTS", geometryKey: mg.key });
          }
        }
      }
    }
    return true;
  }

  function removeVisitor(visitorId) {
    const rec = visitors.get(visitorId);
    if (!rec) return false;
    visitors.delete(visitorId);
    if (entityPresent(rec.entityId)) {
      writer.removeEntity(rec.entityId);
      emitWrite("removeEntity", rec.entityId);
    }
    for (let i = rec.addedAssets.length - 1; i >= 0; i -= 1) {
      const { kind, key } = rec.addedAssets[i];
      try {
        writer.removeAsset(kind, key);
        emitWrite("removeAsset", key);
      } catch {
        /* ignore if shared */
      }
    }
    return true;
  }

  function dispose() {
    if (disposed) return;
    disposed = true;
    for (const id of Array.from(visitors.keys())) removeVisitor(id);
  }

  return Object.freeze({
    writer,
    mountVisitor,
    syncVisitorState,
    setVisitorCulled,
    removeVisitor,
    entityIds: () => scene.find({ layer: VISITORS_LAYER_NAME }).map((ref) => ref.id),
    hasVisitor: (id) => visitors.has(id),
    dispose,
  });
}
