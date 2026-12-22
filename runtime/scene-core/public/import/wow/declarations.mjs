// The Web of Worlds world file's declaration checks: the fabric subtree contract and the Universal Extension declaration
// and glance checks, moved as they were from web/wow-scene.mjs, which re-exports each name. Pure: no import, no fetch,
// nothing drawn. The Web of Worlds importer keeps what they check whole in extras.wow; the extension mount reads them.

// the `SpatialFabricSubtree` contract, checked structurally.
//
// The contract's vocabulary is stated in this module, which imports only
// ./wow-graph.mjs, so the module stays pure: it is Node-safe and headless-provable,
// and app.js imports it into the browser. `wow-spec/proof/roundtrip.js` (part F)
// checks that FABRIC_SUBTREE_MEMBERS matches the properties of the schema's
// `SpatialFabricSubtree` exactly, so a fork of the member list fails a test.

/** `upAxis` is DECLARED, never sniffed, never defaulted (OSL-FAB-XFORM-1 §2). */
export const FABRIC_UP_AXES = Object.freeze(["z", "y"]);
/** `placement` selects the backend and has NO default (OSL-FAB-BACKEND-1). */
export const FABRIC_PLACEMENTS = Object.freeze(["in-room", "backdrop"]);
/** The nine members the strict `SpatialFabricSubtree` schema declares. */
export const FABRIC_SUBTREE_MEMBERS = Object.freeze([
  "fabricURI", "mediaType", "unitsPerMeter", "upAxis", "placement",
  "parallax", "requireVerified", "maxDepth", "epochTicks",
]);

/**
 * Structured refusal reasons. The first five are the SAME STRINGS as
 * `wow-fabric-transform.mjs#REFUSAL` / `wow-fabric-backend.mjs#BACKEND_REFUSAL`
 * (pinned by proof F). The caller maps these to a VISIBLE error.
 */
export const FABRIC_SUBTREE_REFUSAL = Object.freeze({
  MISSING_UNITS_PER_METER: "MISSING_UNITS_PER_METER", // REQUIRED. No default. Ever.
  BAD_UNITS_PER_METER: "BAD_UNITS_PER_METER",         // present but not finite + positive
  UNKNOWN_UP_AXIS: "UNKNOWN_UP_AXIS",                 // absent or unrecognized — never a fallback to "z"
  UNKNOWN_PLACEMENT: "UNKNOWN_PLACEMENT",             // absent or unrecognized — never a silent backend pick
  BAD_SUBTREE: "BAD_SUBTREE",                         // not an object
  MISSING_FABRIC_URI: "MISSING_FABRIC_URI",           // no signed document to transclude
  BAD_PARALLAX: "BAD_PARALLAX",                       // outside 0..1
  BAD_MAX_DEPTH: "BAD_MAX_DEPTH",                     // not a non-negative integer
  BAD_EPOCH_TICKS: "BAD_EPOCH_TICKS",                 // not finite
  BAD_REQUIRE_VERIFIED: "BAD_REQUIRE_VERIFIED",       // not a boolean
  UNKNOWN_MEMBER: "UNKNOWN_MEMBER",                    // a dial the engine would silently ignore
});

const SUBTREE_CONTRACT = "SpatialFabricSubtree";
const refuseSubtree = (reason, node_id, detail) => ({
  ok: false, contract: SUBTREE_CONTRACT, reason, node_id: node_id ?? null, detail,
});

/**
 * validateFabricSubtreeContract(subtree, opts) -> { ok:true, effective } | refusal
 *
 * The PURE, dependency-free mirror of the strict `SpatialFabricSubtree` schema
 * (`wow-spec/schema.yaml`), so the client refuses exactly what the ajv layer and
 * the 041 wire refuse. FAIL-CLOSED: every unstated dial resolves to its SAFE value
 * (`requireVerified` absent => TRUE), never its convenient one.
 *
 * @param {object} subtree  node.webofworlds_extension.spatial_fabric_subtree
 * @param {object} [opts]   { node_id }
 */
export function validateFabricSubtreeContract(subtree, opts = {}) {
  const node_id = opts.node_id ?? null;
  if (!subtree || typeof subtree !== "object" || Array.isArray(subtree))
    return refuseSubtree(FABRIC_SUBTREE_REFUSAL.BAD_SUBTREE, node_id,
      `spatial_fabric_subtree must be an object; got ${Array.isArray(subtree) ? "array" : typeof subtree}`);

  // STRICT, like the schema: an unknown member is a dial the engine would silently
  // ignore — exactly the failure this contract exists to kill.
  const unknown = Object.keys(subtree).filter((k) => !FABRIC_SUBTREE_MEMBERS.includes(k));
  if (unknown.length)
    return refuseSubtree(FABRIC_SUBTREE_REFUSAL.UNKNOWN_MEMBER, node_id,
      `unknown member(s) [${unknown.join(", ")}] — SpatialFabricSubtree is strict `
      + `(additionalProperties:false). A new dial is added to the SCHEMA first, never ridden in silently.`);

  const { fabricURI, mediaType, unitsPerMeter, upAxis, placement,
    parallax, requireVerified, maxDepth, epochTicks } = subtree;

  if (typeof fabricURI !== "string" || !fabricURI)
    return refuseSubtree(FABRIC_SUBTREE_REFUSAL.MISSING_FABRIC_URI, node_id,
      "fabricURI is REQUIRED — it is the signed .msf document to transclude.");

  if (unitsPerMeter === undefined || unitsPerMeter === null)
    return refuseSubtree(FABRIC_SUBTREE_REFUSAL.MISSING_UNITS_PER_METER, node_id,
      "unitsPerMeter is REQUIRED and has NO DEFAULT. The compositor's `auto` rule would compose a "
      + "celestial fabric in AU, which inside a 1:1-metre WoW room silently means 1 AU = 1 METRE. "
      + "Declare the scale (OSL-FAB-XFORM-1 §3).");
  if (typeof unitsPerMeter !== "number" || !Number.isFinite(unitsPerMeter) || unitsPerMeter <= 0)
    return refuseSubtree(FABRIC_SUBTREE_REFUSAL.BAD_UNITS_PER_METER, node_id,
      `unitsPerMeter must be a finite POSITIVE number (world units per fabric metre); got ${JSON.stringify(unitsPerMeter)}.`);

  if (!FABRIC_UP_AXES.includes(upAxis))
    return refuseSubtree(FABRIC_SUBTREE_REFUSAL.UNKNOWN_UP_AXIS, node_id,
      `upAxis must be DECLARED as one of [${FABRIC_UP_AXES.join(", ")}]; got ${JSON.stringify(upAxis)}. `
      + "It is never sniffed and never defaults to \"z\" — the corpus is Z-up and WoW is Y-up, and a silent "
      + "guess lays the solar system on its side (OSL-FAB-XFORM-1 §2).");

  if (!FABRIC_PLACEMENTS.includes(placement))
    return refuseSubtree(FABRIC_SUBTREE_REFUSAL.UNKNOWN_PLACEMENT, node_id,
      `placement must be DECLARED as one of [${FABRIC_PLACEMENTS.join(", ")}]; got ${JSON.stringify(placement)}. `
      + "It SELECTS THE BACKEND and the two backends make DIFFERENT honesty claims (in-room => three, "
      + "depth-correct, NO parity claim; backdrop => filament, measured parity, CANNOT be occluded), so "
      + "defaulting would pick a claim on the author's behalf.");

  if (mediaType !== undefined && typeof mediaType !== "string")
    return refuseSubtree(FABRIC_SUBTREE_REFUSAL.UNKNOWN_MEMBER, node_id, "mediaType must be a string when present.");
  if (parallax !== undefined && (typeof parallax !== "number" || !Number.isFinite(parallax) || parallax < 0 || parallax > 1))
    return refuseSubtree(FABRIC_SUBTREE_REFUSAL.BAD_PARALLAX, node_id,
      `parallax must be a number in 0..1 (backdrop only); got ${JSON.stringify(parallax)}.`);
  if (requireVerified !== undefined && typeof requireVerified !== "boolean")
    return refuseSubtree(FABRIC_SUBTREE_REFUSAL.BAD_REQUIRE_VERIFIED, node_id,
      `requireVerified must be a boolean; got ${JSON.stringify(requireVerified)}.`);
  if (maxDepth !== undefined && (!Number.isInteger(maxDepth) || maxDepth < 0))
    return refuseSubtree(FABRIC_SUBTREE_REFUSAL.BAD_MAX_DEPTH, node_id,
      `maxDepth must be a non-negative integer; got ${JSON.stringify(maxDepth)}.`);
  if (epochTicks !== undefined && (typeof epochTicks !== "number" || !Number.isFinite(epochTicks)))
    return refuseSubtree(FABRIC_SUBTREE_REFUSAL.BAD_EPOCH_TICKS, node_id,
      `epochTicks must be a finite number; got ${JSON.stringify(epochTicks)}.`);

  return {
    ok: true,
    contract: SUBTREE_CONTRACT,
    node_id,
    // The EFFECTIVE contract, with every unstated dial resolved FAIL-CLOSED here —
    // so no downstream caller has to remember which way the default leans.
    effective: {
      fabricURI,
      mediaType: mediaType === undefined ? null : mediaType,
      unitsPerMeter,
      upAxis,
      placement,
      parallax: parallax === undefined ? 0 : parallax,
      // ABSENT => TRUE. `false` is a labeled dev escape hatch and must be stated out loud.
      requireVerified: requireVerified === undefined ? true : requireVerified,
      // ABSENT => null = "no per-subtree cap; the engine's absolute MAX_DEPTH governs".
      maxDepth: maxDepth === undefined ? null : maxDepth,
      epochTicks: epochTicks === undefined ? null : epochTicks,
    },
  };
}

// The `UniversalExtensionDeclaration` contract (wow-spec/schema.yaml, x-osl-extension), checked structurally.
//
// A node is an EXTENSION node iff it carries the labeled member `webofworlds_extension.universal_extensions`, an
// array of declarations. A `.wasm` suffix is never sniffed. buildWowScene only finds and checks declarations; the
// mount pass (web/wow-extension-mount.mjs) fetches, loads and draws them.

/** The members the strict `UniversalExtensionDeclaration` schema declares, the ones loadExtension takes. */
export const EXTENSION_DECLARATION_MEMBERS = Object.freeze([
  "module", "interface", "attach", "requests", "limits", "data", "purposes", "glance", "ui",
]);
/** The members a declaration's `module` object may carry. */
export const EXTENSION_MODULE_MEMBERS = Object.freeze(["url", "integrity", "binding", "runtime"]);
/** The members an optional paired `ui` object (`declare-ui/0` screen paired with WebAssembly logic) may carry. */
export const EXTENSION_UI_MEMBERS = Object.freeze(["url", "integrity", "binding", "runtime", "surfaces", "rubberCanvas"]);
/** The members an optional `ui.rubberCanvas` contract object may carry. */
export const EXTENSION_RUBBER_CANVAS_MEMBERS = Object.freeze(["levels", "parts", "sentences", "bindings", "people", "fillsView", "gestures"]);
const RUBBER_CANVAS_OBJECT_MEMBERS = Object.freeze(["levels", "sentences", "fillsView", "gestures"]);
const RUBBER_CANVAS_ARRAY_MEMBERS = Object.freeze(["parts", "bindings", "people"]);
/**
 * The members a glance may carry: two short lines, an icon name, an action word, and opening hours the host words
 * itself. A glance has no rank, priority, bid or order member; the host orders glances, nearest first.
 */
export const EXTENSION_GLANCE_MEMBERS = Object.freeze(["line1", "line2", "icon", "action", "hours"]);
/** The longest each glance text may be, in characters. */
export const EXTENSION_GLANCE_LIMITS = Object.freeze({ line1: 40, line2: 40, action: 16 });
/** The bindings a declaration may name (module.binding). */
// "declare-ui/0": a compiled Declare widget running in a locked UI frame (web/wow-extension-declare.mjs).
export const EXTENSION_BINDINGS = Object.freeze(["rp1-sneeze-call", "ue-core/0", "declare-ui/0"]);
/** The budgets a declaration may lower (limits). */
export const EXTENSION_LIMITS = Object.freeze(["initMs", "eventMs", "memoryBytes", "startMs"]);
/**
 * The tokens the Lab grants by host policy, where a declaration requests them: the attachment-confined tokens of the
 * extension host (runtime/extension-host/capabilities.mjs, ATTACHMENT_TOKENS). Any other requested token needs the
 * user's consent: it is listed, and the mount pass asks for it (web/wow-extension-consent.mjs) where it has a page.
 */
export const EXTENSION_HOST_GRANTED_TOKENS = Object.freeze([
  "ue.console.log", "ue.data.read", "ue.scene.nodes", "ue.scene.read", "ue.clock.read", "ue.clock.timer", "ue.ui.panel",
]);
export const EXTENSION_CONSENT_NOTE = "needs consent (Step 5)";
export const EXTENSION_DECLARATION_REFUSAL = Object.freeze({
  BAD_LIST: "BAD_LIST",               // universal_extensions is not an array
  BAD_DECLARATION: "BAD_DECLARATION", // not an object
  UNKNOWN_MEMBER: "UNKNOWN_MEMBER",   // a member the schema does not declare
  MISSING_MEMBER: "MISSING_MEMBER",   // a required member is absent
  BAD_MODULE: "BAD_MODULE",           // module is not { url, integrity, binding, runtime? }
  BAD_UI: "BAD_UI",                   // ui is not a valid paired declare-ui/0 descriptor
  MISSING_INTEGRITY: "MISSING_INTEGRITY",
  BAD_INTEGRITY: "BAD_INTEGRITY",     // not sha256-<base64 of 32 bytes>
  UNKNOWN_BINDING: "UNKNOWN_BINDING",
  BAD_INTERFACE: "BAD_INTERFACE",
  BAD_ATTACH: "BAD_ATTACH",
  BAD_REQUESTS: "BAD_REQUESTS",
  BAD_LIMITS: "BAD_LIMITS",
  BAD_DATA: "BAD_DATA",
  BAD_PURPOSES: "BAD_PURPOSES",       // not { requested token: string }
  BAD_GLANCE: "BAD_GLANCE",           // glance is not { line1, line2, icon, action, hours? }
});
export const refuseDeclaration = (reason, detail) => ({ ok: false, stage: "declaration", reason, detail });
const isPlainObject = (value) => !!value && typeof value === "object" && !Array.isArray(value);
const INTEGRITY = /^sha256-[A-Za-z0-9+/]{43}=$/;
const GLANCE_ICON = /^[a-z][a-z0-9-]{0,31}$/;
const CLOCK_TIME = /^(?:[01]\d|2[0-3]):[0-5]\d$/;

function checkIntegrity(value, label) {
  const R = EXTENSION_DECLARATION_REFUSAL;
  if (value === undefined) return refuseDeclaration(R.MISSING_INTEGRITY, `${label} is required: the SHA-256 that binds the module to the world file`);
  if (typeof value !== "string" || !INTEGRITY.test(value)) {
    // An algorithm the host does not implement is refused by name (the Lab implements sha256 only).
    const algorithm = typeof value === "string" ? /^([A-Za-z0-9]+)-/.exec(value) : null;
    if (algorithm && algorithm[1] !== "sha256") return refuseDeclaration(R.BAD_INTEGRITY, `${label} uses ${algorithm[1]}, which this host does not implement; it implements sha256 only`);
    return refuseDeclaration(R.BAD_INTEGRITY, `${label} must be sha256-<base64 of the 32-byte SHA-256>`);
  }
  return null;
}

/**
 * checkPairedUi(ui, moduleBinding) -> { ok: true, ui } | refusal: validates an optional paired `ui` object
 * (`declare-ui/0` screen paired with WebAssembly logic). Refused on standalone `declare-ui/0` declarations.
 */
export function checkPairedUi(ui, moduleBinding) {
  const R = EXTENSION_DECLARATION_REFUSAL;
  if (moduleBinding === "declare-ui/0") {
    return refuseDeclaration(R.BAD_UI, "ui may only pair with WebAssembly logic (non-declare module.binding), not standalone \"declare-ui/0\"");
  }
  if (!isPlainObject(ui)) {
    return refuseDeclaration(R.BAD_UI, "ui must be an object { url, integrity, binding, runtime?, surfaces?, rubberCanvas? }");
  }
  const unknown = Object.keys(ui).filter((key) => !EXTENSION_UI_MEMBERS.includes(key));
  if (unknown.length) return refuseDeclaration(R.UNKNOWN_MEMBER, `unknown ui member(s) [${unknown.join(", ")}]`);
  if (typeof ui.url !== "string" || !ui.url) return refuseDeclaration(R.BAD_UI, "ui.url must be a non-empty string");
  const badIntegrity = checkIntegrity(ui.integrity, "ui.integrity");
  if (badIntegrity) return badIntegrity;
  if (ui.binding !== "declare-ui/0") {
    return refuseDeclaration(R.BAD_UI, `ui.binding must be "declare-ui/0"; got ${JSON.stringify(ui.binding)}`);
  }
  if (ui.runtime !== undefined && (typeof ui.runtime !== "string" || !ui.runtime.trim())) {
    return refuseDeclaration(R.BAD_UI, "ui.runtime must be a non-empty string when present");
  }
  if (ui.surfaces !== undefined && (!Array.isArray(ui.surfaces) || !ui.surfaces.every(isPlainObject))) {
    return refuseDeclaration(R.BAD_UI, "ui.surfaces must be an array of surface descriptor objects when present");
  }
  if (ui.rubberCanvas !== undefined) {
    if (!isPlainObject(ui.rubberCanvas)) return refuseDeclaration(R.BAD_UI, "ui.rubberCanvas must be a plain object when present");
    const unknownRc = Object.keys(ui.rubberCanvas).filter((key) => !EXTENSION_RUBBER_CANVAS_MEMBERS.includes(key));
    if (unknownRc.length) return refuseDeclaration(R.UNKNOWN_MEMBER, `unknown ui.rubberCanvas member(s) [${unknownRc.join(", ")}]`);
    for (const name of RUBBER_CANVAS_OBJECT_MEMBERS) {
      if (ui.rubberCanvas[name] !== undefined && !isPlainObject(ui.rubberCanvas[name])) {
        return refuseDeclaration(R.BAD_UI, `ui.rubberCanvas.${name} must be a plain object when present`);
      }
    }
    for (const name of RUBBER_CANVAS_ARRAY_MEMBERS) {
      const value = ui.rubberCanvas[name];
      if (value !== undefined && (!Array.isArray(value) || !value.every(isPlainObject))) {
        return refuseDeclaration(R.BAD_UI, `ui.rubberCanvas.${name} must be an array of objects when present`);
      }
    }
  }
  return {
    ok: true,
    ui: {
      url: ui.url,
      integrity: ui.integrity,
      binding: ui.binding,
      ...(ui.runtime === undefined ? {} : { runtime: ui.runtime }),
      ...(ui.surfaces === undefined ? {} : { surfaces: structuredClone(ui.surfaces) }),
      ...(ui.rubberCanvas === undefined ? {} : { rubberCanvas: structuredClone(ui.rubberCanvas) }),
    },
  };
}

/**
 * checkGlance(glance) -> { ok: true, glance } | { ok: false, reason, detail }: the optional glance of a declaration.
 * Every text is plain text, at most EXTENSION_GLANCE_LIMITS characters; the icon is a name (an unknown one shows the
 * host's default); hours, when present, is { opens, closes } in 24-hour "HH:MM". Any other member is refused.
 */
export function checkGlance(glance) {
  const R = EXTENSION_DECLARATION_REFUSAL;
  const bad = (detail) => ({ ok: false, reason: R.BAD_GLANCE, detail });
  if (!isPlainObject(glance)) return bad("glance must be an object { line1, line2, icon, action, hours? }");
  const unknown = Object.keys(glance).filter((key) => !EXTENSION_GLANCE_MEMBERS.includes(key));
  if (unknown.length) return { ok: false, reason: R.UNKNOWN_MEMBER, detail: `unknown glance member(s) [${unknown.join(", ")}]; a glance has no rank, priority or order, the host orders glances itself` };
  for (const name of ["line1", "line2", "action"]) {
    const text = glance[name];
    if (typeof text !== "string" || !text.trim()) return bad(`glance.${name} must be a non-empty string`);
    if ([...text].length > EXTENSION_GLANCE_LIMITS[name]) return bad(`glance.${name} is longer than ${EXTENSION_GLANCE_LIMITS[name]} characters`);
  }
  if (typeof glance.icon !== "string" || !GLANCE_ICON.test(glance.icon)) return bad("glance.icon must be an icon name (lower-case letters, digits and hyphens)");
  const { hours } = glance;
  if (hours !== undefined) {
    if (!isPlainObject(hours) || Object.keys(hours).some((key) => key !== "opens" && key !== "closes")
      || !CLOCK_TIME.test(String(hours.opens)) || !CLOCK_TIME.test(String(hours.closes))) {
      return bad("glance.hours must be { opens, closes }, each a 24-hour time \"HH:MM\"");
    }
  }
  return {
    ok: true,
    glance: { line1: glance.line1, line2: glance.line2, icon: glance.icon, action: glance.action, ...(hours === undefined ? {} : { hours: { opens: hours.opens, closes: hours.closes } }) },
  };
}

/**
 * validateExtensionDeclaration(decl) -> { ok: true, effective } | { ok: false, stage: "declaration", reason, detail }
 *
 * The PURE mirror of the strict `UniversalExtensionDeclaration` schema, so the client refuses what the schema
 * refuses. `effective` is a copy with `data` resolved to {} when absent (and `purposes` and `glance` when present); it is
 * what the mount pass hands loadExtension. A purpose for a token that `requests` does not name is refused here, which the schema
 * cannot say.
 */
export function validateExtensionDeclaration(decl) {
  const R = EXTENSION_DECLARATION_REFUSAL;
  if (!isPlainObject(decl)) return refuseDeclaration(R.BAD_DECLARATION, `a declaration must be an object; got ${Array.isArray(decl) ? "array" : typeof decl}`);
  const unknown = Object.keys(decl).filter((key) => !EXTENSION_DECLARATION_MEMBERS.includes(key));
  if (unknown.length) return refuseDeclaration(R.UNKNOWN_MEMBER, `unknown member(s) [${unknown.join(", ")}]; UniversalExtensionDeclaration is strict`);
  for (const name of ["module", "interface", "attach", "requests", "limits"]) {
    if (decl[name] === undefined) return refuseDeclaration(R.MISSING_MEMBER, `${name} is required`);
  }
  const { module, ui, interface: iface, attach, requests, limits, data, purposes, glance } = decl;
  if (!isPlainObject(module)) return refuseDeclaration(R.BAD_MODULE, "module must be an object { url, integrity, binding, runtime? }");
  const moduleUnknown = Object.keys(module).filter((key) => !EXTENSION_MODULE_MEMBERS.includes(key));
  if (moduleUnknown.length) return refuseDeclaration(R.UNKNOWN_MEMBER, `unknown module member(s) [${moduleUnknown.join(", ")}]`);
  if (typeof module.url !== "string" || !module.url) return refuseDeclaration(R.BAD_MODULE, "module.url must be a non-empty string");
  const badModuleIntegrity = checkIntegrity(module.integrity, "module.integrity");
  if (badModuleIntegrity) return badModuleIntegrity;
  if (!EXTENSION_BINDINGS.includes(module.binding)) return refuseDeclaration(R.UNKNOWN_BINDING, `module.binding must be one of [${EXTENSION_BINDINGS.join(", ")}]; got ${JSON.stringify(module.binding)}`);
  if (module.runtime !== undefined) {
    if (module.binding !== "declare-ui/0") {
      return refuseDeclaration(R.BAD_MODULE, `module.runtime is allowed only for binding "declare-ui/0"; got ${JSON.stringify(module.binding)}`);
    }
    if (typeof module.runtime !== "string" || !module.runtime.trim()) {
      return refuseDeclaration(R.BAD_MODULE, "module.runtime must be a non-empty string when present");
    }
  }
  const pairedUi = ui === undefined ? null : checkPairedUi(ui, module.binding);
  if (pairedUi && !pairedUi.ok) return pairedUi;
  if (typeof iface !== "string" || !iface) return refuseDeclaration(R.BAD_INTERFACE, "interface must be a non-empty string");
  if (!isPlainObject(attach) || Object.keys(attach).some((key) => key !== "kind") || attach.kind !== "world-node") {
    return refuseDeclaration(R.BAD_ATTACH, "attach must be { kind: \"world-node\" }");
  }
  if (!Array.isArray(requests) || !requests.every((token) => typeof token === "string" && token) || new Set(requests).size !== requests.length) {
    return refuseDeclaration(R.BAD_REQUESTS, "requests must be an array of distinct non-empty token strings");
  }
  if (!isPlainObject(limits)) return refuseDeclaration(R.BAD_LIMITS, "limits must be an object");
  for (const [key, value] of Object.entries(limits)) {
    if (!EXTENSION_LIMITS.includes(key)) return refuseDeclaration(R.UNKNOWN_MEMBER, `unknown limit ${key}; limits are [${EXTENSION_LIMITS.join(", ")}]`);
    if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) return refuseDeclaration(R.BAD_LIMITS, `limits.${key} must be a finite positive number`);
  }
  if (data !== undefined && !isPlainObject(data)) return refuseDeclaration(R.BAD_DATA, "data must be an object when present");
  if (purposes !== undefined) {
    if (!isPlainObject(purposes)) return refuseDeclaration(R.BAD_PURPOSES, "purposes must be an object of requested token -> purpose text");
    for (const [token, purpose] of Object.entries(purposes)) {
      if (typeof purpose !== "string") return refuseDeclaration(R.BAD_PURPOSES, `purposes[${JSON.stringify(token)}] must be a string`);
      if (!requests.includes(token)) return refuseDeclaration(R.BAD_PURPOSES, `purposes names ${JSON.stringify(token)}, which requests does not`);
    }
  }
  const glanced = glance === undefined ? null : checkGlance(glance);
  if (glanced && !glanced.ok) return refuseDeclaration(glanced.reason, glanced.detail);
  return {
    ok: true,
    effective: {
      module: {
        url: module.url,
        integrity: module.integrity,
        binding: module.binding,
        ...(module.runtime === undefined ? {} : { runtime: module.runtime }),
      },
      ...(pairedUi ? { ui: pairedUi.ui } : {}),
      interface: iface,
      attach: { kind: attach.kind },
      requests: [...requests],
      limits: { ...limits },
      data: data === undefined ? {} : data,
      ...(purposes === undefined ? {} : { purposes: { ...purposes } }),
      ...(glanced ? { glance: glanced.glance } : {}),
    },
  };
}

/**
 * carrierReferencesOf(list) -> [{ url } | { error }]: the node's `webofworlds_extension.universal_extension_manifests`,
 * each item an object with exactly one member `url` (a non-empty string). Discovery records them; the mount pass fetches
 * and verifies each carrier manifest (web/wow-extension-manifest-adapter.mjs).
 */
export function carrierReferencesOf(list) {
  if (!Array.isArray(list)) return [{ error: "universal_extension_manifests must be an array of { url }" }];
  return list.map((item) => (isPlainObject(item) && Object.keys(item).length === 1 && typeof item.url === "string" && item.url
    ? { url: item.url }
    : { error: "each universal_extension_manifests item must be { url: <non-empty string> }" }));
}

/** The requested tokens host policy does not grant: they need the user's consent. */
export function extensionTokensNeedingConsent(effective) {
  return (effective && Array.isArray(effective.requests) ? effective.requests : []).filter((token) => !EXTENSION_HOST_GRANTED_TOKENS.includes(token));
}
