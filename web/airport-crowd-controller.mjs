// airport-crowd-controller.mjs: the airport's standing travellers and staff, drawn from the Scene and idling. Application
// code (docs/engine/MOVER-CONTRACTS-V0.md, section 2, "the airport crowd"): each character is a mover whose controller is
// the trivial brain, `decide` always returns [] (keep doing what you do), and whose body comes from an avatar record.
//
// The crowd owns one layer of the Scene, `crowd`, as the application owns `visitors` (Scene contract sections 12 and 13).
// A character's model is not also drawn as a still mesh: the viewer claims those includes (scene/includes.mjs), their
// entities stay in the world layer, empty, and the crowd puts one skinned entity per character into its own layer, placed
// by its pose's rootMatrix, which is the claimed entity's world matrix (scene.worldMatrix).
//
// The records are the world's own files, one per character model, in web/assets/avatar-records/ (airport-crowd-*.json).
// The world file does not name them: the crowd finds a character's record by its model address. Each model is assembled
// once (one body in the layer's assets per model) and every file is fetched once, however many characters use it.
//
// This file builds no Three.js object and imports nothing. The engine's assembly function, the application's model reader
// and motion driver binding (the Animator's humanoid driver) and the fetch are handed in.
//
// Public API
//   CROWD_LAYER, CROWD_RECORDS, REDUCED_MOTION_RATE (0.42), MAX_FRAME_S (0.05)
//   createFetchOnce(fetch)            -> fetch(url, init): each address is fetched once; later calls answer from the bytes
//   loadCrowdRecords({ fetch, admit, base, addresses })
//                                     -> Promise<Map<model address, { address, record }>>; a record not fetched or not
//                                        JSON is left out (its characters are then not claimed)
//   crowdCharacters(scene, layerName, records, base)
//                                     -> [{ ref, name, address, record, phaseOffset }]: the layer's entities whose
//                                        include names a crowd model, in the layer's order
//   createIdleController()            the trivial brain: attach, observe, decide (-> []), onReply, detach
//   startAirportCrowd({ scene, characters, assembly, animator, admit, base, fetch, reducedMotion, layerName, onPlaced })
//                                     -> Promise<crowd>
//       assembly      { assembleAvatar, placeAvatar, removeAvatar } (the engine's assembly/avatar-record.mjs)
//       animator      { loadBody(files) -> { description, model, library }, bind(library, { catalogKey }) -> mover body }
//                     loadBody is the assembly's model reader; bind gives one character its own instance of the body and
//                     binds the humanoid motion driver to it: { idleDuration, step(dt) -> completed pose, capabilities(),
//                     dispose() }. step runs the driver with no movement (a mover that stands still).
//       reducedMotion () -> boolean; when true each frame advances by delta x 0.42
//       onPlaced      (character, entityId) called once a character is in the layer
//   crowd.poses(seconds)              one frame: each controller observes and decides ([]), each driver steps by the
//                                     frame's time, and each pose is placed at its claimed entity. -> [{ id, pose }],
//                                     for the application's one mover pose writer (web/scene-runtime-controller.mjs)
//   crowd.layer, crowd.movers(), crowd.report, crowd.dispose()

export const CROWD_LAYER = "crowd";
export const CROWD_RECORDS = Object.freeze(["airport-crowd-adam.json", "airport-crowd-sophie.json", "airport-crowd-elizabeth.json", "airport-crowd-megan.json"]
  .map((name) => `./assets/avatar-records/${name}`));
export const REDUCED_MOTION_RATE = 0.42;
export const MAX_FRAME_S = 0.05;
const ROLES = Object.freeze(["npc-traveler", "store-staff"]);
const IDENTITY = Object.freeze({ translation: Object.freeze([0, 0, 0]), rotation: Object.freeze([0, 0, 0, 1]), scale: Object.freeze([1, 1, 1]) });

const hrefOf = (uri, base) => { try { return new URL(uri, base).href; } catch { return null; } };

/** A fetch that asks the network once per address; every later call gets a new answer made from the same bytes. */
export function createFetchOnce(fetchFile) {
  const answers = new Map();
  const fetchOnce = async (url, init) => {
    const href = String(url);
    if (!answers.has(href)) {
      const pending = (async () => {
        const response = await fetchFile(href, init);
        return { status: response.status, type: response.headers.get("content-type"), bytes: new Uint8Array(await response.arrayBuffer()) };
      })();
      pending.catch(() => answers.delete(href));
      answers.set(href, pending);
    }
    const { status, type, bytes } = await answers.get(href);
    return new Response(bytes.slice(0), { status, headers: type ? { "content-type": type } : {} });
  };
  fetchOnce.addresses = () => [...answers.keys()];
  return fetchOnce;
}

/** The crowd's records, by the address of the model each names. */
export async function loadCrowdRecords({ fetch: fetchFile, admit, base = import.meta.url, addresses = CROWD_RECORDS }) {
  const byModel = new Map();
  await Promise.all(addresses.map(async (relative) => {
    const address = hrefOf(relative, new URL(".", import.meta.url).href) ?? relative;
    if (admit(address) !== true) return;
    try {
      const response = await fetchFile(address, { headers: { Accept: "application/json" } });
      if (!response.ok) return;
      const record = await response.json();
      const model = record?.model?.files?.find?.((file) => file?.use === "model");
      const at = model ? hrefOf(model.uri, base) : null;
      if (at) byModel.set(at, { address, record });
    } catch { /* a record that cannot be read: its characters stay unclaimed */ }
  }));
  return byModel;
}

/** The characters of a world layer the crowd fills: entities whose include names a crowd model. */
export function crowdCharacters(scene, layerName, records, base) {
  return scene.find({ layer: layerName }).map((ref) => ({ ref, entity: scene.get(ref) })).flatMap(({ ref, entity }) => {
    const include = entity.components?.include;
    const address = include ? hrefOf(include.uri, base) : null;
    const found = address ? records.get(address) : null;
    const ext = entity.extras?.wow?.webofworlds_extension ?? null;
    if (!found || (ext?.role && !ROLES.includes(ext.role))) return [];
    const offset = Number(ext?.idle_animation?.phase_offset);
    return [{ ref, name: entity.name ?? ref.id, address, record: found.record, phaseOffset: Number.isFinite(offset) ? offset : 0 }];
  });
}

/** The trivial brain (mover contracts, section 2): it never asks for anything. */
export function createIdleController() {
  let mover = null;
  return {
    attach(moverRef, capabilities) { mover = { ref: moverRef, capabilities }; },
    observe() {},
    decide() { return []; },
    onReply() {},
    detach() { mover = null; },
    get mover() { return mover; },
  };
}

/** The crowd layer: one body per model, one entity and one controller per character. */
export async function startAirportCrowd({ scene, characters, assembly, animator, admit, base, fetch: fetchFile, reducedMotion = () => false,
  layerName = CROWD_LAYER, onPlaced = () => {} }) {
  const report = { layer: layerName, characters: characters.length, models: 0, placed: 0, refused: [] };
  const models = new Map();
  for (const character of characters) {
    const key = character.record["@id"];
    if (!models.has(key)) models.set(key, { record: character.record, characters: [] });
    models.get(key).characters.push(character);
  }
  // Each model once: the assembly checks the record and its files and reads the body; the model reader keeps the library.
  const assembled = await Promise.all([...models.values()].map(async (model) => {
    let library = null;
    const loadBody = async (files) => { const made = await animator.loadBody(files); library = made.library; return made; };
    try {
      const made = await assembly.assembleAvatar({ record: model.record, admit, base, fetch: fetchFile, loadBody });
      if (!made.entity) report.refused.push({ record: model.record["@id"], reason: made.report.refused });
      return { ...model, made, library };
    } catch (error) {
      report.refused.push({ record: model.record["@id"], reason: String(error?.message ?? error) });
      return { ...model, made: null, library: null };
    }
  }));
  const ready = assembled.filter((model) => model.made?.entity && model.library);
  report.models = ready.length;
  scene.addLayer({ kind: "content", source: { uri: null, format: "application" }, info: { title: "Crowd", notes: [] }, navigation: null, environment: null,
    entities: [], assets: { geometries: {}, materials: {}, textures: {}, images: {}, bodies: Object.fromEntries(ready.map(({ made }) => [made.entity.components.skin.body, made.body])) } },
  { name: layerName, placement: IDENTITY });

  const movers = [];
  const placeAt = (pose, ref) => ({ ...pose, rootMatrix: [...scene.worldMatrix(ref)], rootFrame: "world" });
  for (const model of ready) for (const character of model.characters) {
    const id = `crowd-${character.ref.id}`;
    const body = animator.bind(model.library, { catalogKey: model.record.avatarId });
    const controller = createIdleController();
    controller.attach({ layer: layerName, id }, body.capabilities());
    // Setup, not an intent: the character starts part-way through its idle, by the world's phase offset.
    const first = body.step(body.idleDuration * character.phaseOffset);
    assembly.placeAvatar(scene, layerName, model.made, { id, pose: placeAt(first, character.ref) });
    movers.push({ id, character, body, controller, start: body.idleDuration * character.phaseOffset });
    report.placed += 1;
    onPlaced(character, id);
  }

  let disposed = false;
  return {
    layer: layerName,
    report,
    movers: () => movers.map(({ id, character, start }) => ({ id, claimed: character.ref, name: character.name, phaseOffset: character.phaseOffset, start_s: start })),
    poses(seconds) {
      if (disposed) return [];
      const step = Math.max(0, Math.min(MAX_FRAME_S, Number(seconds) || 0));
      const delta = reducedMotion() ? step * REDUCED_MOTION_RATE : step;
      return movers.map(({ id, character, body, controller }) => {
        controller.observe({});
        controller.decide(delta); // always []: nothing to hand to Navigation
        return { id, pose: placeAt(body.step(delta), character.ref) };
      });
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      for (const mover of movers) {
        mover.controller.detach();
        try { mover.body.dispose(); } catch {}
        try { assembly.removeAvatar(scene, { layer: layerName, id: mover.id }); } catch {}
      }
      movers.length = 0;
      try { if (scene.layers().includes(layerName)) scene.removeLayer(layerName); } catch {}
    },
  };
}
