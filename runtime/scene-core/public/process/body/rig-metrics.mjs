// rig-metrics.mjs: the measures of a loaded rig that the avatar layer seats items and sets heights with, taken from the model
// itself: its standing height, its soles, its head bone and the top of its skull. Body measuring for a prepared avatar file is
// body-details.mjs; this one measures any rig that is already loaded.
//
// Public API
//   avatarBodyBounds(model, detail)    the box of the avatar's body, without what is equipped to it
//   measureRigMetrics(model, vrm)      the metrics; a measure that cannot be taken is null
//
// It loads nothing and changes nothing.

import * as THREE from 'three';

/**
 * bounds of the avatar's BODY, excluding anything equipped to it.
 *
 * `Box3.setFromObject(model)` cannot be used for this: equipment is parented to bones
 * INSIDE the model, so a crown sitting on the head silently inflates the model's bounding
 * box. That is not a cosmetic detail — it made a requested 1.75 m body render at 1.845 m,
 * because the height fit was dividing by a natural height that had no hat in it and then
 * measuring a rendered height that did. How tall a person is does not depend on their hat.
 *
 * Skinned bounds are taken from the BIND-POSE geometry box transformed by the mesh's world
 * matrix — the same thing setFromObject did — so the measurement is stable across animation
 * frames rather than flickering with the walk cycle.
 */
export function avatarBodyBounds(model, detail = null) {
  const box = new THREE.Box3().makeEmpty();
  const isEquipment = (node) => {
    for (let p = node; p && p !== model; p = p.parent) {
      if (p.name && p.name.startsWith("attached-equipment-")) return true;
    }
    return false;
  };
  model.updateWorldMatrix(true, true);
  let topMesh = null;
  let topY = -Infinity;
  model.traverse((node) => {
    if (!node.isMesh && !node.isSkinnedMesh) return;
    if (!node.geometry || isEquipment(node)) return;
    // An INVISIBLE mesh must not define how tall someone is. VRM avatars ship first-person
    // / LOD variants that are hidden in the third-person view; letting one of those set the
    // top of the head would seat every hat against a body nobody can see.
    if (node.visible === false) return;
    if (!node.geometry.boundingBox) node.geometry.computeBoundingBox();
    if (!node.geometry.boundingBox) return;
    const b = node.geometry.boundingBox.clone().applyMatrix4(node.matrixWorld);
    if (b.max.y > topY) {
      topY = b.max.y;
      topMesh = node.name || "(unnamed)";
    }
    box.union(b);
  });
  if (detail) {
    detail.top_mesh = topMesh;
    detail.top_y = Number.isFinite(topY) ? Number(topY.toFixed(4)) : null;
  }
  return box.isEmpty() ? null : box;
}

/**
 * a hat has to sit on the SKULL, not on the hair.
 *
 * seated every worn head item on `bounds.max.y` — the top of the avatar's whole
 * SILHOUETTE. On both shipped rigs that is hair, and the screenshot is the
 * result: the hat hovering in mid-air above a mohawk.
 *
 *   Ready Player Me: head bone -> silhouette top = 0.264 m. The top 8 cm of it is a
 *                    MOHAWK FIN — measured 0.013-0.036 m wide in x while 0.067-0.155 m
 *                    long in z. A silhouette max cannot tell a fin from a head.
 *   avatar-upgraded: head bone -> silhouette top = 0.262 m, but the head bone's OWN
 *                    vertices stop at 0.204 m — the rest is hair hung off spring bones.
 *                    So the crown was seated ~6 cm high on the reference VRM too. This
 *                    was never a Ready-Player-Me-only bug; called it "resting in
 *                    the hair" and moved on.
 *
 * A hat rests on a SUPPORT, and a support has to be wide in BOTH horizontal directions.
 * A mohawk, a topknot, a spike, an antenna or a hair strand is not. So: take the vertices
 * the head bone actually owns, slice them into horizontal slabs, and walk down from the
 * top until the slab is still at least half as wide as the widest slice of the head — in
 * its NARROWER horizontal dimension. That is the crown of the skull.
 *
 * Everything is measured off the rig in front of it. No mesh names (naming the RPM hair
 * mesh would be a per-asset hack that dies on the next avatar), no magic metres. The one
 * shape parameter says what "wide enough to hold a hat" means, and it means the same
 * thing on every body.
 *
 * Both rigs independently land on ~0.19 m of head-bone-to-skull-top — from a 0.264 m
 * silhouette on one and a 0.204 m one on the other. That convergence is the evidence
 * that this is measuring a skull rather than a coincidence.
 */
const HEAD_SUPPORT_WIDTH_FRACTION = 0.5;
const SKULL_SLAB_M = 0.01;

function measureSkullTopY(model, headBone) {
  if (!headBone) return null;
  const headY = headBone.getWorldPosition(new THREE.Vector3()).y;
  const boneIndexBySkeleton = new Map();
  const slabs = new Map();
  const v = new THREE.Vector3();
  let found = 0;

  model.traverse((mesh) => {
    if (!mesh.isSkinnedMesh || mesh.visible === false || !mesh.geometry || !mesh.skeleton) return;
    let boneIndex = boneIndexBySkeleton.get(mesh.skeleton);
    if (boneIndex === undefined) {
      boneIndex = mesh.skeleton.bones.indexOf(headBone);
      boneIndexBySkeleton.set(mesh.skeleton, boneIndex);
    }
    if (boneIndex < 0) return;
    const position = mesh.geometry.attributes.position;
    const skinIndex = mesh.geometry.attributes.skinIndex;
    const skinWeight = mesh.geometry.attributes.skinWeight;
    if (!position || !skinIndex || !skinWeight) return;

    for (let i = 0; i < position.count; i += 1) {
      let weight = 0;
      for (let k = 0; k < 4; k += 1) {
        if (skinIndex.getComponent(i, k) === boneIndex) weight += skinWeight.getComponent(i, k);
      }
      if (weight < 0.5) continue; // the head bone must be the DOMINANT influence
      v.fromBufferAttribute(position, i).applyMatrix4(mesh.matrixWorld);
      found += 1;
      const key = Math.floor((v.y - headY) / SKULL_SLAB_M);
      let slab = slabs.get(key);
      if (!slab) slabs.set(key, (slab = { minX: Infinity, maxX: -Infinity, minZ: Infinity, maxZ: -Infinity }));
      if (v.x < slab.minX) slab.minX = v.x;
      if (v.x > slab.maxX) slab.maxX = v.x;
      if (v.z < slab.minZ) slab.minZ = v.z;
      if (v.z > slab.maxZ) slab.maxZ = v.z;
    }
  });
  if (!found || !slabs.size) return null;

  // A slab's support = its NARROWER horizontal dimension. A fin is long in one axis and
  // paper-thin in the other; taking the min is what refuses to stand a hat on it.
  let widest = 0;
  const support = new Map();
  for (const [key, s] of slabs) {
    const width = Math.min(s.maxX - s.minX, s.maxZ - s.minZ);
    support.set(key, width);
    if (width > widest) widest = width;
  }
  if (!(widest > 0)) return null;

  const minSupport = widest * HEAD_SUPPORT_WIDTH_FRACTION;
  let topKey = null;
  for (const [key, width] of support) {
    if (width >= minSupport && (topKey === null || key > topKey)) topKey = key;
  }
  if (topKey === null) return null;

  return {
    skull_top_y: headY + (topKey + 1) * SKULL_SLAB_M, // the slab's upper edge
    head_widest_support_m: Number(widest.toFixed(4)),
    head_vertices: found,
  };
}

/**
 * measure a freshly-loaded rig, in MODEL-LOCAL units, before any variant scale
 * or preferred height is applied. Everything downstream that has to adapt to "whatever
 * body this person is wearing" resolves against these numbers instead of assuming a
 * physique.
 *
 *   natural_height_m   the rig's own standing height at scale 1 — the denominator that
 *                      turns a REQUESTED height into a scale factor for THIS body.
 *   head_bone_y_m      head bone height above the model root (the feet).
 *   head_top_offset_m  head bone -> crown of the skull. This is the number that differs
 *                      most between rigs (a Ready Player Me head bone sits at a different
 *                      depth than a VRoid one) and it is why worn items need re-seating.
 *   sole_y_m           lowest rendered point. ~0 means the model's origin is at its feet,
 *                      so uniform scaling keeps the soles on the ground for free.
 */
export function measureRigMetrics(model, vrm) {
  const metrics = {
    natural_height_m: null,
    head_bone_y_m: null,
    head_top_offset_m: null,
    head_silhouette_offset_m: null,
    head_top_source: null,
    sole_y_m: null,
  };
  try {
    model.updateWorldMatrix(true, true);
    const bounds = avatarBodyBounds(model);
    if (!bounds) return metrics;
    const rootY = new THREE.Vector3();
    model.getWorldPosition(rootY);
    metrics.natural_height_m = Number((bounds.max.y - bounds.min.y).toFixed(4));
    metrics.sole_y_m = Number((bounds.min.y - rootY.y).toFixed(4));

    const head =
      vrm && vrm.humanoid && typeof vrm.humanoid.getRawBoneNode === "function"
        ? vrm.humanoid.getRawBoneNode("head")
        : null;
    if (head) {
      const headWorld = new THREE.Vector3();
      head.getWorldPosition(headWorld);
      metrics.head_bone_y_m = Number((headWorld.y - rootY.y).toFixed(4));
      // number, KEPT and published — it is what a hat used to be seated on, and
      // the proof asserts the new seat is strictly below it.
      metrics.head_silhouette_offset_m = Number((bounds.max.y - headWorld.y).toFixed(4));

      // seat worn items on the measured SKULL. Falls back to the silhouette — and
      // SAYS so, in `head_top_source` — for a rig with no head-weighted vertices to measure.
      // (All four shipped rigs, the parametric one included, do have them: the bald
      // parametric head measures a skull that IS its silhouette, to within 1.1 cm.)
      const skull = measureSkullTopY(model, head);
      if (skull) {
        metrics.head_top_offset_m = Number((skull.skull_top_y - headWorld.y).toFixed(4));
        metrics.head_top_source = "measured-skull";
        metrics.head_widest_support_m = skull.head_widest_support_m;
        metrics.head_vertices_measured = skull.head_vertices;
      } else {
        metrics.head_top_offset_m = metrics.head_silhouette_offset_m;
        metrics.head_top_source = "silhouette-fallback (no head-weighted vertices to measure)";
      }
    }
  } catch (err) {
    /* leave nulls — the caller reports them honestly rather than inventing a body */
  }
  return metrics;
}
