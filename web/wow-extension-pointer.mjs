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

export default { attachExtensionPointer, attachExtensionSelect, rayThrough };
