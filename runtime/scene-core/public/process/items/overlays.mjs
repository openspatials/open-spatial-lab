// overlays.mjs: the clips a held item lays over the avatar's motion: its stance on the upper body and the grip of the holding
// hand. Made once per avatar library and item.
//
// Public API
//   overlaysFor(library, item)       [{ key, kind: 'stance' | 'grip', clip, covers }], empty for an item that is not held
//       library: { body, packClip(name) }.

import * as THREE from 'three';
import { heldPlacement, subClip } from './placement.mjs';

const overlayCache = new WeakMap();
export function overlaysFor(library, item) {
  if (item.mode !== 'held') return [];
  if (!overlayCache.has(library)) overlayCache.set(library, new Map());
  const cache = overlayCache.get(library);
  if (cache.has(item.id)) return cache.get(item.id);
  const free = item.hand === 'r' ? 'l' : 'r';
  const out = [];
  if (item.stance) {
    const clip = library.packClip(item.stance);
    if (!clip) throw new Error(`stance clip ${item.stance} not in the clip pack`);
    out.push({ key: `stance:${item.id}`, kind: 'stance', clip: subClip(clip, ['upper', `fingers_${free}`], `stance:${item.id}`, library.body.roles), covers: ['upper', `fingers_${free}`] });
  }
  const pose = heldPlacement(library, item).pose;
  const tracks = Object.entries(pose).map(([bone, q]) => new THREE.QuaternionKeyframeTrack(`${bone}.quaternion`, [0, 1], [...q.toArray(), ...q.toArray()]));
  out.push({ key: `grip:${item.id}`, kind: 'grip', clip: new THREE.AnimationClip(`grip:${item.id}`, 1, tracks), covers: [`fingers_${item.hand}`] });
  cache.set(item.id, out);
  return out;
}
