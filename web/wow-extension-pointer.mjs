// web/wow-extension-pointer.mjs
//
// Pointer input for the extensions of one mount pass: on the page's existing pointer events on the canvas, a ray is
// cast from the camera through the pointer, and the nearest hit on (or under) a `ue-node:` object goes to
// mounted.pointer({ object, type, point }). The mount pass maps the object to the attachment that made it, checks
// ue.input.pointer and throttles (web/wow-extension-mount.mjs); this file only casts the ray. THREE, the camera, the
// scene and the canvas are injected.
//
// In the world drawn from the Scene, the extensions' layer gives select events only (contract section 15.4):
// attachExtensionSelect turns the canvas's pointer down and up into rays for Interaction's select of that layer
// (createSelect, injected), and hands each select event it gives to mounted.selectEvent. Pointer movement and hover
// send nothing.
//
// The one exception is a Declare widget's card in the world: attachCardInput gives it real
// input, pressing, dragging, hovering, the wheel and keys, through the card (web/wow-extension-world-panel.mjs), which
// hands the widget points in its own pixels.
import { POINTER_MOVES_PER_SECOND } from "./wow-extension-declare.mjs";

const EVENTS = Object.freeze({ pointermove: "move", pointerdown: "down", pointerup: "up", click: "click" });

/**
 * attachExtensionPointer({ THREE, camera, scene, canvas, mounted }) -> { hit(clientX, clientY), dispose() }
 * Listens (passively) on the canvas; hit() returns { object, point } for the nearest `ue-node:` hit, or null.
 */
export function attachExtensionPointer({ THREE, camera, scene = null, canvas, mounted }) {
  const raycaster = new THREE.Raycaster();
  const ndc = new THREE.Vector2();
  const isExtensionNode = (object) => {
    for (let at = object; at; at = at.parent) if (typeof at.name === "string" && at.name.startsWith("ue-node:")) return true;
    return false;
  };
  // Only containers that are Three.js objects: with a Scene, an extension's nodes are entities, and select reaches them.
  const roots = () => (mounted && Array.isArray(mounted.records) ? mounted.records.map((record) => record.container).filter((item) => item && item.isObject3D) : []);

  function hit(clientX, clientY) {
    const rect = canvas.getBoundingClientRect();
    if (!rect.width || !rect.height) return null;
    ndc.set(((clientX - rect.left) / rect.width) * 2 - 1, -((clientY - rect.top) / rect.height) * 2 + 1);
    if (scene && typeof scene.updateMatrixWorld === "function") scene.updateMatrixWorld();
    camera.updateMatrixWorld();
    raycaster.setFromCamera(ndc, camera);
    const hits = raycaster.intersectObjects(roots(), true).filter((item) => isExtensionNode(item.object));
    if (!hits.length) return null;
    return { object: hits[0].object, point: hits[0].point.toArray() };
  }

  const listeners = Object.entries(EVENTS).map(([name, type]) => {
    const listener = (event) => {
      const found = hit(event.clientX, event.clientY);
      mounted.pointer({ object: found ? found.object : null, type, point: found ? found.point : null });
    };
    canvas.addEventListener(name, listener, { passive: true });
    return () => canvas.removeEventListener(name, listener);
  });

  return {
    hit,
    dispose() { for (const remove of listeners.splice(0)) remove(); },
  };
}

/** The ray from the camera through a point of the canvas, as Interaction takes it: { origin, direction }, or null. */
export function rayThrough({ THREE, camera, canvas }, clientX, clientY) {
  const rect = canvas.getBoundingClientRect();
  if (!rect.width || !rect.height) return null;
  const caster = new THREE.Raycaster();
  camera.updateMatrixWorld();
  caster.setFromCamera(new THREE.Vector2(((clientX - rect.left) / rect.width) * 2 - 1, -((clientY - rect.top) / rect.height) * 2 + 1), camera);
  return { origin: caster.ray.origin.toArray(), direction: caster.ray.direction.toArray() };
}

/**
 * attachExtensionSelect({ THREE, camera, canvas, select, mounted }) -> { dispose() }. `select` is Interaction's select
 * for the extensions' layer ({ press(ray), release(ray), cancel() }): the main button going down presses, coming up
 * releases, and a release on the entity that was pressed gives one select event, which goes to mounted.selectEvent.
 */
export function attachExtensionSelect({ THREE, camera, canvas, select, mounted }) {
  const rayAt = (event) => rayThrough({ THREE, camera, canvas }, event.clientX, event.clientY);
  const down = (event) => {
    if (event.button !== 0) return;
    const ray = rayAt(event);
    if (ray) select.press(ray);
  };
  const up = (event) => {
    if (event.button !== 0) return;
    const ray = rayAt(event);
    const found = ray ? select.release(ray) : (select.cancel(), null);
    if (found && typeof mounted.selectEvent === "function") mounted.selectEvent(found);
  };
  const cancel = () => select.cancel();
  canvas.addEventListener("pointerdown", down, { passive: true });
  canvas.addEventListener("pointerup", up, { passive: true });
  canvas.addEventListener("pointercancel", cancel, { passive: true });
  return {
    dispose() {
      canvas.removeEventListener("pointerdown", down);
      canvas.removeEventListener("pointerup", up);
      canvas.removeEventListener("pointercancel", cancel);
      try { select.dispose(); } catch {}
    },
  };
}

/**
 * attachCardInput({ THREE, camera, canvas, card, pick }) -> { dispose() }. Real input for a Declare widget's card in the
 * world (createWorldCard's declareShown, pointer, wheel, key, engaged, blur). `pick(ray, ids)` gives the uv where a ray
 * first meets one of the surfaces `ids` ([0, 0] top left, v down, as select gives it), or null: the card's and the
 * extension's own surfaces (DW-09), which all show the same picture, so a uv means the same point on any of them.
 *   - A press of the main button on the widget's area goes to the card and no further: the page's camera controls and
 *     select never see it (stopped in the capture phase), and the pointer is captured, so the moves and the release of
 *     that press follow it to the card even off the card (a drag).
 *   - Moves with no button down go to the card as hover. Picks for moves, pressed or not, are at most
 *     POINTER_MOVES_PER_SECOND a second, the newest kept.
 *   - While the card is engaged (after a press on it): the wheel over the widget's area goes to the widget, not the
 *     camera, and keys go to the widget, not the page's movement keys. Keys with Ctrl or Cmd stay the browser's.
 *     Escape, a press elsewhere on the canvas, or focus moving to an element of the page lets the keyboard go. Focus
 *     moving into the widget's own frame (it focused its text field) keeps the card engaged: the keys then reach the
 *     field natively, and Escape there comes back through the card.
 */
export function attachCardInput({ THREE, camera, canvas, card, pick }) {
  const doc = canvas.ownerDocument, View = doc.defaultView;
  const uvAt = (point, id) => {
    const ray = rayThrough({ THREE, camera, canvas }, point.clientX, point.clientY);
    if (!ray) return null;
    try { return pick(ray, id) || null; } catch { return null; }
  };
  const idsOf = (shown) => shown.ids || [shown.id];
  const stop = (event) => { event.preventDefault(); event.stopImmediatePropagation(); };
  const typing = (target) => !!target && (target.tagName === "INPUT" || target.tagName === "TEXTAREA" || target.tagName === "SELECT" || target.isContentEditable === true);
  let active = null, queued = null, timer = 0, lastMove = -1e9;

  function moveNow() {
    if (timer) { View.clearTimeout(timer); timer = 0; }
    const point = queued;
    queued = null;
    if (!point) return;
    lastMove = View.performance.now();
    if (active) {
      const uv = uvAt(point, active.id);
      if (uv) active.uv = uv;
      card.pointer(active.key, "move", active.uv);
      return;
    }
    const shown = card.declareShown();
    if (shown) card.pointer(shown.key, "move", uvAt(point, idsOf(shown)));
  }
  function down(event) {
    if (event.button !== 0 || active) return;
    const shown = card.declareShown();
    if (!shown) return;
    const uv = uvAt(event, idsOf(shown));
    if (!uv || !card.pointer(shown.key, "down", uv)) { card.blur(); return; }
    stop(event);
    queued = null;
    active = { pointerId: event.pointerId, key: shown.key, id: idsOf(shown), uv };
    try { canvas.setPointerCapture(event.pointerId); } catch {}
    const focused = doc.activeElement;
    if (focused && focused !== doc.body && typeof focused.blur === "function") focused.blur();
  }
  function move(event) {
    if (active ? event.pointerId !== active.pointerId : (event.buttons || !card.declareShown())) return;
    if (active) stop(event);
    queued = { clientX: event.clientX, clientY: event.clientY };
    const wait = 1000 / POINTER_MOVES_PER_SECOND - (View.performance.now() - lastMove);
    if (wait <= 0) moveNow();
    else if (!timer) timer = View.setTimeout(moveNow, wait);
  }
  function up(event) {
    if (!active || event.pointerId !== active.pointerId) return;
    stop(event);
    if (timer) { View.clearTimeout(timer); timer = 0; }
    queued = null;
    const uv = uvAt(event, active.id) || active.uv;
    card.pointer(active.key, event.type === "pointercancel" ? "cancel" : "up", uv);
    try { canvas.releasePointerCapture(event.pointerId); } catch {}
    active = null;
  }
  function leave() {
    if (active) return;
    const shown = card.declareShown();
    if (shown) card.pointer(shown.key, "leave", null);
  }
  function wheel(event) {
    if (!card.engaged()) return;
    const shown = card.declareShown();
    const uv = shown ? uvAt(event, idsOf(shown)) : null;
    const unit = event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? 200 : 1;
    if (uv && card.wheel(shown.key, uv, event.deltaX * unit, event.deltaY * unit)) stop(event);
  }
  function key(event) {
    if (!card.engaged() || event.ctrlKey || event.metaKey) return;
    if (typing(event.target)) { card.blur(); return; }
    stop(event);
    if (event.key === "Escape") { if (event.type === "keydown") card.blur(); return; }
    card.key(event.type === "keyup" ? "up" : "down", { key: event.key, code: event.code, shiftKey: event.shiftKey, altKey: event.altKey, repeat: event.repeat });
  }
  function focusIn(event) {
    if (event.target === doc.body || !card.engaged()) return;
    const shown = card.declareShown();
    if (shown && shown.frame === event.target) return;
    card.blur();
  }

  const listeners = [
    [canvas, "pointerdown", down, true], [canvas, "pointermove", move, true], [canvas, "pointerup", up, true],
    [canvas, "pointercancel", up, true], [canvas, "pointerleave", leave, false], [canvas, "wheel", wheel, { capture: true, passive: false }],
    [View, "keydown", key, true], [View, "keyup", key, true], [doc, "focusin", focusIn, true],
  ];
  for (const [target, type, listener, options] of listeners) target.addEventListener(type, listener, options);
  return {
    dispose() {
      if (timer) View.clearTimeout(timer);
      for (const [target, type, listener, options] of listeners.splice(0)) target.removeEventListener(type, listener, typeof options === "object" ? options.capture : options);
      active = queued = null;
    },
  };
}

export default { attachExtensionPointer, attachExtensionSelect, attachCardInput, rayThrough };
