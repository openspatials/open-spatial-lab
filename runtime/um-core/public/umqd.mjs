/**
 * Universal Manifest v0.7 Quiet Discovery Client Runtime (`umqd`).
 *
 * Isomorphic ES module (browser + Node) with zero external network literals and
 * zero Node built-ins. Enforces:
 * - Advance-manifest resolution (`v0.6` + `v0.7`), provisional `osl:*` wire-type guard,
 *   and `EXT-OPT §O16` closed `glance` + anti-paid-rank validation
 * - Deterministic `scan -> glance -> card -> engage -> pay` state machine
 * - Pre-engage zero leak / zero telemetry enforcement & `"tells the maker"` prompt gate
 * - 8 MiB advance-prefetch budget/origin/no-maker-fallback isolation
 * - `Base §3.1.3` grant-trail non-projection & `EXT-OPT §O4.6` ephemeral pin immutability
 */

import { base64ToBytes, sha256Bytes, bytesToBase64, glanceErrorV07, glanceObjectErrorV07, glanceTimeZoneV07 } from "./universal-manifest.mjs";
import {
  checkStatusAuthorityBinding,
  evaluateQuietStatus,
  REASON_STATUS_QUIET_SINGLE_FETCH_PROHIBITED,
} from "./umstatus.mjs";

export const ADVANCE_FETCH_CAP_BYTES = 8 * 1024 * 1024;
export const QD_STAGES = Object.freeze(["scan", "glance", "card", "engage", "pay"]);
export const O16_GLANCE_KEYS = Object.freeze(["title", "subtitle", "icon", "actionLabel", "openingHours"]);
export const QD1_GLANCE_KEYS = Object.freeze(["line1", "line2", "icon", "action", "openingHours"]);
export const PAID_RANK_KEYS = Object.freeze([
  "rank",
  "priority",
  "bid",
  "bidCents",
  "boost",
  "sponsored",
  "sortOrder",
  "weight",
  "adRank",
  "paidPlacement",
]);

export const GRANT_TRAIL_FORBIDDEN_KEYS = Object.freeze([
  "grantTrail",
  "holderGrants",
  "grantedCapabilities",
  "consentDecision",
  "consentDecisions",
  "sharingDecision",
  "sharingHistory",
  "whoKnowsCount",
  "rememberGrant",
  "decisionPreset",
  "carrierKeySpkiB64",
  "holderPinnedKids",
  "holderVaultPermanentDid",
]);

export const REASON_GRANT_TRAIL_PROHIBITED = "um:reason:privacy:grant-trail-prohibited";
export const REASON_PROVISIONAL_WIRE_TYPE = "um:reason:qd:provisional-wire-type";
export const REASON_PAID_RANK_PROHIBITED = "um:reason:qd:paid-rank-prohibited";
export const REASON_GLANCE_INVALID = "um:reason:qd:glance-invalid";
export const REASON_MAKER_FETCH_NEEDS_PROMPT = "um:reason:qd:maker-fetch-needs-prompt";
export const REASON_PRE_ENGAGE_LEAK = "um:reason:qd:pre-engage-leak";
export const REASON_ADVANCE_CAP_EXCEEDED = "um:reason:qd:advance-cap-exceeded";
export const REASON_CROSS_ORIGIN_REFUSED = "um:reason:qd:cross-origin-refused";
export const REASON_EPHEMERAL_PIN_MUTATED = "um:reason:privacy:ephemeral-pin-mutated";
export const REASON_ACTUATE_ALWAYS_FORBIDDEN = "um:reason:consent:actuate-always-forbidden";

const TEXT_ENCODER = new TextEncoder();

function isPlainObject(value) {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function originOf(url) {
  try {
    return new URL(url).origin;
  } catch {
    return null;
  }
}

function findPaidRankKeyDeep(value) {
  if (Array.isArray(value)) {
    for (const item of value) {
      const hit = findPaidRankKeyDeep(item);
      if (hit) return hit;
    }
    return null;
  }
  if (!isPlainObject(value)) return null;
  for (const [k, v] of Object.entries(value)) {
    if (PAID_RANK_KEYS.includes(k)) return k;
    const hit = findPaidRankKeyDeep(v);
    if (hit) return hit;
  }
  return null;
}

/**
 * Validate `EXT-OPT §O16` closed glance fields (or legacy QD-1 equivalent) and reject any paid-rank field.
 */
export function validateGlanceO16(glance, { requireO16 = false, strictO16 = false } = {}) {
  if (glance === undefined || glance === null) {
    return requireO16
      ? { ok: false, reasonCode: REASON_GLANCE_INVALID, detail: "EXT-OPT §O16 glance is required", shape: null }
      : { ok: true, reasonCode: null, detail: null, shape: null };
  }
  if (!isPlainObject(glance)) {
    return { ok: false, reasonCode: REASON_GLANCE_INVALID, detail: "glance must be a plain object", shape: null };
  }
  const paidRankHit = findPaidRankKeyDeep(glance);
  if (paidRankHit) {
    return {
      ok: false,
      reasonCode: REASON_PAID_RANK_PROHIBITED,
      detail: `paid-rank member ${JSON.stringify(paidRankHit)} is prohibited on Quiet Discovery glance (EXT-OPT §O16)`,
      shape: null,
    };
  }
  const keys = Object.keys(glance);
  const usesO16 = Object.hasOwn(glance, "title") || Object.hasOwn(glance, "subtitle") || Object.hasOwn(glance, "actionLabel");
  const usesQd1 = Object.hasOwn(glance, "line1") || Object.hasOwn(glance, "line2") || Object.hasOwn(glance, "action");

  if ((requireO16 || strictO16) && !usesO16) {
    return { ok: false, reasonCode: REASON_GLANCE_INVALID, detail: "glance must declare EXT-OPT §O16 closed fields (title, subtitle, ...)", shape: null };
  }
  if (usesO16 && usesQd1) {
    return { ok: false, reasonCode: REASON_GLANCE_INVALID, detail: "glance cannot mix §O16 (title/subtitle/actionLabel) and QD-1 (line1/line2/action) keys", shape: null };
  }
  if (strictO16) {
    const upstreamErr = glanceObjectErrorV07(glance);
    if (upstreamErr) {
      return { ok: false, reasonCode: REASON_GLANCE_INVALID, detail: upstreamErr, shape: null };
    }
    return { ok: true, reasonCode: null, detail: null, shape: "o16" };
  }
  const allowed = usesO16 ? O16_GLANCE_KEYS : (usesQd1 ? QD1_GLANCE_KEYS : O16_GLANCE_KEYS);
  for (const key of keys) {
    if (!allowed.includes(key)) {
      return { ok: false, reasonCode: REASON_GLANCE_INVALID, detail: `unexpected glance member ${JSON.stringify(key)}`, shape: null };
    }
    if (key !== "openingHours" && typeof glance[key] !== "string") {
      return { ok: false, reasonCode: REASON_GLANCE_INVALID, detail: `glance.${key} must be a string`, shape: null };
    }
  }
  const primaryTitle = usesO16 ? glance.title : glance.line1;
  if (usesO16 && (typeof primaryTitle !== "string" || !primaryTitle.trim())) {
    return { ok: false, reasonCode: REASON_GLANCE_INVALID, detail: "glance.title must be a non-empty string", shape: null };
  }
  // Enforce upstream EXT-OPT §O16.1 length, control-char, icon, and openingHours rules on supplied O16 fields.
  if (usesO16) {
    const candidate = {
      title: glance.title,
      subtitle: glance.subtitle ?? "ok",
      icon: glance.icon ?? "info",
      ...(Object.hasOwn(glance, "actionLabel") ? { actionLabel: glance.actionLabel } : {}),
      ...(Object.hasOwn(glance, "openingHours") ? { openingHours: glance.openingHours } : {}),
    };
    const fieldErr = glanceObjectErrorV07(candidate);
    if (fieldErr) {
      return { ok: false, reasonCode: REASON_GLANCE_INVALID, detail: fieldErr, shape: null };
    }
  }
  return { ok: true, reasonCode: null, detail: null, shape: usesO16 ? "o16" : "qd1" };
}

export { glanceErrorV07, glanceObjectErrorV07, glanceTimeZoneV07 };

/**
 * Convert validated `EXT-OPT §O16` or QD-1 glance object into normalized `{ o16, host }` views.
 */
export function normalizeGlanceForHost(glance) {
  const check = validateGlanceO16(glance, { requireO16: false });
  if (!check.ok || !glance) return { ...check, o16: null, host: glance || null };
  if (check.shape === "o16") {
    const o16 = {
      title: glance.title,
      ...(glance.subtitle !== undefined ? { subtitle: glance.subtitle } : {}),
      ...(glance.icon !== undefined ? { icon: glance.icon } : {}),
      ...(glance.actionLabel !== undefined ? { actionLabel: glance.actionLabel } : {}),
      ...(glance.openingHours !== undefined ? { openingHours: glance.openingHours } : {}),
    };
    const host = {
      line1: glance.title,
      ...(glance.subtitle !== undefined ? { line2: glance.subtitle } : {}),
      ...(glance.icon !== undefined ? { icon: glance.icon } : {}),
      ...(glance.actionLabel !== undefined ? { action: glance.actionLabel } : {}),
      ...(glance.openingHours !== undefined ? { openingHours: glance.openingHours } : {}),
    };
    return { ok: true, reasonCode: null, detail: null, shape: "o16", o16, host };
  }
  const o16 = {
    ...(glance.line1 !== undefined ? { title: glance.line1 } : {}),
    ...(glance.line2 !== undefined ? { subtitle: glance.line2 } : {}),
    ...(glance.icon !== undefined ? { icon: glance.icon } : {}),
    ...(glance.action !== undefined ? { actionLabel: glance.action } : {}),
    ...(glance.openingHours !== undefined ? { openingHours: glance.openingHours } : {}),
  };
  return { ok: true, reasonCode: null, detail: null, shape: "qd1", o16, host: { ...glance } };
}

/**
 * Guard against finalized v0.7 wire payloads carrying provisional `osl:*` type tokens unless permitted.
 */
export function checkWireTypeDiscipline(value, { allowProvisionalOsl = false } = {}) {
  const provisionalHits = [];
  function walk(node, path) {
    if (Array.isArray(node)) {
      for (let i = 0; i < node.length; i += 1) walk(node[i], `${path}[${i}]`);
      return;
    }
    if (!isPlainObject(node)) return;
    for (const [k, v] of Object.entries(node)) {
      const next = `${path}.${k}`;
      if ((k === "@type" || k === "statusType" || k === "encoding" || k === "wireType") && typeof v === "string" && v.startsWith("osl:")) {
        provisionalHits.push({ path: next, value: v });
      } else if ((k === "@type" || k === "types") && Array.isArray(v)) {
        for (let i = 0; i < v.length; i += 1) {
          if (typeof v[i] === "string" && v[i].startsWith("osl:")) {
            provisionalHits.push({ path: `${next}[${i}]`, value: v[i] });
          }
        }
      }
      if (typeof v === "object" && v !== null) walk(v, next);
    }
  }
  walk(value, "$");
  if (!allowProvisionalOsl && provisionalHits.length > 0) {
    return {
      ok: false,
      reasonCode: REASON_PROVISIONAL_WIRE_TYPE,
      provisionalHits,
      detail: `provisional osl:* wire type ${provisionalHits[0].value} forbidden at ${provisionalHits[0].path}`,
    };
  }
  return { ok: true, reasonCode: null, provisionalHits, detail: null };
}

/**
 * Recursively reject Base §3.1.3 holder-local grant-trail / consent projection in wire or outbound payloads.
 */
export function scanGrantTrailProjection(payload) {
  const hits = [];
  function walk(node, path) {
    if (Array.isArray(node)) {
      for (let i = 0; i < node.length; i += 1) walk(node[i], `${path}[${i}]`);
      return;
    }
    if (!isPlainObject(node)) return;
    for (const [k, v] of Object.entries(node)) {
      const next = `${path}.${k}`;
      if (GRANT_TRAIL_FORBIDDEN_KEYS.includes(k)) {
        hits.push({ path: next, key: k });
      }
      if (k === "@type") {
        const ts = Array.isArray(v) ? v : [v];
        if (ts.includes("osl:ExtensionPin")) {
          hits.push({ path: next, key: "osl:ExtensionPin" });
        }
      }
      if (k === "scope" && Array.isArray(v) && v.some((item) => typeof item === "string" && item.startsWith("ue."))) {
        hits.push({ path: next, key: "ue-grant-scope" });
      }
      if (k === "conditions" && Array.isArray(v) && v.some((item) => typeof item === "string" && item.startsWith("ue-integrity:"))) {
        hits.push({ path: next, key: "ue-integrity-condition" });
      }
      if (k === "decision" && (v === "share" || v === "deny" || v === "ask") && !path.includes(".store")) {
        hits.push({ path: next, key: k });
      }
      if (typeof v === "object" && v !== null) walk(v, next);
    }
  }
  walk(payload, "$");
  if (hits.length > 0) {
    return {
      ok: false,
      reasonCode: REASON_GRANT_TRAIL_PROHIBITED,
      hits,
      detail: `holder-local grant trail leakage detected at ${hits[0].path} (Base §3.1.3)`,
    };
  }
  return { ok: true, reasonCode: null, hits: [], detail: null };
}

/**
 * Audit EXT-OPT §O4.6 ephemeral first-contact presentation: durable pins MUST remain immutable,
 * subject must not match holder permanent DID, and zero holder-local grant-trail fields may project outward.
 */
export function auditEphemeralFirstContact({
  pinsBefore = [],
  pinsAfter = [],
  mutatedPinStore = false,
  holderVaultPermanentDid = null,
  manifest = null,
  outboundPayloads = [],
} = {}) {
  const pinsUnchanged = !mutatedPinStore && JSON.stringify(pinsBefore) === JSON.stringify(pinsAfter);
  if (!pinsUnchanged) {
    return {
      ok: false,
      reasonCode: REASON_EPHEMERAL_PIN_MUTATED,
      pinsMutated: true,
      detail: "ephemeral first-contact presentation mutated durable pins",
    };
  }
  if (manifest && holderVaultPermanentDid && manifest.subject === holderVaultPermanentDid) {
    return {
      ok: false,
      reasonCode: REASON_GRANT_TRAIL_PROHIBITED,
      pinsMutated: false,
      detail: "ephemeral first-contact manifest leaked holderVaultPermanentDid as subject",
    };
  }
  const payloads = manifest ? [manifest, ...outboundPayloads] : outboundPayloads;
  for (let i = 0; i < payloads.length; i += 1) {
    const scan = scanGrantTrailProjection(payloads[i]);
    if (!scan.ok) {
      return { ok: false, reasonCode: scan.reasonCode, pinsMutated: false, detail: scan.detail, payloadIndex: i };
    }
  }
  return { ok: true, reasonCode: null, pinsMutated: false, detail: "ephemeral first-contact pins immutable and zero grant-trail projection" };
}

/**
 * Deterministic local-only distance/discovery ordering (ignores paid rank/priority).
 */
export function sortGlancesLocally(entries = []) {
  return [...entries].sort((a, b) => {
    const da = Number.isFinite(a?.distance) ? a.distance : Number.POSITIVE_INFINITY;
    const db = Number.isFinite(b?.distance) ? b.distance : Number.POSITIVE_INFINITY;
    if (da !== db) return da - db;
    return (a?.discoveryOrder ?? 0) - (b?.discoveryOrder ?? 0);
  });
}

/**
 * Resolve and validate a Quiet Discovery advance manifest (`v0.6` or `v0.7`) completely offline.
 */
export function resolveAdvanceManifest({
  manifest,
  now = Date.now(),
  engagementState = "pre-engagement",
  stapledStatus = null,
  statusListSnapshot = null,
  venueOverlayList = null,
  legacyWithdrawnList = null,
  venueAuthority = null,
  policyWindow = null,
  requireActiveStatus = false,
  preEngageStatusFetchAttempted = false,
  allowProvisionalOsl = true,
  requireO16Glance = false,
} = {}) {
  if (!isPlainObject(manifest)) {
    return { ok: false, stage: "manifest", reasonCode: REASON_GLANCE_INVALID, detail: "manifest must be an object", facets: [] };
  }
  const version = manifest.manifestVersion || (typeof manifest.specVersion === "string" ? manifest.specVersion.slice(0, 3) : null) || manifest.umVersion;
  if (version !== "0.6" && version !== "0.7") {
    return { ok: false, stage: "manifest", reasonCode: REASON_GLANCE_INVALID, detail: `unsupported manifestVersion ${String(version)}`, facets: [] };
  }

  // Base §3.1.3 & wire type checks
  const trailCheck = scanGrantTrailProjection(manifest);
  if (!trailCheck.ok) {
    return { ok: false, stage: "privacy", reasonCode: trailCheck.reasonCode, detail: trailCheck.detail, facets: [] };
  }
  const wireCheck = checkWireTypeDiscipline(manifest, { allowProvisionalOsl });
  if (!wireCheck.ok) {
    return { ok: false, stage: "wire", reasonCode: wireCheck.reasonCode, detail: wireCheck.detail, facets: [] };
  }

  // v0.6 root consents emptiness rule (v0.7 uses per-facet external consent)
  if (version === "0.6" && Array.isArray(manifest.consents) && manifest.consents.length > 0) {
    return {
      ok: false,
      stage: "consent",
      reasonCode: "um:reason:consent:v06-root-consents-nonempty",
      detail: "v0.6 manifest must keep root consents empty; capability requests live in extension facets",
      facets: [],
    };
  }

  // Expiry check
  const atMs = typeof now === "number" ? now : Date.parse(now);
  const issuedMs = Date.parse(manifest.issuedAt);
  const expiresMs = Date.parse(manifest.expiresAt);
  if (!Number.isFinite(atMs) || !Number.isFinite(issuedMs) || !Number.isFinite(expiresMs)) {
    return { ok: false, stage: "validity", reasonCode: REASON_GLANCE_INVALID, detail: "manifest issuedAt/expiresAt must be valid ISO timestamps", facets: [] };
  }
  if (atMs < issuedMs || atMs >= expiresMs) {
    return { ok: false, stage: "validity", reasonCode: "um:reason:status:stale", detail: "manifest outside issuedAt..expiresAt validity window", facets: [] };
  }

  // Quiet status authority & carrier evaluation
  const statusReport = evaluateQuietStatus({
    manifest,
    now: atMs,
    policyWindow,
    stapledStatus,
    statusListSnapshot,
    venueOverlayList,
    legacyWithdrawnList,
    venueAuthority,
    engagementState,
    requireActiveStatus,
    preEngageStatusFetchAttempted,
  });
  if (!statusReport.ok) {
    return {
      ok: false,
      stage: "status",
      reasonCode: statusReport.reasonCode,
      revocationStatus: statusReport.revocationStatus,
      detail: statusReport.detail,
      facets: [],
    };
  }

  const binding = checkStatusAuthorityBinding(manifest);
  const rawFacets = Array.isArray(manifest.facets) ? manifest.facets : [];
  const resolvedFacets = [];
  for (let i = 0; i < rawFacets.length; i += 1) {
    const f = rawFacets[i];
    if (!isPlainObject(f) || !isPlainObject(f.entity)) continue;
    const paidRankHit = findPaidRankKeyDeep(f);
    if (paidRankHit) {
      return {
        ok: false,
        stage: "facet",
        reasonCode: REASON_PAID_RANK_PROHIBITED,
        detail: `paid-rank member ${JSON.stringify(paidRankHit)} prohibited in facet[${i}]`,
        facets: [],
      };
    }
    const glanceNorm = normalizeGlanceForHost(f.entity.glance, { requireO16: requireO16Glance });
    if (!glanceNorm.ok) {
      return {
        ok: false,
        stage: "facet",
        reasonCode: glanceNorm.reasonCode,
        detail: `facet[${i}]: ${glanceNorm.detail}`,
        facets: [],
      };
    }
    if (requireO16Glance && glanceNorm.shape !== "o16") {
      return {
        ok: false,
        stage: "facet",
        reasonCode: REASON_GLANCE_INVALID,
        detail: `facet[${i}]: strict v0.7 glance must use closed EXT-OPT §O16 keys`,
        facets: [],
      };
    }
    const requests = Array.isArray(f.entity.requests) ? f.entity.requests : [];
    for (let r = 0; r < requests.length; r += 1) {
      const req = requests[r];
      if (!isPlainObject(req) || typeof req.capability !== "string" || !req.capability.trim() || typeof req.purpose !== "string" || !req.purpose.trim()) {
        return {
          ok: false,
          stage: "facet",
          reasonCode: REASON_GLANCE_INVALID,
          detail: `facet[${i}].requests[${r}] missing capability or purpose`,
          facets: [],
        };
      }
    }
    resolvedFacets.push({
      facetId: f["@id"] || `facet-${i}`,
      attach: f.entity.attach || null,
      module: f.entity.module || null,
      limits: f.entity.limits || null,
      requests,
      glanceO16: glanceNorm.o16,
      glanceHost: glanceNorm.host,
      revocationStatus: statusReport.revocationStatus,
      statusAuthority: binding.statusAuthority,
    });
  }

  return {
    ok: true,
    stage: "accepted",
    manifestId: manifest["@id"] || null,
    manifestVersion: version,
    revocationStatus: statusReport.revocationStatus,
    revocationReason: statusReport.reasonCode,
    facets: resolvedFacets,
    externalNetworkFetches: 0,
  };
}

/**
 * Pure advance-prefetch engine enforcing origin isolation, `ADVANCE_FETCH_CAP_BYTES` (8 MiB),
 * SHA-256 integrity, and zero silent maker fallback on bad place copies.
 */
export async function advancePrefetchCopies({
  items = [],
  placeOrigin,
  fetchCopy,
  capBytes = ADVANCE_FETCH_CAP_BYTES,
} = {}) {
  if (!placeOrigin || typeof placeOrigin !== "string") {
    return { ok: false, reasonCode: REASON_CROSS_ORIGIN_REFUSED, kept: 0, totalBytes: 0, stoppedByCap: false, copies: new Map(), detail: "missing placeOrigin" };
  }
  const copies = new Map();
  const absent = new Set();
  const rejected = new Map();
  let totalBytes = 0;
  let kept = 0;
  let stoppedByCap = false;

  for (const item of items) {
    const { storeUrl, integrity } = item || {};
    if (!storeUrl || !integrity) continue;
    if (originOf(storeUrl) !== placeOrigin) {
      return {
        ok: false,
        reasonCode: REASON_CROSS_ORIGIN_REFUSED,
        kept,
        totalBytes,
        stoppedByCap,
        copies,
        detail: `advance store URL ${storeUrl} escapes placeOrigin ${placeOrigin}`,
      };
    }
    if (copies.has(integrity) || absent.has(integrity) || rejected.has(integrity)) continue;
    if (totalBytes >= capBytes) {
      stoppedByCap = true;
      break;
    }
    const res = await fetchCopy(storeUrl, { redirect: "error", credentials: "omit", method: "GET" });
    if (res && res.status === 404) {
      absent.add(integrity);
      continue;
    }
    if (!res || !res.ok || !(res.bytes instanceof Uint8Array)) {
      rejected.set(integrity, `HTTP ${res ? res.status : "error"}`);
      continue;
    }
    if (totalBytes + res.bytes.length > capBytes) {
      stoppedByCap = true;
      break;
    }
    // Check SHA-256 SRI before accepting copy into cache; tampered copy NEVER triggers maker fallback
    const m = /^sha256-([A-Za-z0-9+/]{43}=)$/.exec(String(integrity));
    if (!m) {
      rejected.set(integrity, "non-sha256 integrity");
      continue;
    }
    const actualDigest = `sha256-${bytesToBase64(sha256Bytes(res.bytes))}`;
    if (actualDigest !== integrity) {
      rejected.set(integrity, `store copy digest mismatch (${actualDigest} !== ${integrity})`);
      continue;
    }
    copies.set(integrity, res.bytes);
    totalBytes += res.bytes.length;
    kept += 1;
  }

  return {
    ok: true,
    reasonCode: null,
    kept,
    totalBytes,
    stoppedByCap,
    copies,
    absent,
    rejected,
    fallbackToMakerAllowedFor(integrity) {
      return absent.has(integrity) && !rejected.has(integrity) && !copies.has(integrity);
    },
  };
}

/**
 * Deterministic Quiet Discovery state machine (`scan` -> `glance` -> `card` -> `engage` -> `pay`).
 */
export function createQuietDiscoverySession({
  worldUrl,
  placeOrigin = originOf(worldUrl),
  items = [],
  sharingStore = null,
  now = () => Date.now(),
  onStageChange = null,
} = {}) {
  const states = new Map();
  const networkLog = [];
  let telemetryEmissions = 0;

  for (let i = 0; i < items.length; i += 1) {
    const it = items[i];
    const id = it.id || it.facetId || `ext-${i}`;
    states.set(id, {
      id,
      stage: "scan",
      item: it,
      discoveryOrder: i,
      makerFetchApproved: Boolean(it.makerFetchApproved),
      aborted: false,
      activeGrants: [],
    });
  }

  function setStage(entry, nextStage, detail = null) {
    entry.stage = nextStage;
    if (typeof onStageChange === "function") {
      onStageChange({ id: entry.id, stage: nextStage, detail });
    }
  }

  function enterGlances() {
    const visible = [];
    for (const entry of states.values()) {
      const status = entry.item.revocationStatus || "unchecked";
      if (status === "revoked" || status === "suspended") {
        setStage(entry, "refused", `status:${status}`);
        continue;
      }
      if (entry.stage === "scan") setStage(entry, "glance");
      visible.push({
        id: entry.id,
        glance: entry.item.glanceO16 || entry.item.glance,
        codeSource: entry.item.codeSource || "place",
        distance: entry.item.distance ?? Number.POSITIVE_INFINITY,
        discoveryOrder: entry.discoveryOrder,
      });
    }
    return sortGlancesLocally(visible);
  }

  function selectCard(id) {
    const entry = states.get(id);
    if (!entry) return { ok: false, reasonCode: REASON_GLANCE_INVALID, detail: `unknown extension ${id}` };
    if (entry.stage === "refused") {
      return { ok: false, reasonCode: `um:reason:status:${entry.item.revocationStatus || "revoked"}`, detail: "extension withdrawn" };
    }
    setStage(entry, "card");
    const codeSource = entry.item.codeSource || "place";
    if (codeSource === "maker" && !entry.makerFetchApproved) {
      return {
        ok: true,
        stage: "card",
        requiresMakerPrompt: true,
        promptKind: "tells-the-maker",
        reasonCode: REASON_MAKER_FETCH_NEEDS_PROMPT,
        promptText: "This extension isn't stored by this place. Opening it will ask the maker.",
      };
    }
    return {
      ok: true,
      stage: "card",
      requiresMakerPrompt: false,
      codeSource,
    };
  }

  function approveMakerFetch(id, allow) {
    const entry = states.get(id);
    if (!entry) return { ok: false, detail: `unknown extension ${id}` };
    if (!allow) {
      setStage(entry, "glance", "maker-fetch-declined");
      return { ok: false, stage: "glance", detail: "visitor declined maker fetch" };
    }
    entry.makerFetchApproved = true;
    return { ok: true, stage: entry.stage, makerFetchApproved: true };
  }

  function engage(id, { decisions = [], preset = "once", telemetryCount = 0 } = {}) {
    const entry = states.get(id);
    if (!entry) return { ok: false, reasonCode: REASON_GLANCE_INVALID, detail: `unknown extension ${id}` };
    if (entry.stage !== "card" && entry.stage !== "engage") {
      return { ok: false, reasonCode: REASON_PRE_ENGAGE_LEAK, detail: `cannot engage directly from stage ${entry.stage}; must pass through card` };
    }
    if ((entry.item.codeSource || "place") === "maker" && !entry.makerFetchApproved) {
      return { ok: false, reasonCode: REASON_MAKER_FETCH_NEEDS_PROMPT, detail: "maker code fetch requires user confirmation before engage" };
    }
    if (telemetryCount > 0) {
      telemetryEmissions += telemetryCount;
      return { ok: false, reasonCode: REASON_PRE_ENGAGE_LEAK, detail: "telemetry emission is prohibited in Quiet Discovery" };
    }

    const granted = [];
    for (const d of decisions) {
      const cap = d.capability;
      const decision = d.decision || "ask";
      if (decision === "deny") continue;
      if (sharingStore && entry.item.placementKey) {
        const stored = sharingStore.setDecision({
          worldUrl,
          placementKey: entry.item.placementKey,
          capability: cap,
          purpose: d.purpose || "operation",
          decision: d.persist ? decision : "ask",
          preset,
          now: now(),
        });
        if (!stored.ok) {
          return { ok: false, reasonCode: stored.reasonCode, detail: stored.detail };
        }
      }
      if (decision === "share" || decision === "ask") {
        if (d.allowThisSession !== false) granted.push(cap);
      }
    }

    entry.activeGrants = granted;
    setStage(entry, "engage");
    return {
      ok: true,
      stage: "engage",
      granted,
      telemetryEmissions,
      networkLog: [...networkLog],
    };
  }

  function enterPay(id, { userConfirmed = false } = {}) {
    const entry = states.get(id);
    if (!entry) return { ok: false, detail: `unknown extension ${id}` };
    if (entry.stage !== "engage") {
      return { ok: false, reasonCode: REASON_PRE_ENGAGE_LEAK, detail: `cannot enter pay from stage ${entry.stage}; must engage first` };
    }
    if (!userConfirmed) {
      return { ok: false, reasonCode: REASON_PRE_ENGAGE_LEAK, detail: "pay transition requires explicit user confirmation" };
    }
    setStage(entry, "pay");
    return { ok: true, stage: "pay" };
  }

  function withdraw(id) {
    const targets = id ? [states.get(id)].filter(Boolean) : [...states.values()];
    for (const entry of targets) {
      entry.activeGrants = [];
      entry.aborted = true;
      setStage(entry, "stopped", "withdrawn");
    }
    return {
      ok: true,
      stoppedCount: targets.length,
      disclaimer: "Extensions that received data before withdrawal may still hold copies.",
    };
  }

  return {
    placeOrigin,
    enterGlances,
    selectCard,
    approveMakerFetch,
    engage,
    enterPay,
    withdraw,
    stateOf(id) {
      const e = states.get(id);
      return e ? { id: e.id, stage: e.stage, activeGrants: [...e.activeGrants], aborted: e.aborted } : null;
    },
    telemetryCount: () => telemetryEmissions,
  };
}

export default {
  ADVANCE_FETCH_CAP_BYTES,
  QD_STAGES,
  O16_GLANCE_KEYS,
  QD1_GLANCE_KEYS,
  PAID_RANK_KEYS,
  validateGlanceO16,
  normalizeGlanceForHost,
  checkWireTypeDiscipline,
  scanGrantTrailProjection,
  auditEphemeralFirstContact,
  sortGlancesLocally,
  resolveAdvanceManifest,
  advancePrefetchCopies,
  createQuietDiscoverySession,
};
