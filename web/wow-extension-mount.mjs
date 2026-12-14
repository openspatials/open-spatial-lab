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
// that holds ue.input.pointer it is a pointer click. Any other event is ignored and sent nowhere. Without a Scene (the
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
import { createConsentQueue, createGrantStore, placementKeyOf, POINTER_TOKEN, promptedTokens, purposeOf } from "./wow-extension-consent.mjs";
import { createSharingStore, formatWhoKnowsBadge, makeQdPlacementKey } from "./wow-extension-sharing.mjs";
import { readCarrierManifest } from "./wow-extension-manifest-adapter.mjs";
import { createPlaceStore, readPlaceDeclarations, readWithdrawnList, withdrawnStatusOf, WITHDRAWN_STATUSES } from "./wow-extension-place-store.mjs";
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
});

const oneLine = (error) => String((error && error.message) || error).replace(/\s+/g, " ").trim();
/** A glance mark sits this high above its node, and the marks of one node this far apart. */
const MARK_HEIGHT = 1.15, MARK_STEP = 0.16;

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
  const grantStore = opts.grantStore || createGrantStore({ storage });
  const consent = doc ? createConsentQueue(doc) : null;
  const view = doc && doc.defaultView ? doc.defaultView : null;
  const panels = createPanelBoard({ filter: view && typeof view.DOMParser === "function" ? createPanelFilter(view) : null });
  const keyOf = (record) => `${record.label}#${record.index}`;
  const listeners = new Set();
  const notifyChange = () => { for (const listener of [...listeners]) { try { listener(); } catch {} } };
  const originOf = (url) => { try { return new URL(url).origin; } catch { return null; } };
  const worldOrigin = originOf(worldUrl);
  const scene = opts.scene && typeof opts.scene.addEntity === "function" ? opts.scene : null;
  const drawing = scene
    ? createSceneDrawing({ scene, layer: opts.layerName || EXTENSION_LAYER, include: typeof opts.include === "function" ? opts.include : null, worldUrl })
    : createThreeDrawing({ THREE, document: doc, loadGltf, worldUrl });

  const records = [];
  const addRecord = (node, index, declaration, validation, carrier = null) => records.push({
    node_id: node.node_id, label: node.label, index, node, group: node.group,
    declaration, validation, carrier,
    status: "pending", stage: null, error: null, selectable: false, starting: null,
    extension: null, attachment: null, module_url: null, codeSource: null, code_url: null, grant: [], host_grant: [], needs_consent: [], placement_key: null,
    pointer: { times: [] }, overruns: 0,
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
  const store = placeServes && place.storeUrl
    ? createPlaceStore({ storeUrl: place.storeUrl, fetch: fetchModule, capBytes: opts.advanceFetchCapBytes, ...(opts.placeCopies instanceof Map ? { copies: opts.placeCopies } : {}) })
    : null;
  nodes.forEach((node, at) => {
    let index = node.validations.length;
    for (const read of carried[at]) {
      if (!read.ok) { addRecord(node, index++, null, { ok: false, stage: read.stage, detail: read.detail }); continue; }
      for (const item of read.extensions) {
        addRecord(node, index++, null, item.ok ? { ok: true, effective: item.effective } : { ok: false, stage: item.stage, detail: item.detail }, item.ok ? item.carrier : null);
      }
    }
  });
  const needsConsent = [];
  let attachments = 0;
  let unmounted = false;
  let timer = null;

  // ---- Markers and node entities (web/wow-extension-world-entities.mjs) ----

  function markStage(record, status, stage, detail) {
    const prefix = status === "refused" ? "ue-refused" : "ue-failed";
    record.marker = drawing.marker(record, `${prefix}:${stage}:${record.label}#${record.index}`, { status, stage, detail, index: record.index });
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
        const object = drawing.node(record, node, parentFor(node));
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
    record.status = "not-started";
    record.selectable = true;
    return record;
  }

  // At selection: the module (the place's copy, or the maker's), the host and the worker.
  async function startOne(record) {
    const effective = record.validation.effective;
    // Panel documents the extension sends (from Open on) go to its entry of the panel board.
    const key = keyOf(record);
    const loadExtension = hostLoad && ((args) => hostLoad({ ...args, panel: (event) => panels.receive(key, event) }));
    if (!loadExtension) return fail(record, "worker", "no extension host injected");

    // A carrier's module.url resolves against the carrier manifest's URL.
    const moduleUrl = resolveAssetUri(effective.module.url, record.carrier ? record.carrier.manifest_url : worldUrl);
    record.module_url = moduleUrl;
    let bytes;
    // The place's copy when it has one; the maker's address only when the store has no copy, or there is no store. A
    // copy that fails to load is a failure, never a reason to ask the maker.
    const code = store ? await store.codeOf(effective.module.integrity) : { source: "maker" };
    if (code.error) return fail(record, "fetch", `${code.url}: ${code.error}`);
    record.codeSource = code.source;
    if (code.source === "place") {
      record.code_url = code.url;
      bytes = code.bytes.slice();
    } else {
      if (typeof opts.confirmMakerFetch === "function") {
        const approvedMakerFetch = await opts.confirmMakerFetch(record, moduleUrl);
        if (!approvedMakerFetch) return fail(record, "fetch", `maker fetch cancelled before requesting ${moduleUrl}`);
      }
      record.code_url = moduleUrl;
      try {
        const response = await fetchModule(moduleUrl);
        if (!response || !response.ok) throw new Error(`HTTP ${response && response.status}`);
        bytes = new Uint8Array(await response.arrayBuffer());
      } catch (error) {
        return fail(record, "fetch", `${moduleUrl}: ${oneLine(error)}`);
      }
    }

    // Host policy: only the attachment-confined tokens, and only where requested; with the prompted tokens a current
    // grant record holds for this placement.
    const requested = effective.requests;
    const grant = requested.filter((token) => granted.has(token));
    record.host_grant = [...grant];
    const placement = record.carrier ? { world: "", node: record.carrier.placement } : { world: worldUrl, node: String(record.node_id) };
    record.placement_key = placementKeyOf({ ...placement, integrity: effective.module.integrity, attach: effective.attach });
    record.qd_placement_key = makeQdPlacementKey({
      world: worldUrl,
      subject: record.carrier ? record.carrier.subject : record.label,
      carrierKeySpkiB64: record.carrier ? record.carrier.key : "",
      integrity: effective.module.integrity,
      attach: effective.attach,
      node: String(record.node_id),
    });
    for (const token of grantStore.granted(record.placement_key, effective)) if (!grant.includes(token)) grant.push(token);
    record.grant = grant;
    record.needs_consent = extensionTokensNeedingConsent(effective).filter((token) => !grant.includes(token));
    record.attachment = { index: (attachments += 1), fabric: { Data: effective.data || {} }, placement };

    const label = glanceOf(record).line1;
    panels.add(key, { label });
    const extension = await loadExtension({ bytes, declaration: effective, grant, attachment: record.attachment, ...(storage ? { storage } : {}) });
    record.extension = extension || null;
    if (!extension || !extension.ok) return failure(record, extension);
    panels.add(key, { label, extension, attachment: record.attachment.index });
    if (unmounted || !shouldMount()) {
      try { await extension.shutdown(); } catch {}
      record.status = "cancelled";
      return record;
    }
    if (record.needs_consent.length) {
      needsConsent.push({ node_id: record.node_id, label: record.label, index: record.index, tokens: record.needs_consent, note: EXTENSION_CONSENT_NOTE });
    }
    record.status = "mounted";
    record.container = drawing.container(record);
    sync(record);
    return record;
  }

  for (const node of nodes) drawing.placeholder(node);
  for (const record of records) settleAtLoad(record);
  // Advance fetch: the store copies of the extensions waiting for selection, in their order, up to the cap.
  const advanceFetchDone = store && opts.advanceFetch !== false
    ? store.prefetch(records.filter((record) => record.status === "not-started").map((record) => record.validation.effective.module.integrity)).catch(() => null)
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
    record.starting = startOne(record).catch((error) => fail(record, "worker", oneLine(error))).then(() => {
      if (record.status === "starting") record.status = "cancelled";
      // An extension that did not start shows no panel.
      if (record.status !== "mounted") panels.remove(keyOf(record));
      clearPlaceholders();
      if (record.status === "mounted" && !unmounted) {
        ensureTimer();
        if (isHidden() && record.extension && typeof record.extension.setPaused === "function") record.extension.setPaused(true);
        if (consent) consentDone = consentDone.then(() => askConsent(record)).catch(() => {});
      }
      notifyChange();
      return record;
    });
    return record.starting;
  }

  // ---- Consent, withdrawal and pointer input ----

  const promptedOf = (record) => record.grant.filter((token) => !record.host_grant.includes(token));
  async function applyGrant(record, grant) {
    record.grant = grant;
    record.needs_consent = extensionTokensNeedingConsent(record.validation.effective).filter((token) => !grant.includes(token));
    if (record.extension && typeof record.extension.setGrant === "function" && record.status === "mounted") {
      await record.extension.setGrant(record.attachment.index, grant);
    }
    notifyChange();
  }
  // One dialog per extension that requests prompted tokens it does not hold yet, in the records' order.
  async function askConsent(record) {
    const effective = record.validation.effective;
    const asked = promptedTokens(effective).filter((token) => !record.grant.includes(token));
    if (!asked.length) return;
    const answer = await consent.ask({
      extension: `${record.label}#${record.index}`, label: record.label, moduleUrl: record.module_url, integrity: effective.module.integrity,
      tokens: asked, purposes: Object.fromEntries(asked.map((token) => [token, purposeOf(effective, token)])),
      ...(record.carrier ? { carrier: { subject: record.carrier.subject, fingerprint: record.carrier.fingerprint } } : {}),
    });
    if (unmounted || record.status !== "mounted" || !answer.allowed.length) return;
    const allowed = asked.filter((token) => answer.allowed.includes(token));
    grantStore.grant(record.placement_key, effective, allowed, { remember: answer.remember });
    await applyGrant(record, [...new Set([...record.grant, ...allowed])]);
  }
  // Consent comes after start, one dialog at a time, in the order the extensions were selected.
  let consentDone = Promise.resolve();

  function withdraw(record) {
    if (!record || !record.placement_key) return false;
    const withdrawnAt = grantStore.withdraw(record.placement_key);
    void applyGrant(record, [...record.host_grant]);
    return withdrawnAt;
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
    if (!record.grant.includes(POINTER_TOKEN)) return false;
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
  const live = () => records.filter((record) => record.status === "mounted");
  // Each sync also tells the panel when an extension's count of overruns changed.
  const syncAll = () => {
    let slower = false;
    for (const record of live()) {
      sync(record);
      const overruns = (record.extension && record.extension.overruns) || 0;
      if (overruns !== record.overruns) {
        record.overruns = overruns;
        slower = true;
      }
    }
    if (slower) notifyChange();
  };
  // The sync timer runs once an extension is mounted.
  function ensureTimer() {
    if (!timer && !unmounted && live().length) timer = setInterval(syncAll, syncMs);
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
  const recordOfKey = (key) => records.find((record) => keyOf(record) === key) || null;
  /** The mark's words: the glance's two lines, its icon, and the state word the page glance shows. */
  const markOf = (record) => {
    const glance = glanceOf(record);
    return { line1: glance.line1, line2: glance.line2, icon: glance.icon, state: glanceState(glance, record, stateOf(record)) };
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

  const sharingStore = opts.sharingStore || createSharingStore({ storage, now: opts.now || (() => Date.now()) });
  const result = {
    records,
    get mounted() { return withStatus("mounted"); },
    get refused() { return withStatus("refused"); },
    get failed() { return withStatus("failed"); },
    get not_started() { return withStatus("not-started"); },
    needs_consent: needsConsent,
    get summary() { return summaryOf(); },
    grantStore,
    sharingStore,
    whoKnowsCount() {
      const activeKeys = withStatus("mounted").map((r) => r.qd_placement_key || r.placement_key).filter(Boolean);
      return sharingStore.countWhoKnows(worldUrl, { activePlacementKeys: activeKeys });
    },
    whoKnowsBadge() {
      return formatWhoKnowsBadge(result.whoKnowsCount());
    },
    forgetWorld() {
      return sharingStore.forgetWorld(worldUrl);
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
    onHelp: typeof opts.onHelp === "function" ? opts.onHelp : null,
    /** The world's parts, with a Scene: { layer, marks: Map(key -> surface id), card } or null. */
    get world() {
      return world ? { layer: drawing.layer, marks: new Map([...world.marks].map(([key, mark]) => [key, mark.surface.id])), card: world.card } : null;
    },
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    sync() { for (const record of live()) sync(record); },
    async unmount() {
      if (unmounted) return;
      unmounted = true;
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
