// pack-clips.mjs: make a clip of the shared clip pack ready for one body: it plays in place, and at the body's own hips height.
//
// Public API
//   CLIP_SET                         slot name -> clip name
//   makeInPlace(clip)                copy of the clip without the root's forward track and the scale tracks
//   pelvisScaleOf(data)              hips height of the avatar over the clip pack's reference hips height (1 without a pack)
//   prepareClip(src, name, { hips, pelvisScale })  in place, hips position track scaled
//   packClipPreparer({ map, hips, pelvisScale })   (src, name) -> the clip for one body, mapped when its rig differs
//   rigMapFor(body, sourceBody)      the pack's rig mapped to the body's, or null when either is missing
//
// It loads nothing: the caller has the clips and the body details.

import * as THREE from 'three';
import { buildRigMap, mapClip } from './map-clips.mjs';
import { rigFromBody } from '../rig/rig.mjs';

export const CLIP_SET = {
  idle: 'idle_loop',
  walk: 'walk_loop',
  jog: 'jog_fwd_loop',
  sprint: 'sprint_loop',
  jumpStart: 'jump_start',
  jumpLoop: 'jump_loop',
  jumpLand: 'jump_land',
};

// The clips move the "root" bone straight forward; the movement code moves the avatar instead, so that track goes.
// Scale tracks hold 1 everywhere. The pelvis tracks (the clip's own hip motion, including vertical) stay.
export function makeInPlace(clip, name = clip.name) {
  const tracks = clip.tracks
    .filter((t) => t.name !== 'root.position' && !t.name.endsWith('.scale'))
    .map((t) => t.clone());
  return new THREE.AnimationClip(name, clip.duration, tracks);
}

// The pack's pelvis.position keys are the mannequin's, heights above the floor (its rest pelvis 0.9167 m above the floor).
// A character on the same skeleton with other proportions gets them scaled by its own rest pelvis height above the floor
// over that (the build tool's hipsHeight, both sides measured the same way); the mannequin's factor is 1.
export function pelvisScaleOf(data) {
  const p = data?.clip_pack;
  if (!p) return 1;
  if (!(p.avatar_hips_height_m > 0) || !(p.reference_hips_height_m > 0)) throw new Error(`avatar ${data.id}: clip_pack has no hips heights`);
  return p.avatar_hips_height_m / p.reference_hips_height_m;
}

export function prepareClip(src, name, { hips = 'pelvis', pelvisScale = 1 } = {}) {
  const out = makeInPlace(src, name);
  if (pelvisScale !== 1) {
    for (const t of out.tracks) if (t.name === `${hips}.position`) for (let i = 0; i < t.values.length; i++) t.values[i] *= pelvisScale;
  }
  return out;
}

// One pack clip for a body: mapped through roles on a rig of another structure, as it is otherwise.
export function packClipPreparer({ map, hips, pelvisScale }) {
  const mapped = map && !map.identity;
  return (src, name) => (mapped ? mapClip(makeInPlace(src), map, name) : prepareClip(src, name, { hips, pelvisScale }));
}

export function rigMapFor(body, sourceBody) {
  return body && sourceBody ? buildRigMap(rigFromBody(sourceBody), rigFromBody(body)) : null;
}
