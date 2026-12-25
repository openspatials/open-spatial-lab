// seat-item.mjs: seats a worn head item, a three.js object still off the avatar, on a measured skull top. The rule is
// head-seat.mjs; this file measures the item.

import * as THREE from 'three';
import { headSeat } from './head-seat.mjs';

/**
 * seat a worn head item ON THIS RIG'S ACTUAL HEAD.
 *
 *     y = headTop - itemUnderside - sink x itemHeight
 *
 * so the item's underside lands on the measured crown of the head and then settles into it
 * by a fraction of its OWN size. Every term is measured, so this is correct at any avatar
 * height and any item scale, and the authored x/z nudge is preserved.
 *
 * extracted from AvatarEquipmentLayer#_seatOnHeadTop, byte-for-byte, so the
 * proof can drive THE REAL SEATING MATH headlessly instead of re-implementing it (a
 * re-implementation would be free to be right while the shipped code is wrong). The class
 * method is now a one-line call to this. `headTop` is the rig's MEASURED SKULL top — see
 * measureSkullTopY; feeding it the silhouette instead is what floated the hat, and that is
 * exactly the substitution the proof's --negative mode makes.
 *
 * @returns {object|null} seating evidence, or null when the rig could not be measured
 */
export function seatHeadItem(object, item, headTop) {
  if (!Number.isFinite(headTop) || headTop <= 0.001) return null;
  // Bounds while still DETACHED, so they come out in the bone's local frame with the
  // item's own scale already folded in.
  const savedY = object.position.y;
  object.position.y = 0;
  object.updateMatrixWorld(true);
  // Seat against the ITEM'S OWN GEOMETRY, not the whole visualRoot. The visualRoot also
  // carries the equipment system's debug marker stud (makeVisualMarker), a small sphere at
  // the item's origin. Including it drags the measured underside below the real crown and
  // inflates the item's height, which shifts the seat — a hat placed relative to a debug
  // prop instead of relative to the hat.
  const asset = object.children.find((c) => c.name && c.name.startsWith("asset-"));
  const box = new THREE.Box3().setFromObject(asset || object);
  if (box.isEmpty()) {
    object.position.y = savedY;
    return null;
  }
  const itemHeight = box.max.y - box.min.y;
  const { sink, y } = headSeat({ itemId: item.itemId, headTop, underside: box.min.y, height: itemHeight });
  object.position.y = y;
  return {
    head_top_offset_m: Number(headTop.toFixed(4)),
    item_height_m: Number(itemHeight.toFixed(4)),
    item_underside_m: Number(box.min.y.toFixed(4)),
    sink_fraction: sink,
    authored_y_m: savedY,
    seated_y_m: Number(object.position.y.toFixed(4)),
  };
}
