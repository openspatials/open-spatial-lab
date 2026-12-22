/**
 * Universal Manifest v0.7 Signed Bulk Revocation & Quiet Status Runtime (`umstatus`).
 *
 * Isomorphic ES module (browser + Node) with zero external network literals and
 * zero Node-only built-ins. Enforces:
 * - Manifest-level `um:statusAuthority` binding (Base §1.6.2, EXT-OPT §O2.8.1)
 * - Cryptographically signed `um:stapled-status:v1` carriers (EXT-OPT §O2.8.2)
 * - Cryptographically signed `um:status-list:v1` (`2bit-status-b64u` & `place-entries-v1`)
 * - Venue-only vs status-authority trust boundary & optional `venueOverlayList` (EXT-OPT §O2.8.3)
 * - Freshness windows (`issuedAt <= now + skew`, `now < validUntil`, ISO-8601 `policyWindow`)
 * - Pre-engagement zero single-item `statusRef` fetch prohibition (EXT-OPT §O2.8.4)
 */

import {
  base64ToBytes,
  base64UrlToBytes,
  bytesToBase64,
  bytesToBase64Url,
  canonicalizeJcsV06,
  facetScopedStatusV07,
  profileSignatureVerifiesV06,
  quietStatusDecisionV07,
  signEd25519Raw,
  verifyEd25519V05,
  signEs256Raw,
  signMlDsa65Pure,
  stapledStatusShapeErrorV07,
  statusListShapeErrorV07,
  venueListVerdictV07,
} from "./universal-manifest.mjs";

export const REASON_STATUS_ACTIVE = null;
export const REASON_STATUS_REVOKED = "um:reason:status:revoked";
export const REASON_STATUS_SUSPENDED = "um:reason:status:suspended";
export const REASON_STATUS_BINDING_MISMATCH = "um:reason:status:binding-mismatch";
export const REASON_STATUS_CARRIER_INVALID = "um:reason:status:carrier-invalid";
export const REASON_STATUS_STALE = "um:reason:status:stale";
export const REASON_STATUS_QUIET_SINGLE_FETCH_PROHIBITED = "um:reason:status:quiet-single-fetch-prohibited";
export const REASON_STATUS_QUIET_DEFERRED = "um:reason:status:quiet-deferred";
export const REASON_STRUCTURE_MALFORMED = "um:reason:structure:malformed";

export const VALID_PLACE_CAPACITIES = Object.freeze(new Set([64, 256, 1024, 4096]));
export const MIN_BITSTRING_ENTRIES = 512;
export const MAX_BITSTRING_ENTRIES = 2097152;
export const STAPLED_SIGNING_PREFIX = "um:stapled-status:v1\n";
export const STATUS_LIST_SIGNING_PREFIX = "um:status-list:v1\n";
export const VALID_CARRIER_REVOCATION_STATUSES = Object.freeze(new Set(["active", "revoked", "suspended"]));

const RE_ISO_UTC_WHOLE_SECONDS =
  /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/;
const RE_ISO_DURATION =
  /^P(?=\d|T\d)(?:(\d+)D)?(?:T(?=\d)(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?)?$/;
const RE_IDX_CURSOR = /^idx:(0|[1-9][0-9]*)$/;

const TEXT_ENCODER = new TextEncoder();

// DER prefixes from SPKI wrappers matching universal-manifest.mjs constants
const ED25519_SPKI_PREFIX = Uint8Array.from([0x30, 0x2a, 0x30, 0x05, 0x06, 0x03, 0x2b, 0x65, 0x70, 0x03, 0x21, 0x00]);
const ED25519_PKCS8_PREFIX = Uint8Array.from([
  0x30, 0x2e, 0x02, 0x01, 0x00, 0x30, 0x05, 0x06, 0x03, 0x2b, 0x65, 0x70, 0x04, 0x22, 0x04, 0x20,
]);
const P256_SPKI_PREFIX = Uint8Array.from([
  0x30, 0x59, 0x30, 0x13, 0x06, 0x07, 0x2a, 0x86, 0x48, 0xce, 0x3d, 0x02, 0x01, 0x06, 0x08, 0x2a,
  0x86, 0x48, 0xce, 0x3d, 0x03, 0x01, 0x07, 0x03, 0x42, 0x00,
]);
const P256_PKCS8_PREFIX = Uint8Array.from([
  0x30, 0x41, 0x02, 0x01, 0x00, 0x30, 0x13, 0x06, 0x07, 0x2a, 0x86, 0x48, 0xce, 0x3d, 0x02, 0x01,
  0x06, 0x08, 0x2a, 0x86, 0x48, 0xce, 0x3d, 0x03, 0x01, 0x07, 0x04, 0x27, 0x30, 0x25, 0x02, 0x01,
  0x01, 0x04, 0x20,
]);
const ML_DSA_65_SPKI_PREFIX = Uint8Array.from([
  0x30, 0x82, 0x07, 0xb2, 0x30, 0x0b, 0x06, 0x09, 0x60, 0x86, 0x48, 0x01, 0x65, 0x03, 0x04, 0x03,
  0x12, 0x03, 0x82, 0x07, 0xa1, 0x00,
]);

function isPlainObject(v) {
  return Boolean(v) && typeof v === "object" && !Array.isArray(v);
}

function bytesEqualPrefix(bytes, prefix) {
  if (!(bytes instanceof Uint8Array) || bytes.length < prefix.length) return false;
  for (let i = 0; i < prefix.length; i += 1) {
    if (bytes[i] !== prefix[i]) return false;
  }
  return true;
}

function decodeBase64Flexible(str) {
  if (typeof str !== "string" || !str) return null;
  try {
    if (/[-_]/.test(str) && !/[+/=]/.test(str)) {
      return base64UrlToBytes(str);
    }
    if (/[+/=]/.test(str)) {
      return base64ToBytes(str);
    }
    return base64UrlToBytes(str);
  } catch {
    return null;
  }
}

function concatPrefixAndJcs(prefix, objWithoutSig) {
  const canonical = canonicalizeJcsV06(objWithoutSig);
  const p = TEXT_ENCODER.encode(prefix);
  const body = TEXT_ENCODER.encode(canonical);
  const out = new Uint8Array(p.length + body.length);
  out.set(p, 0);
  out.set(body, p.length);
  return out;
}

function stripSignature(carrier) {
  const clone = {};
  for (const [k, v] of Object.entries(carrier)) {
    if (k !== "signature") clone[k] = v;
  }
  return clone;
}

function signatureAlgorithm(sig) {
  return sig?.algorithm ?? sig?.alg ?? null;
}

function signatureValueB64u(sig) {
  return sig?.valueB64u ?? sig?.value ?? null;
}

function resolveSpkiBytes(algorithm, spkiB64) {
  const raw = decodeBase64Flexible(spkiB64);
  if (!raw) return null;
  if (algorithm === "Ed25519") {
    if (raw.length === ED25519_SPKI_PREFIX.length + 32 && bytesEqualPrefix(raw, ED25519_SPKI_PREFIX)) {
      return raw;
    }
    if (raw.length === 32) {
      const spki = new Uint8Array(ED25519_SPKI_PREFIX.length + 32);
      spki.set(ED25519_SPKI_PREFIX, 0);
      spki.set(raw, ED25519_SPKI_PREFIX.length);
      return spki;
    }
    return null;
  }
  if (algorithm === "ES256") {
    if (raw.length === P256_SPKI_PREFIX.length + 65 && bytesEqualPrefix(raw, P256_SPKI_PREFIX)) {
      return raw;
    }
    if (raw.length === 65 && raw[0] === 0x04) {
      const spki = new Uint8Array(P256_SPKI_PREFIX.length + 65);
      spki.set(P256_SPKI_PREFIX, 0);
      spki.set(raw, P256_SPKI_PREFIX.length);
      return spki;
    }
    return null;
  }
  if (algorithm === "ML-DSA-65") {
    if (raw.length === ML_DSA_65_SPKI_PREFIX.length + 1952 && bytesEqualPrefix(raw, ML_DSA_65_SPKI_PREFIX)) {
      return raw;
    }
    if (raw.length === 1952) {
      const spki = new Uint8Array(ML_DSA_65_SPKI_PREFIX.length + 1952);
      spki.set(ML_DSA_65_SPKI_PREFIX, 0);
      spki.set(raw, ML_DSA_65_SPKI_PREFIX.length);
      return spki;
    }
    return null;
  }
  return null;
}

function resolveSigningKeyBytes(algorithm, keyB64OrBytes) {
  const raw = keyB64OrBytes instanceof Uint8Array ? keyB64OrBytes : decodeBase64Flexible(keyB64OrBytes);
  if (!raw) return null;
  if (algorithm === "Ed25519") {
    if (raw.length === 32) return raw;
    if (raw.length === ED25519_PKCS8_PREFIX.length + 32 && bytesEqualPrefix(raw, ED25519_PKCS8_PREFIX)) {
      return raw.slice(ED25519_PKCS8_PREFIX.length);
    }
    return null;
  }
  if (algorithm === "ES256") {
    if (raw.length === 32) return raw;
    if (raw.length === P256_PKCS8_PREFIX.length + 32 && bytesEqualPrefix(raw, P256_PKCS8_PREFIX)) {
      return raw.slice(P256_PKCS8_PREFIX.length);
    }
    return null;
  }
  if (algorithm === "ML-DSA-65") {
    return raw;
  }
  return null;
}

const SIGN_VERIFY_TABLE = Object.freeze({
  Ed25519: Object.freeze({
    sign: (payload, priv) => signEd25519Raw(payload, priv),
    verify: (payload, sigBytes, spkiBytes) => verifyEd25519V05(spkiBytes, payload, sigBytes),
  }),
  ES256: Object.freeze({
    sign: (payload, priv) => signEs256Raw(payload, priv),
    verify: (payload, sigBytes, spkiBytes) => profileSignatureVerifiesV06("ES256", bytesToBase64(spkiBytes), payload, bytesToBase64Url(sigBytes)),
  }),
  "ML-DSA-65": Object.freeze({
    sign: (payload, priv) => signMlDsa65Pure(payload, priv),
    verify: (payload, sigBytes, spkiBytes) => profileSignatureVerifiesV06("ML-DSA-65", bytesToBase64(spkiBytes), payload, bytesToBase64Url(sigBytes)),
  }),
});

export function verifyCarrierSignatureBytes(payloadBytes, algorithm, spkiB64, sigValueB64) {
  const handler = SIGN_VERIFY_TABLE[algorithm];
  if (!handler || typeof sigValueB64 !== "string" || !sigValueB64) return false;
  const spkiBytes = resolveSpkiBytes(algorithm, spkiB64);
  const sigBytes = decodeBase64Flexible(sigValueB64);
  if (!spkiBytes || !sigBytes) return false;
  try {
    return Boolean(handler.verify(payloadBytes, sigBytes, spkiBytes));
  } catch {
    return false;
  }
}

export function signCarrierPayloadBytes(payloadBytes, algorithm, privateKeyB64OrBytes) {
  const handler = SIGN_VERIFY_TABLE[algorithm];
  if (!handler) throw new Error(`Unsupported status carrier signature algorithm: ${String(algorithm)}`);
  const privBytes = resolveSigningKeyBytes(algorithm, privateKeyB64OrBytes);
  if (!privBytes) throw new Error(`Invalid private key for status carrier algorithm ${algorithm}`);
  const sigBytes = handler.sign(payloadBytes, privBytes);
  return bytesToBase64Url(sigBytes);
}

/**
 * Parse normative v0.7 whole-second UTC timestamp (`YYYY-MM-DDTHH:MM:SSZ`) to UTC milliseconds.
 * Rejects fractional seconds, non-Z timezone offsets, timezone-naive strings, and invalid calendar dates.
 */
export function parseUtcWholeSecondsMs(iso) {
  if (typeof iso !== "string" || !RE_ISO_UTC_WHOLE_SECONDS.test(iso)) return null;
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return null;
  if (`${new Date(ms).toISOString().slice(0, 19)}Z` !== iso) return null;
  return ms;
}

export function normalizeNowMs(now = Date.now()) {
  if (typeof now === "number" && Number.isFinite(now)) return now;
  if (now instanceof Date && Number.isFinite(now.getTime())) return now.getTime();
  if (typeof now === "string") {
    const parsed = parseUtcWholeSecondsMs(now);
    if (parsed !== null) return parsed;
  }
  return Date.now();
}

/**
 * Parse subset of ISO-8601 duration strings (e.g. PT30M, PT6H, P1D, P1DT12H).
 * Returns positive finite seconds or null if malformed / non-positive.
 */
export function parseIsoDurationSeconds(duration) {
  if (typeof duration !== "string" || !duration || duration === "P" || duration === "PT") return null;
  const m = RE_ISO_DURATION.exec(duration);
  if (!m) return null;
  if (!m[1] && !m[2] && !m[3] && !m[4]) return null;
  const days = m[1] ? Number.parseInt(m[1], 10) : 0;
  const hours = m[2] ? Number.parseInt(m[2], 10) : 0;
  const minutes = m[3] ? Number.parseInt(m[3], 10) : 0;
  const seconds = m[4] ? Number.parseInt(m[4], 10) : 0;
  const total = days * 86400 + hours * 3600 + minutes * 60 + seconds;
  return total > 0 && Number.isFinite(total) ? total : null;
}

/**
 * Resolve effective policy window ceiling in seconds:
 * min of carrier `policyWindow` and relying `policyWindow` when both valid.
 */
export function resolveEffectivePolicyWindowSeconds(carrierPolicyWindow, relyingPolicyWindow) {
  let carrierSec = null;
  if (carrierPolicyWindow !== undefined && carrierPolicyWindow !== null) {
    carrierSec = parseIsoDurationSeconds(carrierPolicyWindow);
    if (carrierSec === null) return { ok: false, seconds: null, detail: "malformed carrier policyWindow duration" };
  }
  let relyingSec = null;
  if (relyingPolicyWindow !== undefined && relyingPolicyWindow !== null) {
    relyingSec = parseIsoDurationSeconds(relyingPolicyWindow);
    if (relyingSec === null) return { ok: false, seconds: null, detail: "malformed relying policyWindow duration" };
  }
  const effective =
    carrierSec !== null && relyingSec !== null
      ? Math.min(carrierSec, relyingSec)
      : (carrierSec ?? relyingSec);
  return { ok: true, seconds: effective, detail: null };
}

/**
 * Validate freshness of a signed status carrier (`issuedAt`, `validUntil`, `policyWindow`).
 */
export function checkCarrierFreshness(carrier, nowMs, skewSeconds = 60, relyingPolicyWindow = null) {
  const issuedMs = parseUtcWholeSecondsMs(carrier.issuedAt);
  const validUntilMs = parseUtcWholeSecondsMs(carrier.validUntil);
  if (issuedMs === null || validUntilMs === null) {
    return { ok: false, reasonCode: REASON_STRUCTURE_MALFORMED, detail: "missing or invalid issuedAt/validUntil timestamp" };
  }
  if (validUntilMs <= issuedMs) {
    return { ok: false, reasonCode: REASON_STRUCTURE_MALFORMED, detail: "validUntil must be strictly greater than issuedAt" };
  }
  const pw = resolveEffectivePolicyWindowSeconds(carrier.policyWindow, relyingPolicyWindow);
  if (!pw.ok) {
    return { ok: false, reasonCode: REASON_STRUCTURE_MALFORMED, detail: pw.detail };
  }
  const skewMs = (Number.isFinite(skewSeconds) && skewSeconds >= 0 ? skewSeconds : 60) * 1000;
  if (issuedMs > nowMs + skewMs) {
    return { ok: false, reasonCode: REASON_STATUS_STALE, detail: "carrier issuedAt exceeds allowed clock skew" };
  }
  if (nowMs >= validUntilMs) {
    return { ok: false, reasonCode: REASON_STATUS_STALE, detail: "carrier validUntil expired (now >= validUntil)" };
  }
  if (pw.seconds !== null && nowMs - issuedMs > pw.seconds * 1000) {
    return {
      ok: false,
      reasonCode: REASON_STATUS_STALE,
      detail: `carrier age exceeds effective policyWindow (${pw.seconds}s)`,
    };
  }
  return { ok: true, reasonCode: null, detail: null };
}

/**
 * Verify byte-order UTF-8 strictly ascending uniqueness of `place-entries-v1` manifestIds.
 */
export function compareUtf8Bytes(a, b) {
  const ab = TEXT_ENCODER.encode(a);
  const bb = TEXT_ENCODER.encode(b);
  const len = Math.min(ab.length, bb.length);
  for (let i = 0; i < len; i += 1) {
    if (ab[i] !== bb[i]) return ab[i] < bb[i] ? -1 : 1;
  }
  if (ab.length === bb.length) return 0;
  return ab.length < bb.length ? -1 : 1;
}

export function validatePlaceEntriesList(entries, capacity) {
  if (!VALID_PLACE_CAPACITIES.has(capacity) || !Array.isArray(entries)) {
    return { ok: false, detail: "invalid place-entries-v1 capacity or entries array" };
  }
  if (entries.length > capacity) {
    return { ok: false, detail: `place-entries-v1 entries (${entries.length}) exceed capacity (${capacity})` };
  }
  let prev = null;
  for (let i = 0; i < entries.length; i += 1) {
    const item = entries[i];
    if (!isPlainObject(item) || typeof item.manifestId !== "string" || !item.manifestId) {
      return { ok: false, detail: `place-entries-v1 entry[${i}] missing valid manifestId` };
    }
    if (!VALID_CARRIER_REVOCATION_STATUSES.has(item.status)) {
      return { ok: false, detail: `place-entries-v1 entry[${i}] invalid status ${String(item.status)}` };
    }
    if (prev !== null && compareUtf8Bytes(prev, item.manifestId) >= 0) {
      return { ok: false, detail: "place-entries-v1 entries must be strictly ascending UTF-8 without duplicates" };
    }
    prev = item.manifestId;
  }
  return { ok: true, detail: null };
}

/**
 * Encode index->status map into MSB-first 2-bit status bitstring (`base64url`).
 * Slot codes: 00 = active, 01 = revoked, 10 = suspended, 11 = reserved/malformed.
 */
export function encode2BitStatusBitstring(statusByIndex = new Map(), entryCount = MIN_BITSTRING_ENTRIES) {
  if (
    !Number.isInteger(entryCount) ||
    entryCount < MIN_BITSTRING_ENTRIES ||
    entryCount > MAX_BITSTRING_ENTRIES ||
    entryCount % 4 !== 0
  ) {
    throw new Error(`Invalid bitstring entryCount: ${String(entryCount)}`);
  }
  const bytes = new Uint8Array(entryCount / 4);
  const pairs = statusByIndex instanceof Map ? statusByIndex.entries() : Object.entries(statusByIndex || {});
  for (const [rawIdx, rawStatus] of pairs) {
    const idx = Number(rawIdx);
    if (!Number.isInteger(idx) || idx < 0 || idx >= entryCount) {
      throw new Error(`Bitstring index out of range: ${String(rawIdx)}`);
    }
    let code = 0b00;
    if (rawStatus === "active" || rawStatus === 0) code = 0b00;
    else if (rawStatus === "revoked" || rawStatus === 1) code = 0b01;
    else if (rawStatus === "suspended" || rawStatus === 2) code = 0b10;
    else if (rawStatus === "reserved" || rawStatus === 3) code = 0b11;
    else throw new Error(`Unsupported bitstring status ${String(rawStatus)}`);
    const byteIndex = Math.floor(idx / 4);
    const shift = 6 - 2 * (idx % 4);
    bytes[byteIndex] = (bytes[byteIndex] & ~(0b11 << shift)) | ((code & 0b11) << shift);
  }
  return bytesToBase64Url(bytes);
}

/**
 * Decode a single `idx:<n>` slot from `2bit-status-b64u`.
 */
export function decode2BitStatusCode(bitstringB64u, entryCount, cursorOrIdx) {
  if (
    !Number.isInteger(entryCount) ||
    entryCount < MIN_BITSTRING_ENTRIES ||
    entryCount > MAX_BITSTRING_ENTRIES ||
    entryCount % 4 !== 0 ||
    typeof bitstringB64u !== "string"
  ) {
    return { ok: false, code: null, revocationStatus: "unchecked", reasonCode: REASON_STRUCTURE_MALFORMED, detail: "invalid bitstring entryCount or encoding" };
  }
  let idx;
  if (typeof cursorOrIdx === "number" && Number.isInteger(cursorOrIdx) && cursorOrIdx >= 0) {
    idx = cursorOrIdx;
  } else {
    const m = RE_IDX_CURSOR.exec(String(cursorOrIdx || ""));
    if (!m) {
      return { ok: false, code: null, revocationStatus: "unchecked", reasonCode: REASON_STRUCTURE_MALFORMED, detail: "invalid revocationCursor syntax" };
    }
    idx = Number.parseInt(m[1], 10);
  }
  if (idx >= entryCount) {
    return { ok: false, code: null, revocationStatus: "unchecked", reasonCode: REASON_STRUCTURE_MALFORMED, detail: "revocationCursor out of bitstring bounds" };
  }
  const raw = decodeBase64Flexible(bitstringB64u);
  if (!raw || raw.length !== entryCount / 4) {
    return { ok: false, code: null, revocationStatus: "unchecked", reasonCode: REASON_STRUCTURE_MALFORMED, detail: "bitstring byte length mismatch" };
  }
  const code = (raw[Math.floor(idx / 4)] >> (6 - 2 * (idx % 4))) & 0b11;
  if (code === 0b00) return { ok: true, code, revocationStatus: "active", reasonCode: null, detail: `idx:${idx} active` };
  if (code === 0b01) return { ok: false, code, revocationStatus: "revoked", reasonCode: REASON_STATUS_REVOKED, detail: `idx:${idx} revoked` };
  if (code === 0b10) return { ok: false, code, revocationStatus: "suspended", reasonCode: REASON_STATUS_SUSPENDED, detail: `idx:${idx} suspended` };
  return { ok: false, code, revocationStatus: "unchecked", reasonCode: REASON_STRUCTURE_MALFORMED, detail: `idx:${idx} reserved 11 bits` };
}

/**
 * Create and cryptographically sign a `um:stapled-status:v1` carrier.
 */
export function signStapledStatusCarrier(fields, signer) {
  const {
    manifestId,
    facetId,
    authorityTarget,
    revocationCursor,
    issuedAt,
    validUntil,
    policyWindow,
    revocationStatus,
    status,
    statusField = "status",
    includeCanonicalization = true,
    includeKeyId = false,
  } = fields || {};
  const resolved = status ?? revocationStatus ?? "active";
  const body = {
    statusType: "um:stapled-status",
    statusVersion: 1,
    manifestId,
    ...(facetId !== undefined ? { facetId } : {}),
    authorityTarget,
    ...(revocationCursor !== undefined ? { revocationCursor } : {}),
    issuedAt,
    validUntil,
    ...(policyWindow !== undefined ? { policyWindow } : {}),
    ...(statusField === "status" ? { status: resolved } : { revocationStatus: resolved }),
  };
  const payload = concatPrefixAndJcs(STAPLED_SIGNING_PREFIX, body);
  const alg = signer?.algorithm || "Ed25519";
  const value = signCarrierPayloadBytes(payload, alg, signer?.privateKeyB64 ?? signer?.privateKeyBytes);
  return {
    ...body,
    signature: {
      ...(includeCanonicalization ? { canonicalization: "JCS-RFC8785" } : {}),
      algorithm: alg,
      ...(includeKeyId && signer?.keyId ? { keyId: signer.keyId } : {}),
      value,
    },
  };
}

/**
 * Create and cryptographically sign a `um:status-list:v1` carrier.
 */
export function signStatusListCarrier(fields, signer) {
  const {
    listId,
    authorityTarget,
    encoding = "2bit-status-b64u",
    authorityRole,
    placeOrigin,
    padding,
    issuedAt,
    validUntil,
    policyWindow,
    entryCount,
    bitstringB64u,
    capacity,
    entries,
    includeCanonicalization = true,
    includeKeyId = false,
  } = fields || {};
  const body = {
    statusType: "um:status-list",
    statusVersion: 1,
    listId,
    ...(authorityTarget !== undefined ? { authorityTarget } : {}),
    ...(authorityRole !== undefined ? { authorityRole } : {}),
    encoding,
    issuedAt,
    validUntil,
    ...(policyWindow !== undefined ? { policyWindow } : {}),
  };
  if (encoding === "2bit-status-b64u") {
    body.entryCount = entryCount ?? MIN_BITSTRING_ENTRIES;
    body.bitstringB64u = bitstringB64u ?? encode2BitStatusBitstring(new Map(), body.entryCount);
  } else if (encoding === "place-entries-v1") {
    if (placeOrigin !== undefined) body.placeOrigin = placeOrigin;
    body.capacity = capacity ?? 64;
    const sorted = Array.isArray(entries)
      ? [...entries].sort((a, b) => compareUtf8Bytes(String(a.manifestId || ""), String(b.manifestId || "")))
      : [];
    const check = validatePlaceEntriesList(sorted, body.capacity);
    if (!check.ok) throw new Error(check.detail);
    body.entries = sorted;
    if (padding !== undefined) body.padding = padding;
  } else {
    throw new Error(`Unsupported status-list encoding: ${String(encoding)}`);
  }
  const payload = concatPrefixAndJcs(STATUS_LIST_SIGNING_PREFIX, body);
  const alg = signer?.algorithm || "Ed25519";
  const value = signCarrierPayloadBytes(payload, alg, signer?.privateKeyB64 ?? signer?.privateKeyBytes);
  return {
    ...body,
    signature: {
      ...(includeCanonicalization ? { canonicalization: "JCS-RFC8785" } : {}),
      algorithm: alg,
      ...(includeKeyId && signer?.keyId ? { keyId: signer.keyId } : {}),
      value,
    },
  };
}

/**
 * Check manifest-level `um:statusAuthority` pointer, HTTPS target, signature binding,
 * and transitional facet / v0.6 entity `statusRef` binding consistency.
 */
export function checkStatusAuthorityBinding(manifest) {
  if (!isPlainObject(manifest)) {
    return { ok: false, authority: null, statusAuthority: null, reasonCode: REASON_STATUS_BINDING_MISMATCH, detail: "manifest must be an object" };
  }
  const pointers = Array.isArray(manifest.pointers) ? manifest.pointers : [];
  const statusAuths = pointers.filter((p) => isPlainObject(p) && p["@type"] === "um:statusAuthority" && !p.facetRef);
  if (statusAuths.length > 1) {
    return {
      ok: false,
      authority: null,
      statusAuthority: null,
      reasonCode: REASON_STATUS_BINDING_MISMATCH,
      detail: "multiple manifest-level um:statusAuthority pointers are prohibited",
    };
  }
  const sa = statusAuths[0] || null;
  if (sa) {
    if (typeof sa.target !== "string" || !sa.target.startsWith("https://")) {
      return {
        ok: false,
        authority: sa,
        statusAuthority: sa,
        reasonCode: REASON_STATUS_BINDING_MISMATCH,
        detail: "um:statusAuthority.target must use https://",
      };
    }
    if (typeof sa.publicKeySpkiB64 !== "string" || !sa.publicKeySpkiB64) {
      return {
        ok: false,
        authority: sa,
        statusAuthority: sa,
        reasonCode: REASON_STATUS_BINDING_MISMATCH,
        detail: "um:statusAuthority missing publicKeySpkiB64",
      };
    }
  }

  const sig = isPlainObject(manifest.signature) ? manifest.signature : null;
  const specVersion = typeof manifest.specVersion === "string" ? manifest.specVersion : "";
  const isV07 = specVersion.startsWith("0.7") || manifest.manifestVersion === "0.7" || manifest.umVersion === "0.7" || sa !== null;
  const hasSigStatus = isPlainObject(sig) && (Object.hasOwn(sig, "statusRef") || Object.hasOwn(sig, "revocationCursor"));

  if (isV07 && hasSigStatus) {
    if (!sa) {
      return {
        ok: false,
        authority: null,
        statusAuthority: null,
        reasonCode: REASON_STATUS_BINDING_MISMATCH,
        detail: "wire 0.7 signature.statusRef/revocationCursor requires signed manifest-level um:statusAuthority pointer",
      };
    }
    if (Object.hasOwn(sig, "statusRef") && sig.statusRef !== sa.target) {
      return {
        ok: false,
        authority: sa,
        statusAuthority: sa,
        reasonCode: REASON_STATUS_BINDING_MISMATCH,
        detail: "signature.statusRef does not match um:statusAuthority.target",
      };
    }
    if (Object.hasOwn(sig, "revocationCursor") && sig.revocationCursor !== sa.revocationCursor) {
      return {
        ok: false,
        authority: sa,
        statusAuthority: sa,
        reasonCode: REASON_STATUS_BINDING_MISMATCH,
        detail: "signature.revocationCursor does not match um:statusAuthority.revocationCursor",
      };
    }
  }

  // Transitional facet entity.statusRef binding (QD4 + v0.7)
  const facets = Array.isArray(manifest.facets) ? manifest.facets : [];
  for (let i = 0; i < facets.length; i += 1) {
    const f = facets[i];
    const fRef = f?.entity?.statusRef;
    if (typeof fRef === "string" && fRef) {
      if (!sa || fRef !== sa.target) {
        return {
          ok: false,
          authority: sa,
          statusAuthority: sa,
          reasonCode: REASON_STATUS_BINDING_MISMATCH,
          detail: `facets[${i}].entity.statusRef disagrees with manifest um:statusAuthority`,
        };
      }
    }
  }

  // Transitional v0.6 root entity.statusRef vs signature.statusRef
  const rootEntityRef = manifest.entity?.statusRef;
  if (typeof rootEntityRef === "string" && rootEntityRef) {
    const expectedRef = sa?.target ?? sig?.statusRef;
    if (!expectedRef || rootEntityRef !== expectedRef) {
      return {
        ok: false,
        authority: sa,
        statusAuthority: sa,
        reasonCode: REASON_STATUS_BINDING_MISMATCH,
        detail: "entity.statusRef disagrees with signed status reference",
      };
    }
  }

  return { ok: true, authority: sa, statusAuthority: sa, reasonCode: null, detail: null };
}

/**
 * Cryptographically verify `um:stapled-status:v1` carrier.
 */
export function verifyStapledStatusCarrier(stapled, statusAuthority, manifestId, nowMs = Date.now(), skewSeconds = 60, options = {}) {
  if (!isPlainObject(stapled) || !isPlainObject(statusAuthority)) {
    return { ok: false, revocationStatus: "unchecked", reasonCode: REASON_STATUS_CARRIER_INVALID, detail: "missing stapled status or authority" };
  }
  if (stapled.statusType !== "um:stapled-status" || stapled.statusVersion !== 1) {
    return { ok: false, revocationStatus: "unchecked", reasonCode: REASON_STRUCTURE_MALFORMED, detail: "invalid stapled status type/version" };
  }
  if (stapled.authorityRole === "venue-only") {
    return { ok: false, revocationStatus: "unchecked", reasonCode: REASON_STATUS_CARRIER_INVALID, detail: "stapled status cannot carry authorityRole venue-only" };
  }
  if (stapled.manifestId !== manifestId) {
    return { ok: false, revocationStatus: "unchecked", reasonCode: REASON_STATUS_BINDING_MISMATCH, detail: "stapled manifestId mismatch" };
  }
  if (stapled.authorityTarget !== statusAuthority.target) {
    return { ok: false, revocationStatus: "unchecked", reasonCode: REASON_STATUS_BINDING_MISMATCH, detail: "stapled authorityTarget mismatch" };
  }
  if (
    Object.hasOwn(stapled, "revocationCursor") &&
    Object.hasOwn(statusAuthority, "revocationCursor") &&
    stapled.revocationCursor !== statusAuthority.revocationCursor
  ) {
    return { ok: false, revocationStatus: "unchecked", reasonCode: REASON_STATUS_BINDING_MISMATCH, detail: "stapled revocationCursor mismatch" };
  }

  const stSig = stapled.signature;
  const alg = signatureAlgorithm(stSig);
  const sigVal = signatureValueB64u(stSig);
  const authAlg = statusAuthority.algorithm || "Ed25519";
  if (
    !isPlainObject(stSig) ||
    !alg ||
    !sigVal ||
    alg !== authAlg ||
    (stSig.canonicalization !== undefined && stSig.canonicalization !== "JCS-RFC8785")
  ) {
    return { ok: false, revocationStatus: "unchecked", reasonCode: REASON_STATUS_CARRIER_INVALID, detail: "stapled signature missing, canonicalization invalid, or algorithm mismatch" };
  }

  const payload = concatPrefixAndJcs(STAPLED_SIGNING_PREFIX, stripSignature(stapled));
  if (!verifyCarrierSignatureBytes(payload, authAlg, statusAuthority.publicKeySpkiB64, sigVal)) {
    return { ok: false, revocationStatus: "unchecked", reasonCode: REASON_STATUS_CARRIER_INVALID, detail: "stapled signature invalid" };
  }

  const fresh = checkCarrierFreshness(stapled, normalizeNowMs(nowMs), skewSeconds, options.policyWindow);
  if (!fresh.ok) {
    return { ok: false, revocationStatus: "unchecked", reasonCode: fresh.reasonCode, detail: fresh.detail };
  }

  const rs = stapled.revocationStatus ?? stapled.status;
  if (!VALID_CARRIER_REVOCATION_STATUSES.has(rs)) {
    return { ok: false, revocationStatus: "unchecked", reasonCode: REASON_STRUCTURE_MALFORMED, detail: `invalid stapled revocationStatus ${String(rs)}` };
  }
  if (rs === "revoked") return { ok: false, revocationStatus: "revoked", reasonCode: REASON_STATUS_REVOKED, detail: "revoked by stapled status" };
  if (rs === "suspended") return { ok: false, revocationStatus: "suspended", reasonCode: REASON_STATUS_SUSPENDED, detail: "suspended by stapled status" };
  return { ok: true, revocationStatus: "active", reasonCode: null, detail: "active by stapled status" };
}

/**
 * Cryptographically verify `um:status-list:v1` carrier (`2bit-status-b64u` or `place-entries-v1`).
 */
export function verifyStatusListCarrier(statusList, statusAuthority, manifestId, nowMs = Date.now(), skewSeconds = 60, options = {}) {
  if (!isPlainObject(statusList)) {
    return { ok: false, revocationStatus: "unchecked", reasonCode: REASON_STATUS_CARRIER_INVALID, detail: "missing status list carrier" };
  }
  if (statusList.statusType !== "um:status-list" || statusList.statusVersion !== 1) {
    return { ok: false, revocationStatus: "unchecked", reasonCode: REASON_STRUCTURE_MALFORMED, detail: "invalid status list type/version" };
  }
  if (statusList.authorityTarget !== undefined && statusAuthority && statusList.authorityTarget !== statusAuthority.target && statusList.authorityRole !== "venue-only") {
    return { ok: false, revocationStatus: "unchecked", reasonCode: REASON_STATUS_BINDING_MISMATCH, detail: "status list authorityTarget mismatch" };
  }

  const slSig = statusList.signature;
  const alg = signatureAlgorithm(slSig);
  const sigVal = signatureValueB64u(slSig);
  if (
    !isPlainObject(slSig) ||
    !alg ||
    !sigVal ||
    (slSig.canonicalization !== undefined && slSig.canonicalization !== "JCS-RFC8785")
  ) {
    return { ok: false, revocationStatus: "unchecked", reasonCode: REASON_STATUS_CARRIER_INVALID, detail: "status list missing or malformed signature" };
  }

  const payload = concatPrefixAndJcs(STATUS_LIST_SIGNING_PREFIX, stripSignature(statusList));
  const declaredRole = statusList.authorityRole || "status-authority";

  const authMatchesSig =
    isPlainObject(statusAuthority) &&
    (statusAuthority.algorithm || "Ed25519") === alg &&
    verifyCarrierSignatureBytes(payload, alg, statusAuthority.publicKeySpkiB64, sigVal);

  const venueAuth =
    options.venueAuthority ||
    (isPlainObject(options.venueStatusKeys) && typeof statusList.placeOrigin === "string"
      ? options.venueStatusKeys[statusList.placeOrigin]
      : null);
  const venueMatchesSig =
    isPlainObject(venueAuth) &&
    (venueAuth.algorithm || "Ed25519") === alg &&
    verifyCarrierSignatureBytes(payload, alg, venueAuth.publicKeySpkiB64, sigVal);

  if (statusList.encoding === "2bit-status-b64u") {
    if (declaredRole === "venue-only") {
      return { ok: false, revocationStatus: "unchecked", reasonCode: REASON_STATUS_CARRIER_INVALID, detail: "2bit-status-b64u cannot declare authorityRole venue-only" };
    }
    if (!isPlainObject(statusAuthority)) {
      return { ok: false, revocationStatus: "unchecked", reasonCode: REASON_STATUS_CARRIER_INVALID, detail: "2bit-status-b64u requires statusAuthority" };
    }
    const expectedListTarget = statusAuthority.listId || statusAuthority.target;
    if (statusList.listId !== statusAuthority.target && statusList.listId !== expectedListTarget) {
      return { ok: false, revocationStatus: "unchecked", reasonCode: REASON_STATUS_BINDING_MISMATCH, detail: "2bit-status-b64u listId mismatch against um:statusAuthority" };
    }
    if (!authMatchesSig) {
      return { ok: false, revocationStatus: "unchecked", reasonCode: REASON_STATUS_CARRIER_INVALID, detail: "status list signature invalid" };
    }
    const fresh = checkCarrierFreshness(statusList, normalizeNowMs(nowMs), skewSeconds, options.policyWindow);
    if (!fresh.ok) {
      return { ok: false, revocationStatus: "unchecked", reasonCode: fresh.reasonCode, detail: fresh.detail };
    }
    return decode2BitStatusCode(statusList.bitstringB64u, statusList.entryCount, statusAuthority.revocationCursor || "");
  }

  if (statusList.encoding === "place-entries-v1") {
    const entryCheck = validatePlaceEntriesList(statusList.entries, statusList.capacity);
    if (!entryCheck.ok) {
      return { ok: false, revocationStatus: "unchecked", reasonCode: REASON_STRUCTURE_MALFORMED, detail: entryCheck.detail };
    }
    const authorityScoped =
      declaredRole !== "venue-only" &&
      isPlainObject(statusAuthority) &&
      (statusList.listId === statusAuthority.target || (statusAuthority.listId && statusList.listId === statusAuthority.listId)) &&
      authMatchesSig;

    if (!authorityScoped && !venueMatchesSig && !(declaredRole === "venue-only" && authMatchesSig)) {
      return { ok: false, revocationStatus: "unchecked", reasonCode: REASON_STATUS_CARRIER_INVALID, detail: "place-entries-v1 signature invalid" };
    }

    const fresh = checkCarrierFreshness(statusList, normalizeNowMs(nowMs), skewSeconds, options.policyWindow);
    if (!fresh.ok) {
      return { ok: false, revocationStatus: "unchecked", reasonCode: fresh.reasonCode, detail: fresh.detail };
    }

    const cursor = statusAuthority?.revocationCursor;
    const entry = statusList.entries.find(
      (e) => e.manifestId === manifestId || (cursor && e.revocationCursor && e.revocationCursor === cursor),
    );
    if (entry) {
      if (entry.status === "revoked") {
        return { ok: false, revocationStatus: "revoked", reasonCode: REASON_STATUS_REVOKED, detail: "revoked in place-entries-v1" };
      }
      if (entry.status === "suspended") {
        return { ok: false, revocationStatus: "suspended", reasonCode: REASON_STATUS_SUSPENDED, detail: "suspended in place-entries-v1" };
      }
      if (entry.status === "active" && authorityScoped) {
        return { ok: true, revocationStatus: "active", reasonCode: null, detail: "active in authority place-entries-v1" };
      }
      return {
        ok: true,
        revocationStatus: "unchecked",
        reasonCode: null,
        detail: "venue-only place-entries-v1 cannot upgrade status to active",
      };
    }

    if (authorityScoped) {
      return { ok: true, revocationStatus: "active", reasonCode: null, detail: "unlisted in authority place-entries-v1" };
    }
    return {
      ok: true,
      revocationStatus: "unchecked",
      reasonCode: null,
      detail: "unlisted in venue-only place-entries-v1 (remains unchecked)",
    };
  }

  return {
    ok: false,
    revocationStatus: "unchecked",
    reasonCode: REASON_STATUS_CARRIER_INVALID,
    detail: `unsupported status list encoding ${String(statusList.encoding)}`,
  };
}

/**
 * Verify and apply a venue-local `place-entries-v1` overlay list (can only tighten to revoked/suspended).
 */
export function applyVenueOverlay(baseResult, venueOverlayList, statusAuthority, manifestId, nowMs, skewSeconds = 60, options = {}) {
  if (!venueOverlayList) return baseResult;
  const overlayRes = verifyStatusListCarrier(venueOverlayList, statusAuthority, manifestId, nowMs, skewSeconds, {
    ...options,
    venueAuthority: options.venueAuthority || statusAuthority,
  });
  if (overlayRes.revocationStatus === "revoked" || overlayRes.revocationStatus === "suspended") {
    return overlayRes;
  }
  if (!overlayRes.ok && overlayRes.reasonCode && baseResult.ok) {
    return overlayRes;
  }
  return baseResult;
}

/**
 * Evaluate complete offline v0.7 quiet status resolution for a manifest & optional carriers.
 * Zero network fetches; rejects pre-engagement single-item fetch attempts.
 */
export function evaluateFacetScopedStatus({ manifest, now = Date.now(), revocationAware = true, statusCarriers = [] } = {}) {
  return facetScopedStatusV07({
    manifest,
    nowMs: normalizeNowMs(now),
    revocationAware,
    statusCarriers,
    jcs: canonicalizeJcsV06,
  });
}

export { quietStatusDecisionV07, facetScopedStatusV07, venueListVerdictV07, stapledStatusShapeErrorV07, statusListShapeErrorV07 };

export function evaluateQuietStatus({
  manifest,
  now = Date.now(),
  maxSkewSeconds = 60,
  policyWindow = null,
  stapledStatus = null,
  statusListSnapshot = null,
  venueOverlayList = null,
  legacyWithdrawnList = null,
  venueAuthority = null,
  venueStatusKeys = null,
  statusCarriers = null,
  engagementState = "pre-engagement",
  requireActiveStatus = false,
  preEngageStatusFetchAttempted = false,
} = {}) {
  const nowMs = normalizeNowMs(now);
  const warnings = [];
  const manifestId = manifest?.["@id"];

  if (engagementState === "pre-engagement" && preEngageStatusFetchAttempted) {
    return {
      ok: false,
      revocationStatus: "unchecked",
      reasonCode: REASON_STATUS_QUIET_SINGLE_FETCH_PROHIBITED,
      statusAuthorityConsistent: true,
      detail: "single-item statusRef fetch attempted during pre-engagement",
      warnings: [REASON_STATUS_QUIET_SINGLE_FETCH_PROHIBITED],
    };
  }

  const binding = checkStatusAuthorityBinding(manifest);
  if (!binding.ok) {
    return {
      ok: false,
      revocationStatus: "unchecked",
      reasonCode: binding.reasonCode,
      statusAuthorityConsistent: false,
      detail: binding.detail,
      warnings: [binding.reasonCode],
    };
  }

  const sa = binding.statusAuthority;
  const hasAnyStatusContext = Boolean(
    sa || stapledStatus || statusListSnapshot || venueOverlayList || legacyWithdrawnList || manifest?.signature?.statusRef,
  );
  if (!hasAnyStatusContext) {
    const ok = !requireActiveStatus;
    return {
      ok,
      revocationStatus: "unchecked",
      reasonCode: ok ? null : REASON_STATUS_QUIET_SINGLE_FETCH_PROHIBITED,
      statusAuthorityConsistent: true,
      detail: ok ? "no status authority declared" : "requireActiveStatus failed without status carrier",
      warnings: ok ? [] : [REASON_STATUS_QUIET_SINGLE_FETCH_PROHIBITED],
    };
  }

  let resolved = null;
  if (stapledStatus) {
    if (!sa) {
      resolved = { ok: false, revocationStatus: "unchecked", reasonCode: REASON_STATUS_BINDING_MISMATCH, detail: "stapledStatus supplied without um:statusAuthority" };
    } else {
      resolved = verifyStapledStatusCarrier(stapledStatus, sa, manifestId, nowMs, maxSkewSeconds, { policyWindow });
    }
  } else if (statusListSnapshot) {
    resolved = verifyStatusListCarrier(statusListSnapshot, sa, manifestId, nowMs, maxSkewSeconds, { policyWindow, venueAuthority, venueStatusKeys });
  } else if (isPlainObject(legacyWithdrawnList) && Array.isArray(legacyWithdrawnList.entries)) {
    const match = legacyWithdrawnList.entries.find((e) => isPlainObject(e) && (e["@id"] === manifestId || e.manifestId === manifestId));
    if (match && match.status === "revoked") {
      resolved = { ok: false, revocationStatus: "revoked", reasonCode: REASON_STATUS_REVOKED, detail: "revoked by osl:legacy-withdrawn-list" };
    } else if (match && match.status === "suspended") {
      resolved = { ok: false, revocationStatus: "suspended", reasonCode: REASON_STATUS_SUSPENDED, detail: "suspended by osl:legacy-withdrawn-list" };
    } else {
      resolved = { ok: true, revocationStatus: "unchecked", reasonCode: null, detail: "unlisted in osl:legacy-withdrawn-list (remains unchecked)" };
    }
  } else if (engagementState === "pre-engagement") {
    resolved = {
      ok: !requireActiveStatus,
      revocationStatus: "unchecked",
      reasonCode: requireActiveStatus ? REASON_STATUS_QUIET_SINGLE_FETCH_PROHIBITED : REASON_STATUS_QUIET_DEFERRED,
      detail: requireActiveStatus
        ? "pre-engagement single-fetch to statusRef is prohibited when no stapled/list status is available"
        : "status verification deferred during pre-engagement (0 fetches)",
    };
  } else {
    resolved = {
      ok: !requireActiveStatus,
      revocationStatus: "unchecked",
      reasonCode: requireActiveStatus ? REASON_STATUS_CARRIER_INVALID : null,
      detail: "no status carrier supplied post-engagement",
    };
  }

  resolved = applyVenueOverlay(resolved, venueOverlayList, sa, manifestId, nowMs, maxSkewSeconds, { policyWindow, venueAuthority, venueStatusKeys });
  const facetScoped = Array.isArray(statusCarriers) && statusCarriers.length > 0
    ? evaluateFacetScopedStatus({ manifest, now: nowMs, revocationAware: true, statusCarriers })
    : null;

  if (requireActiveStatus && resolved.revocationStatus !== "active") {
    const code = resolved.reasonCode || REASON_STATUS_CARRIER_INVALID;
    warnings.push(code);
    return {
      ok: false,
      revocationStatus: resolved.revocationStatus,
      reasonCode: code,
      statusAuthorityConsistent: true,
      detail: resolved.detail || `requireActiveStatus denied (${resolved.revocationStatus})`,
      warnings,
    };
  }

  if (resolved.reasonCode) warnings.push(resolved.reasonCode);
  return {
    ok: Boolean(resolved.ok),
    revocationStatus: resolved.revocationStatus,
    reasonCode: resolved.reasonCode || null,
    statusAuthorityConsistent: true,
    detail: resolved.detail,
    warnings,
    ...(facetScoped ? { facetStatuses: Object.fromEntries(facetScoped.statuses), facetWarnings: facetScoped.warnings } : {}),
  };
}

/**
 * Audit recorded network fetch events for EXT-OPT §O2.8.4 quiet discovery hygiene:
 * - Zero `single-item-statusref` fetches before engagement
 * - Bulk status-list fetches must be GET, credentials "omit", zero query/hash, on placeOrigin pre-engage
 */
export function auditStatusNetworkTrace(events = [], { placeOrigin = "", engagementState = "pre-engagement" } = {}) {
  const violations = [];
  if (!Array.isArray(events)) {
    return { ok: false, violations: [{ code: REASON_STRUCTURE_MALFORMED, detail: "trace events must be an array" }] };
  }
  for (let i = 0; i < events.length; i += 1) {
    const ev = events[i];
    if (!isPlainObject(ev)) continue;
    const phase = ev.phase || engagementState;
    const kind = String(ev.kind || "");
    const urlStr = typeof ev.url === "string" ? ev.url : "";
    let parsedUrl = null;
    if (urlStr) {
      try {
        parsedUrl = new URL(urlStr);
      } catch {
        violations.push({ index: i, code: REASON_STRUCTURE_MALFORMED, detail: `invalid URL in trace event[${i}]` });
        continue;
      }
    }

    if (kind === "single-item-statusref" && phase === "pre-engagement") {
      violations.push({
        index: i,
        code: REASON_STATUS_QUIET_SINGLE_FETCH_PROHIBITED,
        detail: "single-item statusRef fetch prohibited before engagement",
      });
    }
    if (kind === "status-list") {
      const method = String(ev.method || "GET").toUpperCase();
      if (method !== "GET") {
        violations.push({ index: i, code: REASON_STATUS_CARRIER_INVALID, detail: `status-list fetch must use GET, got ${method}` });
      }
      if (ev.credentials !== undefined && ev.credentials !== "omit") {
        violations.push({ index: i, code: REASON_STATUS_CARRIER_INVALID, detail: `status-list fetch credentials must be "omit", got ${String(ev.credentials)}` });
      }
      if (parsedUrl && (parsedUrl.search || parsedUrl.hash)) {
        violations.push({ index: i, code: REASON_STATUS_CARRIER_INVALID, detail: "status-list URL must carry zero query or hash parameters" });
      }
      if (phase === "pre-engagement" && placeOrigin && parsedUrl && parsedUrl.origin !== placeOrigin) {
        violations.push({
          index: i,
          code: REASON_STATUS_QUIET_SINGLE_FETCH_PROHIBITED,
          detail: `pre-engagement status-list fetch escaped placeOrigin (${parsedUrl.origin} !== ${placeOrigin})`,
        });
      }
    }
  }
  return { ok: violations.length === 0, violations };
}

export default {
  encode2BitStatusBitstring,
  decode2BitStatusCode,
  signStapledStatusCarrier,
  signStatusListCarrier,
  checkStatusAuthorityBinding,
  checkCarrierFreshness,
  parseIsoDurationSeconds,
  parseUtcWholeSecondsMs,
  validatePlaceEntriesList,
  verifyStapledStatusCarrier,
  verifyStatusListCarrier,
  applyVenueOverlay,
  evaluateQuietStatus,
  auditStatusNetworkTrace,
};
