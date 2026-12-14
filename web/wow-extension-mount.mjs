// web/wow-extension-mount.mjs
//
// The async mount pass for the extensions a world's nodes carry. readExtensionNodes finds and checks the declarations in
// a Scene layer's extras.wow (the Web of Worlds importer keeps each node's webofworlds_extension member and the world-level
// one there whole; buildWowScene's `extension_nodes` have the same shape); this pass settles what needs no request at
// world load, and starts an extension
// only when the visitor selects its glance (web/wow-extension-glance.mjs): then it fetches the module, loads it with
// the extension host's loadExtension (one Web Worker per extension), and draws the scene nodes it makes under the node
// that carries it, in that node's frame.
//
// Lazy start (quiet discovery): at world load nothing is fetched from a maker or an issuer, so no maker's server learns
// of a visitor before the visitor engages. Each declaration that passes steps 1 and 2 waits with status "not-started"
// until select(record) is called (a click, a tap or a keyboard activation on its glance; hover, pointer movement and time
// in view call nothing). select(record) starts that one extension only.
//
// The place (web/wow-extension-place-store.mjs): a world file may name, at world level, a store of module copies and a
// withdrawn list, both on its own origin. With a store, every module comes from the store, and after world load the
// copies are fetched in advance (up to a cap; the `advanceFetch` option false turns it off), so selection asks no one.
// A store copy whose bytes do not match module.integrity is refused at `integrity`, never replaced by the maker's.
// With no copy (HTTP 404) or no store, the module comes from the maker's address at selection. Each record says where
// its code came from (codeSource "place" or "maker"). A carrier the withdrawn list names is refused at `status` at world
// load; no issuer's status address is ever fetched.
//
// The order, per declaration:
//   1. A declaration refused at discovery stays refused (stage `declaration`). At world load.
//   2. The world file must be served from this page's origin (stage `origin`); a place store or withdrawn list it names
//      must be on that origin (stage `declaration`); a carrier the withdrawn list names is refused (stage `status`).
//      Nothing is fetched otherwise. At world load.
//   3. At selection: the module's store copy (from memory after advance fetch), or, with no copy or no store,
//      module.url resolved against the world file URL (stage `fetch`).
//   4. The attachment-confined tokens the declaration requests are granted by host policy, with the prompted tokens a
//      current grant record already holds for this placement (web/wow-extension-consent.mjs). Any other requested
//      token is listed as needing consent. With a document, the pass then shows one consent dialog per extension (one
//      at a time), while the extension runs with what it has; each token the user allows joins its grant at once
//      (extension.setGrant). Without a document nothing is asked and nothing more is granted.
//   5. loadExtension checks the integrity, the imports and the memory, and starts the worker (stages `integrity`,
//      `imports`, `memory`, `worker`, `init`, `open`).
//   6. Each host node becomes a Scene entity `ue-node:<label>#<index>:<composed>` in the mount's own layer, `extensions`,
//      under a container entity attached to the carrying node (web/wow-extension-world-entities.mjs). A node with a
//      resource gets an `include`, resolved only now, after the extension started, by the application's resolver.
//      Node updates (node-set-transform and the others) are `scene.write`s of `transform`, as the extension makes them.
//
// The world (with a Scene, `opts.scene`): the mount adds the layer `extensions` (`source.format: "application"`) and is
// its only writer. Each glance also has a mark there, attached to the carrying node and turned to the viewer
// (web/wow-extension-world-panel.mjs paints it from the glance data); the selected extension's card is a surface beside
// it. The application hands the mount every select event of that layer (selectEvent): a select on a mark is select(record),
// the same act as a click on the page glance; on the card it is the page panel's action path; on a node of an extension
// that holds ue.input.pointer it is a pointer click. Any other event is ignored and sent nowhere. An extension whose
// signed carrier asks for surfaces of its own (DW-09) shows its card on them too; a surface kept in front of the viewer
// follows the pose the application hands in with placeViewer (the mount reads no viewer pose itself). Without a Scene (the
// discovery check, the mount check's Three cases) the same parts are Three.js objects under the node groups a caller
// hands in (createThreeDrawing), and there are no marks or card. This file builds no Three.js object itself.
//
// The result also carries withdraw(record), which takes a record's prompted tokens back at once (the next call returns
// -2 and its requests in flight are aborted), and pointer({ object, type, point }), which (without a Scene) hands a
// pointer event on a `ue-node:` object to the attachment that made it, only while that attachment holds
// ue.input.pointer: one enter or leave per change of the node under the pointer, and at most 30 events per second per
// attachment.
//
// Panels (ui.panel-set, ue:host@0.3.0): each started extension is an entry of the result's panel board (`panels`,
// web/wow-extension-panel.mjs), which takes its panel documents through the host's `panel` hook, filters them with the
// page's own parsers (only with a document) and routes the panel's events to its attachment. select(record) also
// makes that extension the one whose card the page shows. The board draws nothing; renderPanelHost draws it.
//
// While the document is hidden (document.visibilityState "hidden"), no timer and no pointer event reaches an extension:
// pointer() sends nothing and each extension is paused (extension.setPaused), so its host holds each timer that comes
// due and fires it once when the page is visible again. The host's time budgets (a soft and a hard limit per call, a
// budget per second) are its own; a record's extension.overruns counts its calls over the soft limit.
//
// A node may also point to signed carrier manifests (`universal_extension_manifests`). At world load each carrier on
// this page's origin is fetched (a request to the place, not to a maker; a carrier on another origin is refused at
// stage `origin` with no request), its signature verified, its dates checked and its extension facets read, with their
// glances (web/wow-extension-manifest-adapter.mjs; stages `manifest-fetch`, `signature`, `validity`, `facet`). Its
// status comes from the place's withdrawn list only (stage `status`); its signed entity.statusRef is never fetched. Its
// extensions follow the node's own declarations, with the next indices, and run by the same steps 2 to 6. Their grants and storage are keyed by the carrier subject, the key the signature verified under, module.integrity
// and attach, never by the manifest or facet @id.
//
// Every refusal or failure leaves a warn-tinted marker named `ue-refused:<stage>:<label>#<index>` or
// `ue-failed:<stage>:<label>#<index>` (an entity in the Scene; without one, an object with the stage in
// userData.ueStage). Nothing throws out of the pass.
//
// PURE of the DOM and of `three` (THREE, loadExtension, fetch, the glTF loader, the Scene and the include resolver are
// injected). Host node descriptions in, entities out.
import { carrierReferencesOf, extensionTokensNeedingConsent, resolveAssetUri, validateExtensionDeclaration, EXTENSION_CONSENT_NOTE, EXTENSION_DECLARATION_REFUSAL, EXTENSION_HOST_GRANTED_TOKENS } from "./wow-scene.mjs";
import { createSceneDrawing, createThreeDrawing, EXTENSION_LAYER } from "./wow-extension-world-entities.mjs";
import { createWorldCard, paintGlance, WORLD_GLANCE } from "./wow-extension-world-panel.mjs";
import { DECLARE_BINDING, loadDeclareExtension } from "./wow-extension-declare.mjs";
import { createConsentQueue, createGrantStore, placementKeyOf, POINTER_TOKEN, promptedTokens, purposeOf } from "./wow-extension-consent.mjs";
import { buildQdPromptCard, createSharingStore, formatWhoKnowsBadge, makeQdPlacementKey } from "./wow-extension-sharing.mjs";
import { readCarrierManifest } from "./wow-extension-manifest-adapter.mjs";
import { createPlaceStore, storeCopyName, readPlaceDeclarations, readWithdrawnList, withdrawnStatusOf, WITHDRAWN_STATUSES } from "./wow-extension-place-store.mjs";
import { verifyManifestProfileA } from "./signing/um-signature-profile-a.mjs";
import { createPanelBoard, createPanelFilter } from "./wow-extension-panel.mjs";
import { glanceOf, glanceState } from "./wow-extension-glance.mjs";

/** Stages at which the Lab refuses a declaration before it runs; the others are failures. */
const REFUSAL_STAGES = new Set(["declaration", "origin", "manifest-fetch", "signature", "validity", "status", "facet", "integrity", "compile", "imports", "memory"]);
const UE_ROOT_BASE = 2 ** 40;
/** Pointer events: at most this many per second per attachment. */
export const POINTER_EVENTS_PER_SECOND = 30;
const POINTER_TYPES = new Set(["move", "down", "up", "click"]);

// How each binding's host nodes attach. A node whose parent is another node of the same extension goes under that
// node; a root node (rp1: no parent; ue-core/0: the attachment root) goes under the extension's container.
const RP1_NODES = Object.freeze({ isRoot: (node) => node.parent === null || node.parent === undefined });
const UE_CORE_NODES = Object.freeze({ isRoot: (node, attachment) => String(node.parent) === String(UE_ROOT_BASE + attachment) });
const NODE_ADAPTERS = Object.freeze({
  "rp1-sneeze-call": RP1_NODES,
  "ue-core/0": UE_CORE_NODES,
  // A Declare widget makes no scene nodes; it draws only in its panel frame (web/wow-extension-declare.mjs).
  [DECLARE_BINDING]: Object.freeze({ isRoot: () => true }),
});

const oneLine = (error) => String((error && error.message) || error).replace(/\s+/g, " ").trim();
/** A glance mark sits this high above its node, and the marks of one node this far apart. */
const MARK_HEIGHT = 1.15, MARK_STEP = 0.16;

// Supply the store's page cache explicitly so a capped or failed read never clears a warning.
const pageCopies = new Map();
const isPlainObject = (value) => !!value && typeof value === "object" && !Array.isArray(value);

/**
 * The extension nodes of a world layer made by the Web of Worlds importer (import/wow/to-scene.mjs), in the layer's
 * order: each entity whose extras.wow.webofworlds_extension carries `universal_extensions` or
 * `universal_extension_manifests`, with its declarations checked, and the place's store and withdrawn list from the
 * layer's own extras.wow.webofworlds_extension. Discovery only: nothing is fetched and nothing is drawn. Each record
 * names its carrying entity (`carrier_ref`, { layer, id }), where the mount attaches what it adds to the Scene.
 * readExtensionNodes(layer) or, for a caller that draws without a Scene, readExtensionNodes(layer, { groupOf }) (the
 * older readExtensionNodes(layer, THREE, { groupOf }) is read the same way): `groupOf(entity)` is the object the
 * node's extensions draw in.
 * @returns {Array} records of the shape mountWowExtensions takes
 */
export function readExtensionNodes(layer, ...rest) {
  const options = rest.find((item) => isPlainObject(item) && typeof item.groupOf === "function") || {};
  const groupOf = options.groupOf || null;
  const world = layer?.extras?.wow?.webofworlds_extension;
  const worldMember = isPlainObject(world) ? structuredClone(world) : {};
  const place = Object.freeze({ extension_store: worldMember.extension_store, extension_status_list: worldMember.extension_status_list });
  const nodes = [];
  for (const entity of layer?.entities ?? []) {
    const kept = entity.extras?.wow?.webofworlds_extension;
    if (!isPlainObject(kept)) continue;
    // The Scene keeps its data frozen; the mount pass works on its own copy.
    const member = structuredClone(kept);
    const declared = member.universal_extensions, carriers = member.universal_extension_manifests;
    const isExtension = declared !== undefined && declared !== null, isCarrier = carriers !== undefined && carriers !== null;
    if (!isExtension && !isCarrier) continue;
    const label = entity.name ?? String(entity.source?.id ?? entity.id);
    const declarations = !isExtension ? [] : Array.isArray(declared) ? declared : [declared];
    const validations = declarations.map((declaration) => validateExtensionDeclaration(declaration));
    if (isExtension && !Array.isArray(declared)) {
      validations[0] = { ok: false, stage: "declaration", reason: EXTENSION_DECLARATION_REFUSAL.BAD_LIST, detail: "universal_extensions must be an array of declarations" };
    }
    const group = groupOf ? groupOf(entity) : null;
    nodes.push({ node_id: Number(entity.source?.id), label, declarations, validations, manifest_refs: isCarrier ? carrierReferencesOf(carriers) : [], place, group, placeholder: null,
      carrier_ref: Object.freeze({ layer: layer.name, id: entity.id }), is_root: entity.parent === null });
  }
  return nodes;
}

/** The discovery summary of extension nodes: counts, refusals and the tokens waiting for consent. */
export function summarizeExtensionNodes(extensionNodes) {
  const refusals = [], needsConsent = [];
  let declarations = 0, valid = 0, carrierManifests = 0;
  for (const node of extensionNodes) {
    carrierManifests += node.manifest_refs.length;
    node.validations.forEach((validation, index) => {
      declarations += 1;
      if (!validation.ok) {
        refusals.push({ node_id: node.node_id, label: node.label, index, stage: validation.stage, reason: validation.reason, detail: validation.detail });
        return;
      }
      valid += 1;
      const tokens = extensionTokensNeedingConsent(validation.effective);
      if (tokens.length) needsConsent.push({ node_id: node.node_id, label: node.label, index, tokens, note: EXTENSION_CONSENT_NOTE });
    });
  }
  return { extension_nodes: extensionNodes.length, declarations, carrier_manifests: carrierManifests, valid, refused: refusals.length, refusals, needs_consent: needsConsent,
    source: "the layer's extras.wow: each node's webofworlds_extension member, kept whole by the Web of Worlds importer" };
}

/**
 * mountWowExtensions(extensionNodes, THREE, opts) -> Promise<{ records, mounted, refused, failed, not_started,
 * needs_consent, summary, select(record), sync(), unmount() }>
 *
 * @param {Array}  extensionNodes  readExtensionNodes' records (or buildWowScene's `extension_nodes`, the same shape)
 * @param {object} THREE           injected Three.js namespace
 * @param {object} opts            { loadExtension, worldUrl, pageOrigin, loadGltf?, fetch?, document?, shouldMount?,
 *                                   syncMs?, storage?, grantStore?, verifyManifest?, now?, fetchLimitMs?, advanceFetch?,
 *                                   advanceFetchCapBytes?, placeCopies?, scene?, include?, layerName?, onHelp? }
 * `scene` (a Scene) puts everything the pass draws into the layer `layerName` (default "extensions"), with glance marks
 * and the selected card; `include(entity)` resolves an extension node's model (includeResolver). The result's
 * selectEvent(event) takes the select events of that layer; `onHelp(key)` (also settable on the result) opens the
 * Extensions panel from the card's question mark.
 * `storage` (the page's localStorage) holds the remembered grants and the extensions' storage; `grantStore` (from
 * createGrantStore) keeps session grants across mount passes of one page. `verifyManifest` (default
 * verifyManifestProfileA), `now` (default Date.now) and `fetchLimitMs` (default 10 s, the limit of each carrier fetch
 * and of the withdrawn list) go to the carrier manifest adapter and the place. `advanceFetch` (default true) fetches
 * the place store's copies after world load, up to `advanceFetchCapBytes` (default 8 MiB); `placeCopies` (a Map; default
 * one for the page session) keeps their bytes. `advanceFetchDone` resolves when the advance fetch has ended.
 * Resolves once what needs no module is settled; no extension is started. `mounted`, `refused`, `failed`,
 * `not_started` and `summary` are read live. `select(record)` -> Promise<record> starts one not-started extension and
 * resolves when it is mounted, refused or failed; it never rejects. Never rejects. `unmount()` shuts every extension
 * down and removes what the pass drew.
 */
export async function mountWowExtensions(extensionNodes, THREE, opts = {}) {
  const nodes = Array.isArray(extensionNodes) ? extensionNodes : [];
  const hostLoad = typeof opts.loadExtension === "function" ? opts.loadExtension : null;
  const loadGltf = typeof opts.loadGltf === "function" ? opts.loadGltf : null;
  const fetchModule = typeof opts.fetch === "function" ? opts.fetch : (url, init) => globalThis.fetch(url, init);
  const shouldMount = typeof opts.shouldMount === "function" ? opts.shouldMount : () => true;
  const doc = opts.document || null;
  const worldUrl = opts.worldUrl;
  const pageOrigin = opts.pageOrigin;
  const granted = new Set(EXTENSION_HOST_GRANTED_TOKENS);
  const syncMs = Number.isFinite(opts.syncMs) && opts.syncMs > 0 ? opts.syncMs : 100;
  const storage = opts.storage || null;
  const nowFn = typeof opts.now === "function" ? opts.now : () => Date.now();
  const grantStore = opts.grantStore || createGrantStore({ storage, now: nowFn });
  const sharingStore = opts.sharingStore || createSharingStore({ storage, now: nowFn });
  const consent = doc
    ? createConsentQueue(doc, { buildDialog: (d, request, onDecision) => buildQdPromptCard(d, { ...request, onDecision }) })
    : null;
  const extFetch = typeof opts.extensionFetch === "function" ? opts.extensionFetch : (url, init) => globalThis.fetch(url, init);
  const toldMakers = new Set();
  const toldPlacements = new Map();
  const view = doc && doc.defaultView ? doc.defaultView : null;
  const panels = createPanelBoard({ filter: view && typeof view.DOMParser === "function" ? createPanelFilter(view) : null });
  const keyOf = (record) => record.liveKey;
  // The drawing adapter formats label#index itself. Keep the public slot numeric.
  const drawingRecord = record => record.liveIndex === record.index ? record : { ...record, index: record.liveIndex };
  let saveError = "", legacyForgotten = false;
  function reportWrite(result) {
    if (result?.ok === false) {
      saveError = "Could not save this change. Earlier choices may still apply on reload.";
      notifyChange();
    }
    return result;
  }
  const saveChoice = choice => reportWrite(sharingStore.setDecision(choice));
  const listeners = new Set();
  const notifyChange = () => { for (const listener of [...listeners]) { try { listener(); } catch {} } };
  const originOf = (url) => { try { const parsed = new URL(url); return parsed.protocol === "http:" || parsed.protocol === "https:" ? parsed.origin : null; } catch { return null; } };
  const worldOrigin = originOf(worldUrl);
  const scene = opts.scene && typeof opts.scene.addEntity === "function" ? opts.scene : null;
  const drawing = scene
    ? createSceneDrawing({ scene, layer: opts.layerName || EXTENSION_LAYER, include: typeof opts.include === "function" ? opts.include : null, worldUrl })
    : createThreeDrawing({ THREE, document: doc, loadGltf, worldUrl });

  const records = [];
  const addRecord = (node, index, declaration, validation, carrier = null) => records.push({
    node_id: node.node_id, label: node.label, index, node, group: node.group,
    nodeKey: String(Number.isFinite(node.node_id) ? node.node_id : node.carrier_ref?.id ?? nodes.indexOf(node)),
    codeActive: false, codeUntil: null, codeActiveCaps: new Set(), codeDeadlines: new Map(), controller: null,
    declaration, validation, carrier,
    status: "pending", stage: null, error: null, selectable: false, starting: null, tellsMakerAtSelect: false,
    extension: null, ui_extension: null, attachment: null, module_url: null, ui_url: null, codeSource: null, code_url: null, uiCodeSource: null, ui_code_url: null, uiMakerCap: null, grant: [], host_grant: [], needs_consent: [], placement_key: null, qd_placement_key: null,
    deadlines: new Map(), refusedItems: new Set(),
    pointer: { times: [] }, overruns: 0, ended: false, seenRefusals: 0, askedTokens: new Set(), plannedNeedPrompt: new Set(),
    container: null, marker: null, objects: new Map(),
    ...(scene && node.carrier_ref ? { worldPosition: () => { const m = scene.worldMatrix(node.carrier_ref); return m ? [m[12], m[13], m[14]] : null; } } : {}),
  });
  for (const node of nodes) node.validations.forEach((validation, index) => addRecord(node, index, node.declarations[index], validation));
  // Carrier manifests: fetched and verified (only from a world on this page's origin) before any module is fetched.
  const carrierRefs = (node) => (Array.isArray(node.manifest_refs) ? node.manifest_refs : []);
  const readCarrier = (node, ref) => {
    if (ref.error) return { ok: false, stage: "declaration", detail: ref.error };
    if (worldOrigin !== pageOrigin) return { ok: false, stage: "origin", detail: `the world file is served from ${worldOrigin}, not from this page's origin ${pageOrigin}` };
    const manifestUrl = resolveAssetUri(ref.url, worldUrl);
    // A carrier is read at world load, so only from this page's origin: the request goes to the place, never a maker.
    if (originOf(manifestUrl) !== pageOrigin) return { ok: false, stage: "origin", detail: `the carrier manifest ${manifestUrl} is not on this page's origin ${pageOrigin}; carriers are read at world load only from it` };
    return readCarrierManifest({ manifestUrl, nodeId: node.node_id, fetch: fetchModule, now: opts.now, verify: opts.verifyManifest || verifyManifestProfileA, fetchLimitMs: opts.fetchLimitMs })
      .catch((error) => ({ ok: false, stage: "manifest-fetch", detail: oneLine(error) }));
  };
  // The place: its store and its withdrawn list, named at world level and read only from the world file's origin, which
  // must be this page's. The list is fetched once, beside the carriers.
  const place = readPlaceDeclarations(nodes.length ? nodes[0].place : null, worldUrl);
  const placeServes = place.ok && worldOrigin === pageOrigin;
  const withdrawnList = placeServes && place.listUrl
    ? readWithdrawnList({ listUrl: place.listUrl, fetch: fetchModule, limitMs: opts.fetchLimitMs }).catch((error) => ({ ok: false, detail: oneLine(error) }))
    : null;
  const [carried, withdrawn] = await Promise.all([
    Promise.all(nodes.map((node) => Promise.all(carrierRefs(node).map((ref) => readCarrier(node, ref))))),
    withdrawnList,
  ]);
  const copies = opts.placeCopies instanceof Map ? opts.placeCopies : pageCopies;
  const store = placeServes && place.storeUrl
    ? createPlaceStore({ storeUrl: place.storeUrl, fetch: fetchModule, capBytes: opts.advanceFetchCapBytes, copies })
    : null;
  const isCodeCap = (record, cap) => Boolean(cap) && (cap === record.makerCap || cap === record.uiMakerCap);
  const codeCapsOf = (record) => [...new Set([record.makerCap, record.uiMakerCap].filter(Boolean))];
  function needsMakerWarning(record) {
    const modNeeds = Boolean(record.makerCap) && (() => {
      const name = storeCopyName(record.validation.effective.module.integrity);
      return !store || !name || !copies.has(new URL(name, place.storeUrl).href);
    })();
    const uiNeeds = Boolean(record.uiMakerCap) && Boolean(record.validation.effective.ui) && (() => {
      const name = storeCopyName(record.validation.effective.ui.integrity);
      return !store || !name || !copies.has(new URL(name, place.storeUrl).href);
    })();
    return modNeeds || uiNeeds;
  }
  nodes.forEach((node, at) => {
    let index = node.validations.length;
    for (const read of carried[at]) {
      if (!read.ok) { addRecord(node, index++, null, { ok: false, stage: read.stage, detail: read.detail }); continue; }
      for (const item of read.extensions) {
        addRecord(node, index++, null, item.ok ? { ok: true, effective: item.effective } : { ok: false, stage: item.stage, detail: item.detail }, item.ok ? item.carrier : null);
      }
    }
  });
  // Preserve the existing selector for unambiguous names. Colliding label/slot pairs
  // get a node suffix that cannot be mistaken for a numeric slot.
  const byKey = new Map();
  const counts = new Map();
  const displayKey = rec => `${rec.label}#${rec.index}`;
  for (const rec of records) counts.set(displayKey(rec), (counts.get(displayKey(rec)) || 0) + 1);
  for (const rec of records) {
    rec.liveIndex = counts.get(displayKey(rec)) > 1 ? `${rec.index}@${encodeURIComponent(rec.nodeKey)}` : rec.index;
    rec.liveKey = `${rec.label}#${rec.liveIndex}`;
    byKey.set(rec.liveKey, rec);
  }
  const needsConsent = [];
  let attachments = 0;
  let unmounted = false;
  let timer = null;

  // ---- Markers and node entities (web/wow-extension-world-entities.mjs) ----

  function markStage(record, status, stage, detail) {
    const prefix = status === "refused" ? "ue-refused" : "ue-failed";
    record.marker = drawing.marker(drawingRecord(record), `${prefix}:${stage}:${keyOf(record)}`, { status, stage, detail, index: record.index });
  }
  const placeNode = (object, node) => drawing.place(object, node);
  const changed = (object, node) => drawing.changed(object, node);

  /** Applies the extension's current host nodes: adds, moves, re-parents and removes their entities. */
  function sync(record) {
    if (record.status !== "mounted" || !record.extension || !record.container) return;
    const adapter = NODE_ADAPTERS[record.validation.effective.module.binding];
    const list = record.extension.nodes;
    const seen = new Set(list.map((node) => String(node.composed)));
    const isRoot = (node) => adapter.isRoot(node, record.attachment.index);
    const parentFor = (node) => (isRoot(node) ? record.container : record.objects.get(String(node.parent)) || record.container);
    // New nodes, each parent before its children; a node whose parent is not in the list goes under the container.
    const made = new Set();
    let waiting = list.filter((node) => !record.objects.has(node.composed));
    for (let pass = 0; waiting.length; pass += 1) {
      waiting = waiting.filter((node) => {
        const blocked = !isRoot(node) && !record.objects.has(String(node.parent)) && seen.has(String(node.parent)) && pass < list.length;
        if (blocked) return true;
        const object = drawing.node(drawingRecord(record), node, parentFor(node));
        record.objects.set(node.composed, object);
        made.add(node.composed);
        void drawing.resource(record, object, node);
        return false;
      });
    }
    for (const node of list) {
      const object = record.objects.get(node.composed);
      if (made.has(node.composed)) continue;
      else if (changed(object, node)) placeNode(object, node);
      if ((node.reference || "") !== drawing.referenceOf(object)) void drawing.resource(record, object, node);
    }
    for (const node of list) {
      const object = record.objects.get(node.composed);
      const parent = parentFor(node);
      if (!drawing.isUnder(object, parent)) drawing.move(object, parent);
    }
    for (const [composed, object] of record.objects) {
      if (seen.has(String(composed))) continue;
      drawing.dropNode(object);
      record.objects.delete(composed);
    }
  }

  // ---- The pass ----

  function settle(record, status, stage, detail) {
    record.status = status;
    record.stage = stage;
    record.error = detail;
    markStage(record, status, stage, detail);
    return record;
  }
  const refuse = (record, stage, detail) => settle(record, "refused", stage, detail);
  const fail = (record, stage, detail) => settle(record, REFUSAL_STAGES.has(stage) ? "refused" : "failed", stage, detail);
  const failure = (record, extension) => fail(record, (extension && extension.stage) || "worker", (extension && extension.error) || "loadExtension gave no extension");

  // At world load: the refusals that need no request. A declaration that passes waits for selection.
  function settleAtLoad(record) {
    if (!record.validation.ok) return refuse(record, record.validation.stage || "declaration", record.validation.detail);
    const effective = record.validation.effective;
    if (!NODE_ADAPTERS[effective.module.binding]) return refuse(record, "declaration", `the mount has no node adapter for binding ${effective.module.binding}`);
    if (worldOrigin !== pageOrigin) return refuse(record, "origin", `the world file is served from ${worldOrigin}, not from this page's origin ${pageOrigin}; the Lab runs extensions only from world files served from its own origin`);
    if (!place.ok) return refuse(record, "declaration", place.detail);
    if (record.carrier) {
      // The carrier's status, from the place's withdrawn list only: no issuer is asked.
      const status = withdrawnStatusOf(withdrawn, record.carrier.manifest_id, {
        statusAuthority: record.carrier.status_authority,
        venueAuthority: opts.venueAuthority,
        policyWindow: opts.policyWindow,
      });
      if (WITHDRAWN_STATUSES.includes(status.revocationStatus)) return refuse(record, "status", `${record.carrier.facet_id || "facet"}: ${status.reason}`);
      record.carrier.revocationStatus = status.revocationStatus;
      record.carrier.revocationReason = status.reason;
    }
    const moduleUrl = resolveAssetUri(effective.module.url, record.carrier ? record.carrier.manifest_url : worldUrl);
    record.module_url = moduleUrl;
    const moduleOrigin = originOf(moduleUrl);
    if (!moduleOrigin && !/^(data|blob):/i.test(moduleUrl)) return refuse(record, "origin", "Invalid module destination");
    record.makerCap = moduleOrigin && moduleOrigin !== pageOrigin ? `ue.code.maker:${moduleOrigin}` : null;
    const uiUrl = effective.ui ? resolveAssetUri(effective.ui.url, record.carrier ? record.carrier.manifest_url : worldUrl) : null;
    record.ui_url = uiUrl;
    const uiOrigin = uiUrl ? originOf(uiUrl) : null;
    if (uiUrl && !uiOrigin && !/^(data|blob):/i.test(uiUrl)) return refuse(record, "origin", "Invalid UI destination");
    record.uiMakerCap = uiOrigin && uiOrigin !== pageOrigin ? `ue.code.maker:${uiOrigin}` : null;
    record.tellsMakerAtSelect = needsMakerWarning(record);
    record.status = "not-started";
    record.selectable = true;
    return record;
  }

  // Both code and live-data capabilities include the origin. Keep their clocks separate.
  function markMakerTold(record, { capability, origin }) {
    toldMakers.add(origin);
    const id = JSON.stringify([record.qd_placement_key, capability]);
    const previous = toldPlacements.get(id);
    if (previous && previous.endedAt == null) return;
    const key = previous?.key ?? `${keyOf(record)}:${toldPlacements.size}`;
    toldPlacements.set(id, {
      key, id: key, record, placementKey: record.qd_placement_key, label: glanceOf(record).line1,
      makerNumber: [...toldMakers].indexOf(origin) + 1,
      capabilities: [capability], since: nowFn(),
    });
    notifyChange();
  }

  function endAccess(record, capability, at = nowFn(), expired = false) {
    if (!capability) return;
    const entry = toldPlacements.get(JSON.stringify([record.qd_placement_key, capability]));
    if (entry && entry.endedAt == null) {
      entry.endedAt = at;
      entry.expired = expired;
    }
    if (isCodeCap(record, capability)) {
      record.codeActiveCaps.delete(capability);
      record.codeDeadlines.delete(capability);
      record.codeActive = record.codeActiveCaps.size > 0;
      const remaining = [...record.codeDeadlines.values()];
      record.codeUntil = remaining.length ? Math.min(...remaining) : null;
      record.controller?.abort();
    }
  }

  // At selection: the module (the place's copy, or the maker's), the host and the worker.
  async function startOne(record, signal) {
    const cancelled = () => {
      record.status = "not-started";
      return record;
    };
    const effective = record.validation.effective;
    // Panel documents the extension sends (from Open on) go to its entry of the panel board.
    const key = keyOf(record);
    const trackedFetch = async (url, init) => {
      const origin = originOf(url);
      const capability = `ue.network.fetch:${origin}`;
      expireGrants(record);
      if (signal.aborted || !origin || unmounted || !record.grant.includes(capability)) {
        if (effective.requests.includes(capability)) handleFirstUse(record, capability);
        throw new Error("Network permission required");
      }
      markMakerTold(record, { capability, origin });
      // During Open the host cannot yet receive setGrant. Keep its own aborts too.
      if (record.status === "starting") {
        const combined = init?.signal ? AbortSignal.any([signal, init.signal]) : signal;
        return extFetch(url, { ...init, signal: combined });
      }
      return extFetch(url, init);
    };
    // A Declare widget (binding declare-ui/0) runs in its own sandboxed frame, not in the WebAssembly host.
    // A paired extension (entity.module + entity.ui) runs WebAssembly logic paired with a Declare widget frame (DW-05).
    const declareUi = effective.module.binding === DECLARE_BINDING;
    const hasPairedUi = !declareUi && !!effective.ui && (!!doc || opts.loadPairedUi === true);
    const isWidget = declareUi || !!effective.ui;
    let uiBytes = null;
    const loadPairedExtension = async (args) => {
      let wasmExt = null;
      const uiDeclaration = { ...effective, module: effective.ui };
      const uiExt = await loadDeclareExtension({
        bytes: uiBytes,
        declaration: uiDeclaration,
        grant: args.grant,
        attachment: args.attachment,
        storage: args.storage,
        fetch: trackedFetch,
        placementKey: record.placement_key,
        emitPanels: false,
        panel: (event) => panels.receive(key, event),
        onRefusal: (entry) => {
          if (wasmExt && Array.isArray(wasmExt.refusals)) wasmExt.refusals.push(entry);
          checkRefusals(record);
        },
        onPost: (topic, payload) => {
          if (wasmExt && wasmExt.running && typeof wasmExt.notify === "function") {
            void wasmExt.notify(args.attachment.index, { type: "widget", attachment: args.attachment.index, topic, payload });
          }
        },
      });
      if (!uiExt || !uiExt.ok) return uiExt;
      wasmExt = await hostLoad({
        fetch: trackedFetch,
        ...args,
        panel: (event) => {
          if (event && event.kind === "widget-push") uiExt.push(event.topic, event.payload);
          else panels.receive(key, event);
        },
      });
      if (!wasmExt || !wasmExt.ok) {
        try { await uiExt.shutdown(); } catch {}
        return wasmExt;
      }
      record.ui_extension = uiExt;
      uiExt.publishPanels();
      const baseSetGrant = wasmExt.setGrant.bind(wasmExt);
      const baseSetPaused = wasmExt.setPaused.bind(wasmExt);
      const baseShutdown = wasmExt.shutdown.bind(wasmExt);
      wasmExt.setGrant = async (index, next) => {
        uiExt.setGrant(index, next);
        return baseSetGrant(index, next);
      };
      wasmExt.setPaused = (paused) => {
        uiExt.setPaused(paused);
        return baseSetPaused(paused);
      };
      wasmExt.shutdown = async () => {
        await uiExt.shutdown();
        return baseShutdown();
      };
      const runningDesc = Object.getOwnPropertyDescriptor(wasmExt, "running");
      Object.defineProperty(wasmExt, "running", {
        configurable: true,
        enumerable: true,
        get() {
          const wasmRunning = runningDesc && runningDesc.get ? runningDesc.get.call(wasmExt) : wasmExt.running !== false;
          return wasmRunning && uiExt.running;
        },
      });
      return wasmExt;
    };
    const loadExtension = declareUi
      ? ((args) => loadDeclareExtension({ ...args, fetch: trackedFetch, placementKey: record.placement_key, onRefusal: () => checkRefusals(record), panel: (event) => panels.receive(key, event) }))
      : hasPairedUi
        ? (hostLoad && loadPairedExtension)
        : hostLoad && ((args) => hostLoad({ fetch: trackedFetch, ...args, panel: (event) => panels.receive(key, event) }));
    if (!loadExtension) return fail(record, "worker", "no extension host injected");

    const node = record.nodeKey;
    // Version the storage partition. Old shared data cannot be attributed to one slot.
    const placement = { world: worldUrl, node: JSON.stringify([node, record.index, record.carrier?.placement ?? null]) };
    const slot = record.index ? JSON.stringify([node, record.index]) : node;
    const grantNode = record.carrier ? JSON.stringify([slot, record.carrier.placement]) : slot;
    const boundIntegrity = effective.ui ? `${effective.module.integrity}+${effective.ui.integrity}` : effective.module.integrity;
    record.placement_key = placementKeyOf({ world: worldUrl, node: grantNode, integrity: boundIntegrity, attach: effective.attach });
    record.qd_placement_key = makeQdPlacementKey({
      world: worldUrl,
      subject: record.carrier ? record.carrier.subject : record.label,
      carrierKeySpkiB64: record.carrier ? record.carrier.key : "",
      integrity: effective.module.integrity,
      ...(effective.ui ? { uiIntegrity: effective.ui.integrity } : {}),
      attach: effective.attach,
      node: slot,
    });

    // A carrier's module.url resolves against the carrier manifest's URL.
    const moduleUrl = resolveAssetUri(effective.module.url, record.carrier ? record.carrier.manifest_url : worldUrl);
    record.module_url = moduleUrl;
    const moduleOrigin = originOf(moduleUrl);
    if (!moduleOrigin && !/^(data|blob):/i.test(moduleUrl)) return refuse(record, "origin", "Invalid module destination");
    const isExternalCode = !!moduleOrigin && moduleOrigin !== pageOrigin;
    record.makerCap = isExternalCode ? `ue.code.maker:${moduleOrigin}` : null;
    let bytes;
    // The place's copy when it has one; the maker's address only when the store has no copy, or there is no store. A
    // copy that fails to load is a failure, never a reason to ask the maker.
    const code = store ? await store.codeOf(effective.module.integrity) : { source: "maker" };
    if (signal.aborted) return cancelled();
    if (code.error) return fail(record, "fetch", `${code.url}: ${code.error}`);
    record.codeSource = code.source;
    const uiNeedsAtStart = hasPairedUi && Boolean(record.uiMakerCap) && (() => {
      const name = storeCopyName(effective.ui.integrity);
      return !store || !name || !copies.has(new URL(name, place.storeUrl).href);
    })();
    record.tellsMakerAtSelect = (isExternalCode && code.source === "maker") || uiNeedsAtStart;
    let savedCode = false;
    if (code.source === "place") {
      record.code_url = code.url;
      bytes = code.bytes.slice();
    } else {
      if (isExternalCode && (!consent || record.refusedItems.has(record.makerCap))) {
        record.status = "not-started";
        return record;
      }
      if (isExternalCode && consent) {
        const label = glanceOf(record).line1;
        const makerCap = record.makerCap;
        const prior = sharingStore.getDecision({ worldUrl, placementKey: record.qd_placement_key, capability: makerCap, now: nowFn() });
        savedCode = prior.decision === "share";
        if (prior.decision === "deny") {
          record.status = "not-started";
          return record;
        }
        if (prior.decision !== "share") {
          const makerAnswer = await consent.ask({
            extension: key,
            extensionLabel: label,
            capability: makerCap,
            purpose: "Download this extension's code from its maker.",
            items: [{ capability: makerCap, purpose: "Download this extension's code from its maker." }],
            promptMode: "first-use",
            makerNotice: true,
            isWidget,
            ...(record.carrier ? { carrierSubject: record.carrier.subject, signerFingerprint: record.carrier.fingerprint } : {}),
          });
          if (signal.aborted || unmounted || !makerAnswer) {
            record.status = "not-started";
            return record;
          }
          if (makerAnswer.decision === "deny" && makerAnswer.persist) {
            saveChoice({
              worldUrl,
              placementKey: record.qd_placement_key,
              capability: makerCap,
              purpose: "Download this extension's code from its maker.",
              decision: "deny",
              extensionLabel: label,
              now: nowFn(),
            });
            record.status = "not-started";
            return record;
          }
          if (!makerAnswer.allowed) {
            record.refusedItems.add(makerCap);
            record.status = "not-started";
            return record;
          }
          if (makerAnswer.persist && makerAnswer.decision === "share") {
            savedCode = saveChoice({
              worldUrl,
              placementKey: record.qd_placement_key,
              capability: makerCap,
              purpose: "Download this extension's code from its maker.",
              decision: "share",
              preset: makerAnswer.preset || "30d",
              extensionLabel: label,
              now: nowFn(),
            }).ok;
          }
        }
      }
      if (signal.aborted || unmounted || !shouldMount()) return cancelled();
      if (typeof opts.confirmMakerFetch === "function") {
        const approvedMakerFetch = await opts.confirmMakerFetch(record, moduleUrl);
        if (!approvedMakerFetch) return fail(record, "fetch", `maker fetch cancelled before requesting ${moduleUrl}`);
      }
      // A confirmation hook may have yielded while a grant expired or was withdrawn.
      const current = isExternalCode && sharingStore.getDecision({
        worldUrl, placementKey: record.qd_placement_key, capability: record.makerCap, now: nowFn(),
      });
      if (signal.aborted || unmounted || !shouldMount() || current?.decision === "deny" || (savedCode && current.decision !== "share")) {
        record.status = "not-started";
        return record;
      }
      if (isExternalCode) {
        record.codeActiveCaps.add(record.makerCap);
        record.codeActive = true;
        if (current.record?.expiresAt != null) {
          record.codeDeadlines.set(record.makerCap, current.record.expiresAt);
          record.codeUntil = Math.min(...record.codeDeadlines.values());
          ensureTimer();
        }
        markMakerTold(record, { capability: record.makerCap, origin: moduleOrigin });
      }
      if (signal.aborted) return cancelled();
      record.code_url = moduleUrl;
      try {
        const response = await fetchModule(moduleUrl, { signal, redirect: "error", credentials: "omit", referrerPolicy: "no-referrer" });
        if (signal.aborted) return cancelled();
        if (response?.redirected || (response?.url && originOf(response.url) !== moduleOrigin)) throw new Error("Unexpected module destination");
        if (!response || !response.ok) throw new Error(`HTTP ${response && response.status}`);
        bytes = new Uint8Array(await response.arrayBuffer());
        expireGrants(record);
        if (signal.aborted || !shouldMount()) return cancelled();
      } catch (error) {
        if (signal.aborted) return cancelled();
        return fail(record, "fetch", `${moduleUrl}: ${oneLine(error)}`);
      }
    }

    // Paired Declare UI (DW-05): fetch from place store or maker after selection, respecting quiet discovery & QD-4 v2 revocation.
    if (hasPairedUi) {
      const uiUrl = resolveAssetUri(effective.ui.url, record.carrier ? record.carrier.manifest_url : worldUrl);
      record.ui_url = uiUrl;
      const uiOrigin = originOf(uiUrl);
      const isExternalUi = !!uiOrigin && uiOrigin !== pageOrigin;
      const uiMakerCap = isExternalUi ? `ue.code.maker:${uiOrigin}` : null;
      record.uiMakerCap = uiMakerCap;
      const uiCode = store ? await store.codeOf(effective.ui.integrity) : { source: "maker" };
      if (signal.aborted || unmounted || !shouldMount()) return cancelled();
      if (uiCode.error) return fail(record, "fetch", `${uiCode.url}: ${uiCode.error}`);
      record.uiCodeSource = uiCode.source;
      record.tellsMakerAtSelect = (isExternalCode && code.source === "maker") || (isExternalUi && uiCode.source === "maker");
      if (uiCode.source === "place") {
        record.ui_code_url = uiCode.url;
        uiBytes = uiCode.bytes.slice();
      } else {
        const needsSeparateUiConsent = isExternalUi && (!isExternalCode || code.source === "place" || uiOrigin !== moduleOrigin);
        if (needsSeparateUiConsent && (!consent || record.refusedItems.has(uiMakerCap))) {
          record.status = "not-started";
          return record;
        }
        let savedUiCode = needsSeparateUiConsent ? false : savedCode;
        if (needsSeparateUiConsent && consent) {
          const uiLabel = glanceOf(record).line1;
          const prior = sharingStore.getDecision({ worldUrl, placementKey: record.qd_placement_key, capability: uiMakerCap, now: nowFn() });
          savedUiCode = prior.decision === "share";
          if (prior.decision === "deny") {
            record.status = "not-started";
            return record;
          }
          if (prior.decision !== "share") {
            const makerAnswer = await consent.ask({
              extension: key,
              extensionLabel: uiLabel,
              capability: uiMakerCap,
              purpose: "Download this interactive widget's code from its maker.",
              items: [{ capability: uiMakerCap, purpose: "Download this interactive widget's code from its maker." }],
              promptMode: "first-use",
              makerNotice: true,
              isWidget: true,
              ...(record.carrier ? { carrierSubject: record.carrier.subject, signerFingerprint: record.carrier.fingerprint } : {}),
            });
            if (signal.aborted || unmounted || !makerAnswer) return cancelled();
            if (makerAnswer.decision === "deny" && makerAnswer.persist) {
              saveChoice({
                worldUrl,
                placementKey: record.qd_placement_key,
                capability: uiMakerCap,
                purpose: "Download this interactive widget's code from its maker.",
                decision: "deny",
                extensionLabel: uiLabel,
                now: nowFn(),
              });
              record.status = "not-started";
              return record;
            }
            if (!makerAnswer.allowed) {
              record.refusedItems.add(uiMakerCap);
              record.status = "not-started";
              return record;
            }
            if (makerAnswer.persist && makerAnswer.decision === "share") {
              savedUiCode = saveChoice({
                worldUrl,
                placementKey: record.qd_placement_key,
                capability: uiMakerCap,
                purpose: "Download this interactive widget's code from its maker.",
                decision: "share",
                preset: makerAnswer.preset || "30d",
                extensionLabel: uiLabel,
                now: nowFn(),
              }).ok;
            }
          }
        }
        if (signal.aborted || unmounted || !shouldMount()) return cancelled();
        if (typeof opts.confirmMakerFetch === "function") {
          const approvedUiFetch = await opts.confirmMakerFetch(record, uiUrl);
          if (!approvedUiFetch) return fail(record, "fetch", `maker fetch cancelled before requesting ${uiUrl}`);
        }
        const currentUi = isExternalUi && sharingStore.getDecision({
          worldUrl, placementKey: record.qd_placement_key, capability: uiMakerCap, now: nowFn(),
        });
        if (signal.aborted || unmounted || !shouldMount() || currentUi?.decision === "deny" || (savedUiCode && currentUi.decision !== "share")) {
          record.status = "not-started";
          return record;
        }
        if (isExternalUi) {
          record.codeActiveCaps.add(uiMakerCap);
          record.codeActive = true;
          if (currentUi.record?.expiresAt != null) {
            record.codeDeadlines.set(uiMakerCap, currentUi.record.expiresAt);
            record.codeUntil = Math.min(...record.codeDeadlines.values());
            ensureTimer();
          }
          markMakerTold(record, { capability: uiMakerCap, origin: uiOrigin });
        }
        if (signal.aborted) return cancelled();
        record.ui_code_url = uiUrl;
        try {
          const response = await fetchModule(uiUrl, { signal, redirect: "error", credentials: "omit", referrerPolicy: "no-referrer" });
          if (signal.aborted) return cancelled();
          if (response?.redirected || (response?.url && originOf(response.url) !== uiOrigin)) throw new Error("Unexpected UI destination");
          if (!response || !response.ok) throw new Error(`HTTP ${response && response.status}`);
          uiBytes = new Uint8Array(await response.arrayBuffer());
          expireGrants(record);
          if (signal.aborted || !shouldMount()) return cancelled();
        } catch (error) {
          if (signal.aborted) return cancelled();
          return fail(record, "fetch", `${uiUrl}: ${oneLine(error)}`);
        }
      }
    }

    // Migrate disk choices once. Only explicit in-memory session grants may supplement Ask.
    const requested = effective.requests;
    const grant = requested.filter((token) => granted.has(token));
    record.host_grant = [...grant];
    const label = glanceOf(record).line1;
    if (storage && !legacyForgotten) {
      sharingStore.migrateLegacyGrants({
        legacyStorage: storage,
        worldUrl,
        placementKey: record.qd_placement_key,
        legacyPlacementKey: record.placement_key,
        subject: record.carrier ? record.carrier.subject : record.label,
        extensionLabel: label,
        now: nowFn(),
      });
    }
    const promptedList = promptedTokens(effective);
    const plan = sharingStore.planEngagePrompt({
      worldUrl,
      placementKey: record.qd_placement_key,
      requestedItems: promptedList.map((token) => ({ capability: token, purpose: purposeOf(effective, token) })),
      now: nowFn(),
    });
    for (const item of plan.autoShare) {
      if (item.record.purpose !== purposeOf(effective, item.capability)) continue;
      grant.push(item.capability);
      record.deadlines.set(item.capability, item.record.expiresAt);
    }
    const session = legacyForgotten ? [] : grantStore.granted(record.placement_key, effective, { sessionOnly: true });
    for (const { capability } of plan.needPrompt) {
      if (session.includes(capability) && !sharingStore.getDecision({ worldUrl, placementKey: record.qd_placement_key, capability }).record) grant.push(capability);
    }
    record.grant = grant;
    record.needs_consent = extensionTokensNeedingConsent(effective).filter((token) => !grant.includes(token));
    record.attachment = { index: (attachments += 1), fabric: { Data: effective.data || {} }, placement };
    record.seenRefusals = 0;
    record.askedTokens = new Set();
    record.plannedNeedPrompt = new Set(plan.needPrompt.map((item) => item.capability));

    if (record.deadlines.size) ensureTimer();
    panels.add(key, { label });
    const extension = await loadExtension({ bytes, declaration: effective, grant, attachment: record.attachment, ...(storage ? { storage } : {}) });
    expireGrants(record);
    if (signal.aborted || unmounted || !shouldMount()) {
      try { await extension?.shutdown(); } catch {}
      return cancelled();
    }
    if (!extension || !extension.ok) return failure(record, extension);
    record.extension = extension;
    panels.add(key, { label, extension, attachment: record.attachment.index });
    if (record.needs_consent.length) {
      needsConsent.push({ node_id: record.node_id, label: record.label, index: record.index, tokens: record.needs_consent, note: EXTENSION_CONSENT_NOTE });
    }
    record.status = "mounted";
    record.container = drawing.container(drawingRecord(record));
    sync(record);
    return record;
  }

  for (const node of nodes) drawing.placeholder(node);
  for (const record of records) settleAtLoad(record);
  // Advance fetch: the store copies of the extensions waiting for selection, in their order, up to the cap.
  const advanceFetchDone = store && opts.advanceFetch !== false
    ? store.prefetch(records.filter((record) => record.status === "not-started").flatMap((record) => {
        const eff = record.validation.effective;
        return eff.ui ? [eff.module.integrity, eff.ui.integrity] : [eff.module.integrity];
      })).then(result => {
      if (!unmounted) {
        for (const record of records) if (record.status === "not-started") record.tellsMakerAtSelect = needsMakerWarning(record);
        notifyChange();
      }
      return result;
    }).catch(() => null)
    : Promise.resolve(null);

  // A node's "not mounted yet" placeholder goes once none of its declarations waits for selection or is starting.
  function clearPlaceholders() {
    for (const node of nodes) {
      if (records.some((record) => record.node === node && (record.status === "not-started" || record.status === "starting"))) continue;
      drawing.dropPlaceholder(node);
    }
  }

  /** Starts one not-started extension; the same promise for one already starting; the record for any other. */
  function select(record) {
    if (!record || !records.includes(record)) return Promise.resolve(record || null);
    if (record.selectable && !unmounted) panels.select(keyOf(record));
    if (record.starting) return record.starting;
    if (unmounted || record.status !== "not-started") return Promise.resolve(record);
    record.status = "starting";
    notifyChange();
    record.controller = new AbortController();
    record.starting = startOne(record, record.controller.signal).catch((error) => fail(record, "worker", oneLine(error))).then(() => {
      record.controller = null;
      if (record.status === "starting") record.status = "cancelled";
      if (record.status === "not-started") record.starting = null;
      // An extension that did not start shows no panel.
      if (record.status !== "mounted") panels.remove(keyOf(record));
      clearPlaceholders();
      if (record.status === "mounted" && !unmounted) {
        ensureTimer();
        if (isHidden() && record.extension && typeof record.extension.setPaused === "function") record.extension.setPaused(true);
        checkRefusals(record);
      }
      notifyChange();
      return record;
    });
    return record.starting;
  }

  // ---- Consent (first-use QD-4), withdrawal and pointer input ----

  const promptedOf = (record) => record.grant.filter((token) => !record.host_grant.includes(token));
  function expireGrants(record) {
    const at = nowFn();
    let expiredCode = false;
    for (const cap of codeCapsOf(record)) {
      const until = record.codeDeadlines.get(cap);
      if (until != null && at >= until) {
        endAccess(record, cap, until, true);
        expiredCode = true;
      }
    }
    if (expiredCode) notifyChange();
    if (!record.deadlines.size) return;
    const expired = new Set();
    for (const [token, until] of record.deadlines) {
      if (at < until) continue;
      record.deadlines.delete(token);
      record.askedTokens.delete(token);
      record.plannedNeedPrompt.add(token);
      endAccess(record, token, until, true);
      expired.add(token);
    }
    if (expired.size) void applyGrant(record, record.grant.filter(token => !expired.has(token)));
  }
  async function applyGrant(record, grant) {
    // A starting worker may have copied the previous grant. Discard it on revocation.
    if (record.status === "starting" && record.grant.some(token => !grant.includes(token))) {
      record.controller?.abort();
    }
    record.grant = grant;
    record.needs_consent = extensionTokensNeedingConsent(record.validation.effective).filter((token) => !grant.includes(token));
    if (record.extension && typeof record.extension.setGrant === "function" && record.status === "mounted") {
      await record.extension.setGrant(record.attachment.index, grant);
    }
    notifyChange();
  }
  function checkRefusals(record) {
    if (!record || record.status !== "mounted" || !record.extension || !Array.isArray(record.extension.refusals)) return;
    const list = record.extension.refusals;
    const allowedPrompted = promptedTokens(record.validation.effective);
    while (record.seenRefusals < list.length) {
      const entry = list[record.seenRefusals++];
      if (!entry || typeof entry.token !== "string") continue;
      if (record.grant.includes(entry.token)) continue;
      if (!allowedPrompted.includes(entry.token)) continue;
      handleFirstUse(record, entry.token);
    }
  }
  function handleFirstUse(record, token) {
    if (unmounted || !consent || !record || record.status !== "mounted") return;
    if (!token || record.grant.includes(token)) return;
    if (record.askedTokens.has(token)) return;
    const stored = sharingStore.getDecision({ worldUrl, placementKey: record.qd_placement_key, capability: token, now: nowFn() });
    if (stored.decision === "deny") {
      record.askedTokens.add(token);
      return;
    }
    if (stored.decision === "share" && stored.record.purpose === purposeOf(record.validation.effective, token) && !record.plannedNeedPrompt.has(token)) {
      record.deadlines.set(token, stored.record.expiresAt);
      record.askedTokens.add(token);
      void applyGrant(record, [...new Set([...record.grant, token])]);
      return;
    }
    record.askedTokens.add(token);
    const pendingAsk = askFirstUse(record, token).catch(() => {});
    consentDone = consentDone.then(() => pendingAsk);
  }
  // One question at a time, at first use, once per item per visit.
  async function askFirstUse(record, token) {
    if (unmounted || record.status !== "mounted" || record.grant.includes(token)) return;
    const effective = record.validation.effective;
    const label = glanceOf(record).line1;
    const purpose = purposeOf(effective, token);
    const isWidget = Boolean(effective.module.binding === DECLARE_BINDING || effective.ui);
    const answer = await consent.ask({
      extension: keyOf(record),
      extensionLabel: label,
      capability: token,
      purpose,
      items: [{ capability: token, purpose }],
      promptMode: "first-use",
      isWidget,
      ...(record.carrier ? { carrierSubject: record.carrier.subject, signerFingerprint: record.carrier.fingerprint } : {}),
    });
    if (sharingStore.getDecision({ worldUrl, placementKey: record.qd_placement_key, capability: token }).decision === "deny") return;
    if (unmounted || record.status !== "mounted" || !answer || answer.cleared || record.refusedItems.has(token)) return;
    if (answer.decision === "deny" && answer.persist) {
      saveChoice({
        worldUrl,
        placementKey: record.qd_placement_key,
        capability: token,
        purpose,
        decision: "deny",
        extensionLabel: label,
        now: nowFn(),
      });
      notifyChange();
      return;
    }
    if (!answer.allowed) {
      record.refusedItems.add(token);
      notifyChange();
      return;
    }
    record.plannedNeedPrompt.delete(token);
    if (answer.persist && answer.decision === "share") {
      const saved = saveChoice({
        worldUrl,
        placementKey: record.qd_placement_key,
        capability: token,
        purpose,
        decision: "share",
        preset: answer.preset || "30d",
        extensionLabel: label,
        now: nowFn(),
      });
      if (saved.ok) record.deadlines.set(token, saved.record.expiresAt);
    }
    await applyGrant(record, [...new Set([...record.grant, token])]);
  }
  let consentDone = Promise.resolve();

  function withdraw(target) {
    if (typeof target === "string") target = recordOfKey(target) || [...toldPlacements.values()].find(entry => entry.key === target);
    const record = target?.record ?? target;
    if (!record || !record.placement_key) return false;
    const item = target?.capabilities?.[0];
    const withdrawnAt = nowFn();
    grantStore.withdraw(record.placement_key, item);
    reportWrite(sharingStore.withdrawPlacement(worldUrl, record.qd_placement_key, item));
    for (const cap of codeCapsOf(record)) {
      if (item && item !== cap) continue;
      if (record.codeActiveCaps.has(cap) && record.status === "starting") record.refusedItems.add(cap);
      endAccess(record, cap, withdrawnAt);
    }
    for (const token of promptedOf(record)) {
      if (item && item !== token) continue;
      endAccess(record, token, withdrawnAt);
      record.deadlines.delete(token);
      record.askedTokens.add(token);
      record.refusedItems.add(token);
    }
    if (item && promptedOf(record).some(token => token !== item)) {
      void applyGrant(record, record.grant.filter(token => token !== item));
      return withdrawnAt;
    }
    void applyGrant(record, [...record.host_grant]);
    return withdrawnAt;
  }
  async function allowForVisit(record, token) {
    if (unmounted || !consent || !records.includes(record) || !record.refusedItems.delete(token)) return false;
    if (isCodeCap(record, token) && record.status === "not-started") {
      await select(record);
      return record.status === "mounted";
    }
    if (record.status !== "mounted" || !promptedTokens(record.validation.effective).includes(token)) return false;
    record.askedTokens.delete(token);
    handleFirstUse(record, token);
    await consentDone;
    return record.grant.includes(token);
  }
  function whoKnowsEntries() {
    const at = nowFn();
    return [...toldPlacements.values()].map(({ endedAt, ...entry }) => {
      const rec = entry.record;
      const [cap] = entry.capabilities;
      const code = isCodeCap(rec, cap);
      const deadline = code ? (rec.codeDeadlines.get(cap) ?? null) : rec.deadlines.get(cap);
      const expired = entry.expired || (endedAt == null && deadline != null && at >= deadline);
      return {
        ...entry, expired, until: endedAt ?? deadline ?? null,
        label: toldMakers.size > 1 ? `${entry.label} · Maker ${entry.makerNumber}` : entry.label,
        canWithdraw: endedAt == null && !expired && (code ? rec.codeActiveCaps.has(cap) : rec.grant.includes(cap)),
      };
    });
  }
  function savedChoices() {
    return sharingStore.listWorldGrants(worldUrl, nowFn());
  }
  function setChoice({ placementKey, capability, decision = "ask", preset = "30d", purpose = "", extensionLabel = "" } = {}) {
    if (!placementKey || !capability) return { ok: false };
    const res = saveChoice({
      worldUrl,
      placementKey,
      capability,
      purpose,
      decision,
      preset,
      extensionLabel,
      now: nowFn(),
    });
    if (!res.ok && (decision === "share" || res.reasonCode !== "um:reason:consent:storage")) return res;
    for (const rec of records) {
      if (rec.qd_placement_key !== placementKey) continue;
      const isCode = isCodeCap(rec, capability);
      if (decision === "share" && !isCode && purpose !== purposeOf(rec.validation.effective, capability)) continue;
      if (decision !== "share") endAccess(rec, capability);
      else if (isCode && rec.codeActiveCaps.has(capability)) {
        rec.codeDeadlines.set(capability, res.record.expiresAt);
        rec.codeUntil = Math.min(...rec.codeDeadlines.values());
      }
      rec.refusedItems.delete(capability);
      rec.deadlines.delete(capability);
      if (decision === "ask") rec.askedTokens.delete(capability);
      if (decision === "share") {
        const prior = toldPlacements.get(JSON.stringify([placementKey, capability]));
        if (prior?.endedAt != null && !isCode) {
          prior.since = res.record.grantedAt;
          delete prior.endedAt;
          delete prior.expired;
        }
        rec.plannedNeedPrompt.delete(capability);
        if (!isCode) rec.deadlines.set(capability, res.record.expiresAt);
      }
      if (decision !== "share" && rec.grant.includes(capability)) {
        void applyGrant(rec, rec.grant.filter(t => t !== capability));
      } else if (decision === "share" && rec.status === "mounted" && !rec.grant.includes(capability) && promptedTokens(rec.validation.effective).includes(capability)) {
        void applyGrant(rec, [...new Set([...rec.grant, capability])]);
      }
    }
    notifyChange();
    return res;
  }
  function stateOf(record) {
    if (record.status === "refused" || record.status === "failed") return record.status;
    if (record.status === "mounted" && record.extension && record.extension.running !== false) return "running";
    if (record.status === "not-started") return "not started";
    if (record.status === "starting") return "starting";
    if (record.status === "pending") return "pending";
    return "ended";
  }

  // A hidden page: no pointer event is sent, and every extension is paused until the page is visible.
  const isHidden = () => !!doc && doc.visibilityState === "hidden";
  const applyVisibility = () => {
    const hidden = isHidden();
    for (const record of records) if (record.extension && typeof record.extension.setPaused === "function") record.extension.setPaused(hidden);
  };
  const watchesVisibility = !!doc && typeof doc.addEventListener === "function";
  if (watchesVisibility) doc.addEventListener("visibilitychange", applyVisibility);
  if (isHidden()) applyVisibility();

  // Pointer input. `object` is the hit object (or one under it) or null for none; `point` is the world point.
  let hovered = null;
  const recordOfObject = (object) => {
    if (typeof drawing.targetOf !== "function") return null;
    const found = drawing.targetOf(object, records.map((record) => record.container).filter(Boolean));
    const record = found ? records.find((item) => item.container === found.container) : null;
    return record ? { record, composed: found.composed } : null;
  };
  function sendPointer(target, event, point) {
    const { record } = target;
    if (record.status !== "mounted" || !record.extension || typeof record.extension.notify !== "function") return false;
    expireGrants(record);
    if (!record.grant.includes(POINTER_TOKEN)) {
      if (event === "click" && promptedTokens(record.validation.effective).includes(POINTER_TOKEN)) {
        handleFirstUse(record, POINTER_TOKEN);
      }
      return false;
    }
    const now = Date.now();
    const times = record.pointer.times.filter((at) => now - at < 1000);
    record.pointer.times = times;
    if (times.length >= POINTER_EVENTS_PER_SECOND) return false;
    times.push(now);
    const composed = Number(target.composed);
    void record.extension.notify(record.attachment.index, {
      type: "pointer", attachment: record.attachment.index, node: Number.isSafeInteger(composed) ? composed : String(target.composed),
      event, point: Array.isArray(point) && point.length === 3 ? point.map(Number) : [0, 0, 0],
    });
    return true;
  }
  function pointer({ object = null, type = "move", point = null } = {}) {
    if (unmounted || isHidden() || !POINTER_TYPES.has(type)) return false;
    const target = object ? recordOfObject(object) : null;
    if (type === "move") {
      const same = hovered && target && hovered.record === target.record && hovered.composed === target.composed;
      if (same || (!hovered && !target)) return false;
      if (hovered) sendPointer(hovered, "leave", point);
      hovered = target;
      if (target) sendPointer(target, "enter", point);
      return true;
    }
    return target ? sendPointer(target, type, point) : false;
  }

  clearPlaceholders();
  // Each sync also tells the panel when an extension's count of overruns changed, or when it stopped running (the host
  // ended it over its budget: the glance then shows "ended").
  const syncAll = () => {
    let slower = false;
    let active = false;
    for (const record of records) {
      if (record.status !== "starting" && record.status !== "mounted") continue;
      active = true;
      expireGrants(record);
      if (record.status !== "mounted") continue;
      sync(record);
      checkRefusals(record);
      const overruns = (record.extension && record.extension.overruns) || 0;
      if (overruns !== record.overruns) {
        record.overruns = overruns;
        slower = true;
      }
      const ended = !!record.extension && record.extension.running === false;
      if (ended !== record.ended) {
        record.ended = ended;
        slower = true;
      }
    }
    if (!active && timer) {
      clearInterval(timer);
      timer = null;
    }
    if (slower) notifyChange();
  };
  // Dated grants can expire before the module or its host finishes loading.
  function ensureTimer() {
    if (!timer && !unmounted) timer = setInterval(syncAll, syncMs);
  }
  const withStatus = (status) => records.filter((record) => record.status === status);
  const summaryOf = () => ({
    declarations: records.length,
    mounted: withStatus("mounted").length,
    refused: withStatus("refused").length,
    failed: withStatus("failed").length,
    not_started: withStatus("not-started").length,
    by_stage: Object.fromEntries([...new Set(records.map((record) => record.stage).filter(Boolean))].map((stage) => [stage, records.filter((record) => record.stage === stage).length])),
    needs_consent: needsConsent,
    rule: "extensions start only when the visitor selects their glance, nothing is fetched for them from a maker or an issuer before (a place's store copies and withdrawn list come from the world file's origin), and a status address is never fetched; they run only from world files served from this page's origin, only when the module's SHA-256 matches module.integrity (and, for a carrier manifest, only when its signature verifies and it is within its dates), and with the attachment-confined tokens they request plus the prompted tokens the user allowed",
  });

  // ---- The world: glance marks, the card and select events (only with a Scene and a document) ----

  const world = scene && doc && drawing.kind === "scene" ? { marks: new Map(), card: null } : null;
  const recordOfKey = key => byKey.get(key) || null;
  /** The mark's words: the glance's two lines, its icon, and the state word the page glance shows. */
  const markOf = (record) => {
    const glance = glanceOf(record);
    return { line1: glance.line1, line2: record.tellsMakerAtSelect ? "Tells maker on open" : glance.line2, icon: glance.icon, state: glanceState(glance, record, stateOf(record)) };
  };
  function addMarks() {
    const perNode = new Map();
    for (const record of records) {
      if (!record.selectable || !record.node.carrier_ref) continue;
      const step = perNode.get(record.node) || 0;
      perNode.set(record.node, step + 1);
      const key = keyOf(record), words = markOf(record);
      const picture = paintGlance(doc, words);
      const surface = drawing.addSurface(`ue-glance:${key}`, { attach: record.node.carrier_ref, translation: [0, MARK_HEIGHT + MARK_STEP * step, 0],
        widthPx: WORLD_GLANCE.width, heightPx: WORLD_GLANCE.height, billboard: { axis: null }, pixels: picture.pixels,
        ue: { role: "glance", key, lines: [words.line1, words.line2] } });
      world.marks.set(key, { surface, words: JSON.stringify(words) });
    }
  }
  /** A mark is painted again only when what it shows changed. */
  function refreshMarks() {
    if (!world || unmounted) return;
    for (const [key, mark] of world.marks) {
      const record = recordOfKey(key);
      const words = markOf(record), said = JSON.stringify(words);
      if (said === mark.words) continue;
      mark.words = said;
      mark.surface.write(paintGlance(doc, words).pixels);
    }
  }
  if (world) {
    drawing.open();
    addMarks();
    listeners.add(refreshMarks);
    world.card = createWorldCard({ document: doc, board: panels, drawing,
      carrierOf: (key) => recordOfKey(key).node.carrier_ref,
      isMounted: (key) => { const record = recordOfKey(key); return !!record && record.status === "mounted"; },
      // The surfaces the extension's signed carrier asks for beside the card (DW-09); an inline declaration has none.
      surfacesOf: (key) => { const record = recordOfKey(key); return (record && record.carrier && record.carrier.surfaces) || []; },
      onHelp: (key) => { if (typeof result.onHelp === "function") result.onHelp(key); } });
  }
  /**
   * A select event of the extensions layer, { type: "select", ref, point, uv, primitive, distance }, handed on by the
   * application: to the one extension that owns the entity. true when it did something.
   */
  function selectEvent(event) {
    if (!world || unmounted || !event || event.type !== "select" || !event.ref) return false;
    const owner = drawing.ownerOf(event.ref);
    const record = owner ? recordOfKey(owner.key) : null;
    if (!record) return false;
    if (owner.role === "glance") { void select(record); return true; }
    if (owner.role === "card") return world.card.press(owner.key, event.uv);
    if ((owner.role === "node" || owner.role === "model") && !isHidden()) return sendPointer({ record, composed: owner.composed }, "click", event.point);
    return false;
  }

  const result = {
    records,
    worldUrl,
    get mounted() { return withStatus("mounted"); },
    get refused() { return withStatus("refused"); },
    get failed() { return withStatus("failed"); },
    get not_started() { return withStatus("not-started"); },
    needs_consent: needsConsent,
    get summary() { return summaryOf(); },
    grantStore,
    sharingStore,
    whoKnowsCount() { return toldMakers.size; },
    whoKnowsBadge() { return formatWhoKnowsBadge(result.whoKnowsCount()); },
    whoKnowsEntries,
    get saveError() { return saveError; },
    savedChoices,
    setChoice,
    allowForVisit,
    forgetWorld() {
      consent?.clear();
      legacyForgotten = true;
      const legacy = grantStore.forgetWorld(worldUrl);
      const out = sharingStore.forgetWorld(worldUrl);
      for (const rec of records) {
        for (const cap of codeCapsOf(rec)) endAccess(rec, cap);
        for (const token of promptedOf(rec)) endAccess(rec, token);
        rec.deadlines.clear();
        rec.askedTokens.clear();
        rec.refusedItems.clear();
        if (promptedOf(rec).length) void applyGrant(rec, [...rec.host_grant]);
      }
      notifyChange();
      return reportWrite(legacy ? out : { ok: false, forgotten: false });
    },
    get consentDone() { return consentDone; },
    advanceFetchDone,
    panels,
    select,
    withdraw,
    stateOf,
    promptedGrant: promptedOf,
    pointer,
    selectEvent,
    /** The viewer's pose, handed in by the application each frame, for an extension's surfaces kept in front of the viewer. */
    placeViewer: (pose) => (world && !unmounted ? world.card.placeViewer(pose) : false),
    onHelp: typeof opts.onHelp === "function" ? opts.onHelp : null,
    /** The world's parts, with a Scene: { layer, marks: Map(key -> surface id), card } or null. */
    get world() {
      return world ? { layer: drawing.layer, marks: new Map([...world.marks].map(([key, mark]) => [key, mark.surface.id])), card: world.card } : null;
    },
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    sync: syncAll,
    async unmount() {
      if (unmounted) return;
      unmounted = true;
      for (const record of records) {
        record.controller?.abort();
        for (const cap of codeCapsOf(record)) endAccess(record, cap);
        for (const token of promptedOf(record)) endAccess(record, token);
      }
      if (timer) clearInterval(timer);
      if (watchesVisibility && typeof doc.removeEventListener === "function") doc.removeEventListener("visibilitychange", applyVisibility);
      if (consent) consent.clear();
      panels.clear();
      if (world) {
        world.card.dispose();
        for (const mark of world.marks.values()) mark.surface.remove();
        world.marks.clear();
      }
      for (const record of records) {
        if (record.extension && record.extension.ok) {
          try { await record.extension.shutdown(); } catch {}
        }
        for (const object of record.objects.values()) if (drawing.kind === "three") drawing.dropNode(object);
        record.objects.clear();
        if (record.container) {
          drawing.dropContainer(record.container);
          record.container = null;
        }
        if (record.marker) drawing.dropMarker(record.marker);
        if (record.status === "mounted") record.status = "unmounted";
      }
      drawing.close();
      notifyChange();
      listeners.clear();
    },
  };
  return result;
}

export default { mountWowExtensions };
