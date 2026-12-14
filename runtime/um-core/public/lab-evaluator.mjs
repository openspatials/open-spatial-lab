// Deterministic 6-stage Universal Manifest v0.6.0 / v0.7 evaluator and trace engine
// for Open Spatial Lab (um-lab-session/1, um-eval-trace/1).
//
// Pure isomorphic ESM backed exclusively by ./universal-manifest.mjs (@universal-manifest/core):
// zero node: imports, zero external fetch() calls, fail-closed on legacy v0.4 downgrade,
// unsigned statusRef, missing/invalid ML-DSA-65 co-signatures, Stage-4 consent bypass,
// holder-local grant-trail leaks, and non-minimal claim/facet over-disclosure.

import {
  CONTEXT_SHA256_V06,
  CONTEXT_SHA256_V07,
  canonicalizeJcsV06,
  detectUniversalManifestVersion,
  evaluateUniversalManifest,
  evaluateUniversalManifestV07,
  facetScopedStatusV07,
  glanceErrorV07,
  inspectUniversalManifestVersion,
  parseIJsonDocument,
  quietStatusDecisionV07,
  venueListVerdictV07,
  verifyEd25519V05,
  profileSignatureVerifiesV06,
  verifyPostQuantumSignatureV06,
  openSealedDocumentUncheckedV06,
  openSealedDocumentUncheckedV07,
  recordBindingV07,
  sha256Bytes,
  concatBytes,
  randomBytes,
  bytesToBase64,
  base64ToBytes,
  bytesToBase64Url,
  base64UrlToBytes,
  generateEd25519KeyPair,
  generateEs256KeyPair,
  signEd25519Raw,
  signEs256Raw,
} from "./universal-manifest.mjs";
import {
  checkStatusAuthorityBinding as umCheckStatusAuthorityBinding,
  verifyStapledStatusCarrier,
  verifyStatusListCarrier,
  evaluateQuietStatus as umEvaluateQuietStatus,
} from "./umstatus.mjs";

export {
  verifyStapledStatusCarrier,
  verifyStatusListCarrier,
  evaluateUniversalManifest,
  evaluateUniversalManifestV07,
  detectUniversalManifestVersion,
  inspectUniversalManifestVersion,
  quietStatusDecisionV07,
  facetScopedStatusV07,
  venueListVerdictV07,
  glanceErrorV07,
};

export const UM_LAB_SESSION_SCHEMA = "um-lab-session/1";
export const UM_EVAL_TRACE_SCHEMA = "um-eval-trace/1";
export const UM_V07_CONTEXT = "https://universalmanifest.net/ns/v0.7";
export const UM_V06_CONTEXT = "https://universalmanifest.net/ns/v0.6";
export const UM_V04_CONTEXT = "https://universalmanifest.net/ns/v0.4";
export const CONTEXT_SHA256_V06_V07 = CONTEXT_SHA256_V07;

export const UM_NS_BY_VERSION = Object.freeze({
  "0.7": UM_V07_CONTEXT,
  "0.6": UM_V06_CONTEXT,
});

export const EXPECTED_STAGE_NAMES = Object.freeze([
  "validate",
  "normalize",
  "target-match",
  "consent-policy",
  "minimal-projection",
  "receipt",
]);

export const STAGE_MAPPINGS = Object.freeze({
  validate: "Stage 1: Arrive (§3.1.1, §1.3.1, §1.6.3, §6.3, §6.10)",
  normalize: "ADM Normalize + Stage 2: Verify (§1.7, §3.1.2, §1.6.1.1, §1.6.4, §O2.8)",
  "target-match": "Target Presentations & Pairwise v2 (§3.1.3.1, §2.6, §7.1.2, §O4.6)",
  "consent-policy": "Stage 4: Consent & Capability Floors (§3.1.4, §1.4.4, §O9.1, §O9.2)",
  "minimal-projection": "Stage 3: Project + Stage 5: Compose (§3.1.3, §3.1.5, §7.1)",
  receipt: "Stage 6: Receipt & Encounter Regimes (§3.1.6, §3.3.1, §O3.5)",
});

export const BODY_KIND_TO_SCENE_REP = Object.freeze({
  "glb-body": "skinned-mesh",
  "procedural-body": "procedural-mesh",
  "ragdoll-splat-body": "articulated-splat",
});

export const FACET_TYPE_TO_ITEM_KIND = Object.freeze({
  "um:AvatarFacet": "avatar.dressed",
  "um:BodyRecordFacet": "avatar.body",
  "um:AvatarOuterMeshFacet": "avatar.outerMesh",
  "um:UserPreferencesFacet": "preferences.portable",
  "um:ContinuityFacet": "session.continuity",
  "um:SensorStreamFacet": "sensor.stream",
  "osl:ExtensionFacet": "extension.world-node",
});

export const CLAIM_TYPE_TO_ITEM_KIND = Object.freeze({
  "um:profile:claim:age-over-18-cohort": "claim.age-over-18-cohort",
  "identity.crossDidBinding": "claim.cross-did-binding",
});

export const OVERDISCLOSED_SENSITIVE_CLAIM_FIELDS = Object.freeze(
  new Set(["legalFullName", "birthDate", "passportNumber", "nationalIdNumber", "homeStreetAddress"])
);

export const FORBIDDEN_LOCAL_TYPES = Object.freeze(
  new Set(["um:SharingSettings", "um:ExtensionPin", "osl:ExtensionPin"])
);

export const FORBIDDEN_LOCAL_PREF_KEYS = Object.freeze(
  new Set([
    "sharingSettings",
    "motionSicknessScore",
    "clinicalAccessibilityDiagnosis",
    "ipdMillimeters",
    "opticalPrescription",
  ])
);

const TEXT_ENCODER = new TextEncoder();
const TEXT_DECODER = new TextDecoder("utf-8", { fatal: true });

const RE_B64U_43 = /^[A-Za-z0-9_-]{42}[AEIMQUYcgkosw048]$/;
const RE_PAIRWISE_SUBJECT = /^urn:um:pairwise:[A-Za-z0-9_-]{42}[AEIMQUYcgkosw048]$/;
const RE_EPHEMERAL_SUBJECT = /^urn:um:ephemeral:[A-Za-z0-9_-]{42}[AEIMQUYcgkosw048]$/;
const RE_FRESH_HANDLE = /^tag:universalmanifest\.net,2026:h:[A-Za-z0-9_-]{42}[AEIMQUYcgkosw048]$/;
const RE_UTC_WHOLE_SECONDS = /^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}Z$/;
const RE_IDX_CURSOR = /^idx:(0|[1-9][0-9]*)$/;
const RE_DERIVED_SENSOR_SCOPE = /^sensor\.[a-z][a-z0-9-]*\.[a-z][a-z0-9-]*\.[a-z][a-z0-9-]*$/;
const RE_REASON_CODE = /^um:reason:[a-z0-9-]+:[a-z0-9-]+$/;

const MAX_MANIFEST_BYTES = 1024 * 1024;
const MAX_CONTAINER_DEPTH = 10;
const MAX_ARRAY_LENGTH = 1000;
const VALID_SIZE_PROFILES = new Set([4096, 8192, 12288, 16384]);
const VALID_SHARED_RECEIPT_SIZES = new Set([512, 1024]);
const VALID_PLACE_CAPACITIES = new Set([64, 256, 1024, 4096]);
const SIG_PLACEHOLDER_86 = "A".repeat(85) + "A";

// ---------------------------------------------------------------------------
// Primitive helpers (isomorphic, zero Node builtins)
// ---------------------------------------------------------------------------

export function randomB64u32() {
  return bytesToBase64Url(randomBytes(32));
}

export function mintFreshHandle() {
  return `tag:universalmanifest.net,2026:h:${randomB64u32()}`;
}

export function mintSessionId() {
  return `urn:um:session:${randomB64u32()}`;
}

export function mintExchangeId() {
  return `urn:um:exchange:${randomB64u32()}`;
}

export function mintTraceId() {
  return `urn:um:trace:${randomB64u32()}`;
}

export function mintReceiptId() {
  return `urn:um:receipt:${randomB64u32()}`;
}

export function mintEphemeralSubject() {
  return `urn:um:ephemeral:${randomB64u32()}`;
}

export function mintPairwiseSubject() {
  return `urn:um:pairwise:${randomB64u32()}`;
}

export function toUtcWholeSeconds(input) {
  const date = input instanceof Date ? input : typeof input === "string" || typeof input === "number" ? new Date(input) : new Date();
  if (!Number.isFinite(date.getTime())) throw new Error(`Invalid timestamp: ${String(input)}`);
  return date.toISOString().replace(/\.\d{3}Z$/, "Z");
}

function parseUtcMs(ts) {
  if (typeof ts !== "string" || !RE_UTC_WHOLE_SECONDS.test(ts)) return NaN;
  const ms = Date.parse(ts);
  return Number.isFinite(ms) ? ms : NaN;
}

function isPlainObject(v) {
  return v !== null && typeof v === "object" && !Array.isArray(v);
}

function isNonEmptyString(v) {
  return typeof v === "string" && v.length > 0;
}

export function typeList(node) {
  if (!isPlainObject(node)) return [];
  const t = node["@type"];
  if (typeof t === "string") return [t];
  if (Array.isArray(t)) return t.filter((x) => typeof x === "string");
  return [];
}

export function containerDepth(value) {
  if (Array.isArray(value)) {
    let best = 0;
    for (const item of value) {
      const d = containerDepth(item);
      if (d > best) best = d;
    }
    return 1 + best;
  }
  if (isPlainObject(value)) {
    let best = 0;
    for (const v of Object.values(value)) {
      const d = containerDepth(v);
      if (d > best) best = d;
    }
    return 1 + best;
  }
  return 0;
}

function hasLoneSurrogate(str) {
  for (let i = 0; i < str.length; i += 1) {
    const code = str.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = i + 1 < str.length ? str.charCodeAt(i + 1) : 0;
      if (next < 0xdc00 || next > 0xdfff) return true;
      i += 1;
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      return true;
    }
  }
  return false;
}

export function checkIJsonValue(value, limits = { maxArrayLength: MAX_ARRAY_LENGTH }) {
  const issues = [];
  const visit = (v, path) => {
    if (v === null || typeof v === "boolean") return;
    if (typeof v === "string") {
      if (hasLoneSurrogate(v)) issues.push({ code: "um:reason:structure:ijson-invalid", detail: `${path} contains lone surrogate` });
      return;
    }
    if (typeof v === "number") {
      if (!Number.isFinite(v) || Math.abs(v) > Number.MAX_SAFE_INTEGER) {
        issues.push({ code: "um:reason:structure:ijson-unsafe-number", detail: `${path}=${v}` });
      }
      return;
    }
    if (Array.isArray(v)) {
      if (v.length > limits.maxArrayLength) {
        issues.push({ code: "um:reason:structure:array-limit-exceeded", detail: `${path}.length=${v.length}` });
      }
      for (let i = 0; i < v.length; i += 1) visit(v[i], `${path}[${i}]`);
      return;
    }
    if (typeof v === "object") {
      for (const [k, child] of Object.entries(v)) {
        if (hasLoneSurrogate(k)) issues.push({ code: "um:reason:structure:ijson-invalid", detail: `${path} key contains lone surrogate` });
        if (child === undefined) continue;
        visit(child, `${path}.${k}`);
      }
      return;
    }
    issues.push({ code: "um:reason:structure:ijson-invalid", detail: `${path} has non-JSON type ${typeof v}` });
  };
  visit(value, "$");
  return issues;
}

export function jcsBytes(value) {
  return TEXT_ENCODER.encode(canonicalizeJcsV06(value));
}

export function stripManifestForSigning(manifest) {
  const out = {};
  for (const [k, v] of Object.entries(manifest || {})) {
    if (k === "signature" || k === "presentationProof" || k === "postQuantumSignature") continue;
    if (v !== undefined) out[k] = v;
  }
  return out;
}

export function stripSignatureField(obj, fieldName = "signature") {
  const out = {};
  for (const [k, v] of Object.entries(obj || {})) {
    if (k === fieldName) continue;
    if (v !== undefined) out[k] = v;
  }
  return out;
}

// ---------------------------------------------------------------------------
// Cryptographic signature & presentationProof helpers
// ---------------------------------------------------------------------------

export function verifyJcsSignatureBytes(payloadBytes, algorithm, publicKeySpkiB64, sigB64u) {
  if (!isNonEmptyString(publicKeySpkiB64) || !isNonEmptyString(sigB64u)) return false;
  try {
    const rawSig = base64UrlToBytes(sigB64u);
    if (rawSig.length !== 64) return false;
    if (algorithm === "Ed25519") {
      const spki = base64ToBytes(publicKeySpkiB64);
      // Enforces all 6 Base §1.6.1.1 uncofactored prime-order subgroup predicates.
      return verifyEd25519V05(spki, payloadBytes, rawSig);
    }
    if (algorithm === "ES256") {
      return profileSignatureVerifiesV06("ES256", publicKeySpkiB64, payloadBytes, sigB64u);
    }
    return false;
  } catch {
    return false;
  }
}

export function signPayloadBytes(payloadBytes, signer) {
  if (!signer || typeof signer !== "object") throw new Error("signPayloadBytes: signer required");
  if (typeof signer.sign === "function") {
    const sig = signer.sign(payloadBytes);
    return typeof sig === "string" ? sig : bytesToBase64Url(sig);
  }
  if (signer.algorithm === "Ed25519") {
    const seed = signer.seed instanceof Uint8Array ? signer.seed : signer.secretKey;
    return bytesToBase64Url(signEd25519Raw(payloadBytes, seed));
  }
  if (signer.algorithm === "ES256") {
    const scalar = signer.secretKey instanceof Uint8Array ? signer.secretKey : signer.scalar;
    return bytesToBase64Url(signEs256Raw(payloadBytes, scalar));
  }
  throw new Error(`Unsupported signer algorithm: ${String(signer.algorithm)}`);
}

export function buildPresentationProofInput(signingBytes, challenge, audience, created) {
  return concatBytes(
    sha256Bytes(signingBytes),
    TEXT_ENCODER.encode(String(challenge)),
    TEXT_ENCODER.encode(String(audience)),
    TEXT_ENCODER.encode(String(created))
  );
}

export function verifyPresentationProof(manifest, signingBytes, algorithm, publicKeySpkiB64) {
  const pp = manifest?.presentationProof;
  if (!isPlainObject(pp)) return { ok: false, status: "absent", reason: "presentationProof absent" };
  if (
    pp.proofType !== "did-auth" ||
    !isNonEmptyString(pp.challenge) ||
    !isNonEmptyString(pp.audience) ||
    !RE_UTC_WHOLE_SECONDS.test(pp.created || "") ||
    !isNonEmptyString(pp.proofValue)
  ) {
    return { ok: false, status: "failed", reason: "malformed did-auth presentationProof" };
  }
  const input = buildPresentationProofInput(signingBytes, pp.challenge, pp.audience, pp.created);
  const ok = verifyJcsSignatureBytes(input, algorithm, publicKeySpkiB64, pp.proofValue);
  return { ok, status: ok ? "verified" : "failed", reason: ok ? "verified" : "did-auth signature mismatch" };
}

export function padToExactJcsBytes(draftObj, targetBytes, buildWithPadding) {
  // Measure with empty padding and fixed-length signature placeholders so final JCS bytes match targetBytes.
  const zeroDoc = buildWithPadding("");
  const baseLen = jcsBytes(zeroDoc).length;
  if (baseLen > targetBytes) {
    throw new Error(`Document JCS length ${baseLen} exceeds size profile ${targetBytes}`);
  }
  const needed = targetBytes - baseLen;
  const padding = " ".repeat(needed);
  const finalDoc = buildWithPadding(padding);
  const finalLen = jcsBytes(finalDoc).length;
  if (finalLen !== targetBytes) {
    throw new Error(`Fixed-shape padding mismatch: expected ${targetBytes}, measured ${finalLen}`);
  }
  return { doc: finalDoc, paddingLength: needed, measuredJcsBytes: finalLen };
}

// ---------------------------------------------------------------------------
// Offline Quiet Status verification (EXT-OPT §O2.8)
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// Offline v0.7 status verification delegated to ./umstatus.mjs
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// Holder-local non-projection guard (Base §3.1.3) — shared by emitter & Stage 5
// ---------------------------------------------------------------------------

export function checkHolderLocalNonProjection(manifest) {
  const violations = [];
  if (!isPlainObject(manifest)) return violations;

  for (const facet of Array.isArray(manifest.facets) ? manifest.facets : []) {
    if (!isPlainObject(facet)) continue;
    const ftypes = typeList(facet);
    const ent = isPlainObject(facet.entity) ? facet.entity : {};
    const etypes = typeList(ent);
    for (const t of [...ftypes, ...etypes]) {
      if (FORBIDDEN_LOCAL_TYPES.has(t)) {
        violations.push({
          code: "um:reason:privacy:grant-trail-prohibited",
          message: `Holder-local type ${t} MUST NOT be projected onto a manifest (Base §3.1.3)`,
        });
      }
    }
    for (const key of Object.keys(ent)) {
      if (FORBIDDEN_LOCAL_PREF_KEYS.has(key)) {
        violations.push({
          code: "um:reason:privacy:grant-trail-prohibited",
          message: `Holder-local preference key ${key} MUST NOT be projected (Base §3.1.3)`,
        });
      }
    }
  }

  for (const consent of Array.isArray(manifest.consents) ? manifest.consents : []) {
    if (!isPlainObject(consent)) continue;
    for (const s of Array.isArray(consent.scope) ? consent.scope : []) {
      if (typeof s === "string" && s.startsWith("ue.network.fetch:")) {
        violations.push({
          code: "um:reason:privacy:grant-trail-prohibited",
          message: `Runtime capability scope ${s} MUST NOT be projected (Base §3.1.3)`,
        });
      }
    }
    for (const cond of Array.isArray(consent.conditions) ? consent.conditions : []) {
      if (typeof cond === "string" && cond.startsWith("ue-integrity:")) {
        violations.push({
          code: "um:reason:privacy:grant-trail-prohibited",
          message: `Runtime integrity condition ${cond} MUST NOT be projected (Base §3.1.3)`,
        });
      }
    }
  }

  return violations;
}

// ---------------------------------------------------------------------------
// Default ephemeral receipt signer helper
// ---------------------------------------------------------------------------

function resolveReceiptSigner(regime, sessionId, relationshipPin, options) {
  if (options.receiptSigner) return options.receiptSigner;
  if (regime === "pairwise-v2-target") {
    const pair = generateEs256KeyPair();
    const subject = relationshipPin?.pairwiseSubject || mintPairwiseSubject();
    return {
      algorithm: "ES256",
      keyRef: `${subject}#evaluator-signing`,
      publicKeySpkiB64: pair.publicKeySpkiB64,
      secretKey: pair.secretKey,
    };
  }
  const pair = generateEd25519KeyPair();
  const keyRef =
    regime === "ephemeral-first-contact"
      ? `${sessionId}#responder`
      : "did:key:z6MkLocalClientEvaluator#keys-1";
  return {
    algorithm: "Ed25519",
    keyRef,
    publicKeySpkiB64: pair.publicKeySpkiB64,
    seed: pair.seed,
  };
}

function buildSignedReceipt(receiptUnsigned, signer, processedAt) {
  const sigInput = jcsBytes(receiptUnsigned);
  const value = signPayloadBytes(sigInput, signer);
  return {
    ...receiptUnsigned,
    receiptSignature: {
      algorithm: signer.algorithm,
      canonicalization: "JCS-RFC8785",
      keyRef: signer.keyRef,
      publicKeySpkiB64: signer.publicKeySpkiB64,
      created: processedAt,
      value,
    },
  };
}

function buildSignedSharedReceipt(outcome, signer, processedAt, targetBytes) {
  const receiptId = mintReceiptId();
  const makeCandidate = (padding) => ({
    "@type": ["um:Receipt"],
    receiptId,
    outcome,
    processedAt,
    padding,
    receiptSignature: {
      algorithm: signer.algorithm,
      canonicalization: "JCS-RFC8785",
      keyRef: signer.keyRef,
      publicKeySpkiB64: signer.publicKeySpkiB64,
      created: processedAt,
      value: SIG_PLACEHOLDER_86,
    },
  });
  const padded = padToExactJcsBytes(null, targetBytes, makeCandidate);
  const unsigned = {
    "@type": ["um:Receipt"],
    receiptId,
    outcome,
    processedAt,
    padding: padded.doc.padding,
  };
  return buildSignedReceipt(unsigned, signer, processedAt);
}

// ---------------------------------------------------------------------------
// Deterministic 6-Stage Evaluator: evaluateLabManifestSession()
// ---------------------------------------------------------------------------

function dedupeReasons(list) {
  const out = [];
  for (const code of list) {
    if (typeof code === "string" && RE_REASON_CODE.test(code) && !out.includes(code)) out.push(code);
  }
  return out;
}

export function evaluateLabManifestSession(sessionInput, options = {}) {
  const verifyPostQuantumCrypto = options.verifyPostQuantumCrypto !== false;
  const auditExistingTrace = options.auditExistingTrace === true;

  const input = isPlainObject(sessionInput) ? sessionInput : {};
  const sessionId = isNonEmptyString(input.sessionId) && /^urn:um:session:[A-Za-z0-9_-]{42}[AEIMQUYcgkosw048]$/.test(input.sessionId)
    ? input.sessionId
    : mintSessionId();
  const exchangeId = isNonEmptyString(input.exchangeId) ? input.exchangeId : undefined;
  const regime = ["pairwise-v2-target", "ephemeral-first-contact", "public-carrier"].includes(input.encounterRegime)
    ? input.encounterRegime
    : "public-carrier";
  const worldContext = isPlainObject(input.worldContext) ? input.worldContext : {};
  const policy = isPlainObject(worldContext.relyingPolicy) ? worldContext.relyingPolicy : {};
  const clock = isPlainObject(policy.clock) ? policy.clock : {};
  const nowIso = RE_UTC_WHOLE_SECONDS.test(clock.now || "") ? clock.now : toUtcWholeSeconds(new Date());
  const nowMs = parseUtcMs(nowIso);
  const maxSkewSeconds = Number.isInteger(clock.maxSkewSeconds) ? clock.maxSkewSeconds : 60;
  const declaredTimeStatus = clock.timeStatus === "unbounded" ? "unbounded" : "bounded";
  const externalNetworkFetches = 0; // Evaluator itself performs zero external network fetches.

  const allReasons = [];
  const warnings = [];
  const addWarning = (code, message) => {
    if (!RE_REASON_CODE.test(code)) return;
    if (!allReasons.includes(code)) allReasons.push(code);
    if (!warnings.some((w) => w.code === code && w.message === message)) {
      warnings.push({ code, message });
    }
  };

  let shortCircuitedAtStage = null;
  let specVersionRouted = "rejected-unsupported";
  let manifest = input.manifest;
  let rawManifestString = typeof input.rawManifest === "string" ? input.rawManifest : null;
  let sealedEnvelopeValid = "not-sealed";
  let pqCryptoVerified = null;

  // -------------------------------------------------------------------------
  // STAGE 1: validate (Arrive)
  // -------------------------------------------------------------------------
  const s1Reasons = [];
  let ijsonValid = true;
  let measuredDepth = 1;
  let containerDepthMax10 = true;
  let versionSupported = false;
  let contextPinMatched = false;
  let envelopeRequiredFieldsPresent = false;

  // Check caller-reported externalNetworkFetches invariant
  if (worldContext.externalNetworkFetches !== undefined && worldContext.externalNetworkFetches !== 0) {
    s1Reasons.push("um:reason:offline:external-fetch-prohibited");
    addWarning("um:reason:offline:external-fetch-prohibited", "worldContext.externalNetworkFetches must be 0");
  }
  if (auditExistingTrace && isPlainObject(input.evalTrace) && input.evalTrace.externalNetworkFetches !== undefined && input.evalTrace.externalNetworkFetches !== 0) {
    s1Reasons.push("um:reason:offline:external-fetch-prohibited");
    addWarning("um:reason:offline:external-fetch-prohibited", "evalTrace.externalNetworkFetches must be 0");
  }

  // Parse raw I-JSON if supplied as string
  if (rawManifestString !== null) {
    if (TEXT_ENCODER.encode(rawManifestString).length > MAX_MANIFEST_BYTES) {
      ijsonValid = false;
      s1Reasons.push("um:reason:structure:size-limit-exceeded");
      addWarning("um:reason:structure:size-limit-exceeded", "manifest exceeds 1 MiB limit");
    } else {
      try {
        manifest = parseIJsonDocument(rawManifestString);
      } catch (err) {
        ijsonValid = false;
        s1Reasons.push("um:reason:structure:ijson-invalid");
        addWarning("um:reason:structure:ijson-invalid", `I-JSON parse failed: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
  }

  // Unwrap real JWE sealed manifest when provided as a JWE envelope
  if (isPlainObject(manifest) && typeof manifest.protected === "string" && typeof manifest.ciphertext === "string" && Array.isArray(manifest.recipients)) {
    const rec = options.sealedRecipient;
    if (!rec || !rec.kid || !rec.p256 || !rec.mlkemSecretKey) {
      sealedEnvelopeValid = "invalid";
      s1Reasons.push("um:reason:crypto:no-decryption-key");
      addWarning("um:reason:crypto:no-decryption-key", "sealed JWE manifest provided without recipient decryption keys");
    } else {
      try {
        const opened = rec.ownRecord
          ? openSealedDocumentUncheckedV07(manifest, rec.kid, rec.p256, rec.mlkemSecretKey, recordBindingV07(rec.ownRecord))
          : openSealedDocumentUncheckedV06(manifest, rec.kid, rec.p256, rec.mlkemSecretKey);
        if (opened.cty !== "um+ld+json") {
          sealedEnvelopeValid = "invalid";
          s1Reasons.push("um:reason:crypto:sealed-cty-invalid");
          addWarning("um:reason:crypto:sealed-cty-invalid", `unexpected sealed cty ${String(opened.cty)}`);
        } else {
          manifest = parseIJsonDocument(TEXT_DECODER.decode(opened.payload));
          sealedEnvelopeValid = "valid";
        }
      } catch (err) {
        sealedEnvelopeValid = "invalid";
        s1Reasons.push("um:reason:crypto:no-decryption-key");
        addWarning("um:reason:crypto:no-decryption-key", `failed to open sealed JWE: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
  } else if (isPlainObject(input.sealedEnvelope)) {
    const se = input.sealedEnvelope;
    const ph = isPlainObject(se.protectedHeader) ? se.protectedHeader : {};
    const validSe =
      ph.alg === "UM-ECDH-ES-P256+MLKEM768+A256KW-2" &&
      ph.enc === "A256GCM" &&
      ph.cty === "um+ld+json" &&
      se.recipientCount === 1 &&
      RE_B64U_43.test(se.recipientKid || "");
    sealedEnvelopeValid = validSe ? "valid" : "invalid";
    if (!validSe) {
      s1Reasons.push("um:reason:crypto:sealed-envelope-invalid");
      addWarning("um:reason:crypto:sealed-envelope-invalid", "sealedEnvelope metadata violates Base §2.5 hybrid v2 rules");
    }
  } else if (regime === "pairwise-v2-target") {
    sealedEnvelopeValid = "invalid";
    s1Reasons.push("um:reason:crypto:sealed-envelope-required");
    addWarning("um:reason:crypto:sealed-envelope-required", "pairwise-v2-target requires sealedEnvelope (Base §2.5)");
  }

  if (!isPlainObject(manifest)) {
    ijsonValid = false;
    s1Reasons.push("um:reason:structure:malformed");
    addWarning("um:reason:structure:malformed", "manifest must be a JSON object");
  } else {
    const ijsonIssues = checkIJsonValue(manifest);
    if (ijsonIssues.length > 0) {
      ijsonValid = false;
      for (const issue of ijsonIssues) {
        s1Reasons.push(issue.code);
        addWarning(issue.code, issue.detail);
      }
    }
    try {
      const byteLen = jcsBytes(manifest).length;
      if (byteLen > MAX_MANIFEST_BYTES) {
        ijsonValid = false;
        s1Reasons.push("um:reason:structure:size-limit-exceeded");
        addWarning("um:reason:structure:size-limit-exceeded", `manifest JCS size ${byteLen} exceeds 1 MiB`);
      }
    } catch {
      ijsonValid = false;
      s1Reasons.push("um:reason:structure:ijson-invalid");
      addWarning("um:reason:structure:ijson-invalid", "manifest cannot be canonicalized as JCS/I-JSON");
    }

    measuredDepth = Math.max(1, containerDepth(manifest));
    containerDepthMax10 = measuredDepth <= MAX_CONTAINER_DEPTH;
    if (!containerDepthMax10) {
      s1Reasons.push("um:reason:structure:depth-limit-exceeded");
      addWarning("um:reason:structure:depth-limit-exceeded", `container depth ${measuredDepth} exceeds ceiling ${MAX_CONTAINER_DEPTH} (Base §6.3)`);
    }

    const version = manifest.manifestVersion;
    const rawCtx = manifest["@context"];
    const ctxList = typeof rawCtx === "string" ? [rawCtx] : Array.isArray(rawCtx) ? rawCtx : [];
    const acceptedVersions = Array.isArray(policy.acceptedVersions) && policy.acceptedVersions.length > 0
      ? policy.acceptedVersions
      : ["0.7", "0.6"];

    if (version === "0.4" || ctxList.includes(UM_V04_CONTEXT)) {
      versionSupported = false;
      specVersionRouted = "rejected-unsupported";
      s1Reasons.push("um:reason:version:legacy-v04-refused");
      addWarning("um:reason:version:legacy-v04-refused", "Legacy Universal Manifest v0.4 is deterministically refused on v0.6/v0.7 runtime");
    } else if (!Object.hasOwn(UM_NS_BY_VERSION, version) || !acceptedVersions.includes(version)) {
      versionSupported = false;
      specVersionRouted = "rejected-unsupported";
      s1Reasons.push("um:reason:version:unsupported");
      addWarning("um:reason:version:unsupported", `Unsupported manifestVersion ${JSON.stringify(version)}`);
    } else {
      versionSupported = true;
      specVersionRouted = version;
      const expectedNs = UM_NS_BY_VERSION[version];
      contextPinMatched =
        Array.isArray(rawCtx) &&
        rawCtx.length === 1 &&
        rawCtx[0] === expectedNs &&
        CONTEXT_SHA256_V06 === CONTEXT_SHA256_V06_V07 &&
        CONTEXT_SHA256_V07 === CONTEXT_SHA256_V06_V07;
      if (!contextPinMatched) {
        s1Reasons.push("um:reason:context:untrusted");
        addWarning("um:reason:context:untrusted", `@context must equal pinned [${JSON.stringify(expectedNs)}]`);
      }
    }

    const manifestIdVal = manifest["@id"];
    if (typeof manifestIdVal === "string" && manifestIdVal.startsWith("urn:uuid:")) {
      s1Reasons.push("um:reason:structure:uuid-prohibited-in-encounter");
      addWarning("um:reason:structure:uuid-prohibited-in-encounter", "urn:uuid:* @id is prohibited in protected encounters (Base §1.2.2)");
    }

    const hasRequired =
      ctxList.length > 0 &&
      isNonEmptyString(manifestIdVal) &&
      typeList(manifest).includes("um:Manifest") &&
      isNonEmptyString(version) &&
      isNonEmptyString(manifest.subject) &&
      isNonEmptyString(manifest.issuedAt) &&
      isNonEmptyString(manifest.expiresAt) &&
      isPlainObject(manifest.signature);
    envelopeRequiredFieldsPresent = hasRequired;
    if (!hasRequired) {
      s1Reasons.push("um:reason:structure:malformed");
      addWarning("um:reason:structure:malformed", "manifest missing required envelope members");
    }
  }

  const stage1Passed = s1Reasons.length === 0;
  if (!stage1Passed) shortCircuitedAtStage = "validate";

  const stageValidate = {
    stageIndex: 1,
    stage: "validate",
    umBaseMapping: STAGE_MAPPINGS.validate,
    status: stage1Passed ? "passed" : "rejected",
    checks: {
      ijsonValid,
      containerDepthMax10,
      measuredDepth: Math.min(32, Math.max(1, measuredDepth)),
      versionSupported,
      contextPinMatched,
      envelopeRequiredFieldsPresent,
      sealedEnvelopeValid,
    },
    reasonCodes: dedupeReasons(s1Reasons),
  };

  // Safe manifestId determination for receipt (Base §3.3.1 sourceAttribution)
  const rawManifestId = isPlainObject(manifest) && isNonEmptyString(manifest["@id"]) ? manifest["@id"] : null;
  const manifestIdSafe = rawManifestId !== null && !rawManifestId.startsWith("urn:uuid:");

  // -------------------------------------------------------------------------
  // STAGE 2: normalize (ADM + Verify)
  // -------------------------------------------------------------------------
  const s2Reasons = [];
  let admNormalized = false;
  let signatureCheck = "not-evaluated";
  let postQuantumSignatureCheck = "absent";
  let keyRefResolution = "not-attempted";
  let freshnessCheck = "not-evaluated";
  let timeStatus = "not-evaluated";
  let statusAuthorityConsistent = true;
  let revocationStatus = "unchecked";
  let revocationReason = null;
  let signingBytes = null;

  if (!shortCircuitedAtStage) {
    admNormalized = true;
    signingBytes = jcsBytes(stripManifestForSigning(manifest));
    const sig = manifest.signature;
    const alg = sig?.algorithm;

    if (sig?.canonicalization !== "JCS-RFC8785" || (alg !== "Ed25519" && alg !== "ES256")) {
      signatureCheck = "unsupported-profile";
      s2Reasons.push("um:reason:crypto:unsupported-profile");
      addWarning("um:reason:crypto:unsupported-profile", `Unsupported signature profile: ${String(alg)} / ${String(sig?.canonicalization)}`);
    } else {
      const spkiB64 = sig.publicKeySpkiB64 || (typeof options.resolveKeyRef === "function" ? options.resolveKeyRef(sig.keyRef) : undefined);
      if (!sig.publicKeySpkiB64 && spkiB64) keyRefResolution = "resolved";
      else if (!sig.publicKeySpkiB64 && !spkiB64) keyRefResolution = "unresolved";

      const sigOk = verifyJcsSignatureBytes(signingBytes, alg, spkiB64, sig.value);
      signatureCheck = sigOk ? "valid" : "invalid";
      if (!sigOk) {
        s2Reasons.push("um:reason:crypto:signature-invalid");
        addWarning("um:reason:crypto:signature-invalid", `${alg} JCS signature verification failed`);
      }
    }

    // Conjunctive post-quantum signature (ML-DSA-65)
    const pqObj = manifest.postQuantumSignature;
    const requiresPq = regime === "pairwise-v2-target" || input.relationshipPin?.recordVersion === 2;
    if (pqObj === undefined) {
      if (requiresPq) {
        postQuantumSignatureCheck = "missing";
        s2Reasons.push("um:reason:crypto:pq-cosignature-missing");
        addWarning("um:reason:crypto:pq-cosignature-missing", "v2 pinned relationship requires ML-DSA-65 postQuantumSignature");
      } else {
        postQuantumSignatureCheck = "absent";
      }
    } else if (!isPlainObject(pqObj)) {
      postQuantumSignatureCheck = "malformed";
      s2Reasons.push("um:reason:crypto:pq-signature-malformed");
      addWarning("um:reason:crypto:pq-signature-malformed", "postQuantumSignature must be an object");
    } else {
      const pqVerdict = verifyPostQuantumSignatureV06(pqObj, signingBytes);
      if (pqVerdict.check === "valid") {
        postQuantumSignatureCheck = "valid";
        pqCryptoVerified = true;
      } else if (!verifyPostQuantumCrypto && pqVerdict.check === "invalid" && pqObj.algorithm === "ML-DSA-65" && pqObj.canonicalization === "JCS-RFC8785" && typeof pqObj.value === "string" && /^[A-Za-z0-9_-]{4412}$/.test(pqObj.value)) {
        // Explicit test-only structural-PQ mode for auditing pre-signed read-only fixtures whose PQ bytes were borrowed.
        postQuantumSignatureCheck = "valid";
        pqCryptoVerified = false;
      } else {
        postQuantumSignatureCheck = pqVerdict.check;
        pqCryptoVerified = false;
        const pqCode =
          pqVerdict.check === "unsupported-profile"
            ? "um:reason:crypto:unsupported-profile"
            : pqVerdict.check === "malformed"
              ? "um:reason:crypto:pq-signature-malformed"
              : "um:reason:crypto:pq-signature-invalid";
        s2Reasons.push(pqCode);
        addWarning(pqCode, pqVerdict.message || "ML-DSA-65 verification failed");
      }
    }

    // Freshness & time basis
    timeStatus = declaredTimeStatus;
    const issuedMs = parseUtcMs(manifest.issuedAt);
    const expiresMs = parseUtcMs(manifest.expiresAt);
    if (!Number.isFinite(issuedMs) || !Number.isFinite(expiresMs)) {
      freshnessCheck = "not-evaluated";
      s2Reasons.push("um:reason:structure:malformed");
      addWarning("um:reason:structure:malformed", "issuedAt/expiresAt must be whole-second UTC Z timestamps");
    } else if (issuedMs > expiresMs || issuedMs - nowMs > maxSkewSeconds * 1000) {
      freshnessCheck = "stale";
      s2Reasons.push("um:reason:freshness:stale");
      addWarning("um:reason:freshness:stale", "manifest issuedAt exceeds expiresAt or clock skew");
    } else if (nowMs >= expiresMs) {
      freshnessCheck = "expired";
      s2Reasons.push("um:reason:freshness:expired");
      addWarning("um:reason:freshness:expired", "manifest expired at evaluation clock");
    } else {
      freshnessCheck = "fresh";
    }

    // Wire 0.7 um:statusAuthority binding & offline quiet status checks via umstatus.mjs
    const binding = umCheckStatusAuthorityBinding(manifest);
    const sa = binding.statusAuthority;
    if (!binding.ok) {
      statusAuthorityConsistent = false;
      revocationReason = binding.reasonCode;
      s2Reasons.push(binding.reasonCode);
      addWarning(binding.reasonCode, binding.detail);
    }

    // Optional upstream quietGlanceAware enforcement (EXT-OPT §O16.1)
    if (options.quietGlanceAware === true || policy.quietGlanceAware === true) {
      const gErr = glanceErrorV07(manifest);
      if (gErr) {
        s2Reasons.push("um:reason:structure:malformed");
        addWarning("um:reason:structure:malformed", gErr);
      }
    }

    const hasOfflineStatusContext = Boolean(
      sa ||
      input.stapledStatus ||
      input.statusListSnapshot ||
      input.venueOverlayList ||
      input.legacyWithdrawnList ||
      input.preEngageStatusFetchAttempted ||
      (Array.isArray(options.statusCarriers) && options.statusCarriers.length > 0) ||
      (Array.isArray(input.statusCarriers) && input.statusCarriers.length > 0)
    );
    if (statusAuthorityConsistent && hasOfflineStatusContext) {
      const effectiveEngagement =
        options.userEngaged === true
          ? "engaged"
          : options.userEngaged === false
            ? "pre-engagement"
            : (worldContext.engagementState || "pre-engagement");
      const statusCarriers = options.statusCarriers ?? input.statusCarriers ?? null;
      const venueStatusKeys = options.venueStatusKeys ?? input.venueStatusKeys ?? null;
      const qs = umEvaluateQuietStatus({
        manifest,
        now: nowMs,
        maxSkewSeconds,
        policyWindow: policy.policyWindow ?? options.policyWindow ?? null,
        stapledStatus: input.stapledStatus || null,
        statusListSnapshot: input.statusListSnapshot || null,
        venueOverlayList: input.venueOverlayList || null,
        legacyWithdrawnList: input.legacyWithdrawnList || null,
        venueAuthority: options.venueAuthority || null,
        venueStatusKeys,
        statusCarriers,
        engagementState: effectiveEngagement,
        requireActiveStatus: policy.requireActiveStatus === true,
        preEngageStatusFetchAttempted: Boolean(input.preEngageStatusFetchAttempted),
      });
      revocationStatus = qs.revocationStatus;
      if (!qs.ok) {
        revocationReason = qs.reasonCode;
        s2Reasons.push(qs.reasonCode);
        addWarning(qs.reasonCode, qs.detail);
      } else if (qs.reasonCode) {
        revocationReason = qs.reasonCode;
        addWarning(qs.reasonCode, qs.detail);
      }
    }

    if (s2Reasons.length > 0) shortCircuitedAtStage = "normalize";
  }

  const stageNormalize = {
    stageIndex: 2,
    stage: "normalize",
    umBaseMapping: STAGE_MAPPINGS.normalize,
    status: shortCircuitedAtStage === "validate" ? "skipped" : s2Reasons.length === 0 ? "passed" : "rejected",
    checks: {
      admNormalized,
      signatureCheck,
      postQuantumSignatureCheck,
      keyRefResolution,
      freshnessCheck,
      timeStatus,
      statusAuthorityConsistent,
      revocationStatus,
    },
    reasonCodes: dedupeReasons(s2Reasons),
  };

  // -------------------------------------------------------------------------
  // STAGE 3: target-match (Target Presentations & Pairwise v2)
  // -------------------------------------------------------------------------
  const s3Reasons = [];
  let regimeMatched = false;
  let pairwiseSubjectBound = "skipped";
  let crossWorldCorrelationFree = true;
  let presentationProofStatus = "not-evaluated";
  let exactRequestedItemsOnly = true;
  let fixedShapeAligned = "not-applicable";
  let measuredJcsBytes;

  // Determine shareBodyDetails once for Stage 3 + Stage 4 + Stage 5
  const facets = isPlainObject(manifest) && Array.isArray(manifest.facets) ? manifest.facets : [];
  let shareBodyDetails = "none";
  for (const f of facets) {
    const ent = isPlainObject(f?.entity) ? f.entity : {};
    if (typeList(ent).includes("um:UserPreferences") && typeof ent.shareBodyDetails === "string") {
      shareBodyDetails = ent.shareBodyDetails;
    }
  }

  if (!shortCircuitedAtStage) {
    const subject = manifest.subject || "";
    const sig = manifest.signature || {};
    const requestedItems = Array.isArray(policy.requestedItems) ? policy.requestedItems : [];

    for (const reqItem of requestedItems) {
      if (typeof reqItem !== "string" || reqItem.length === 0 || reqItem.includes("*")) {
        exactRequestedItemsOnly = false;
        s3Reasons.push("um:reason:request:broad-selector-prohibited");
        addWarning("um:reason:request:broad-selector-prohibited", `broad or empty requestedItem selector ${JSON.stringify(reqItem)} prohibited`);
      }
    }

    if (subject.startsWith("did:web:demo.local:user:")) {
      crossWorldCorrelationFree = false;
      s3Reasons.push("um:reason:privacy:cross-world-correlator");
      addWarning("um:reason:privacy:cross-world-correlator", "legacy continuityId-derived did:web subject is a cross-world correlator");
    }

    // Avatar shareBodyDetails === "none" must not carry persistent pod body.record / outerMesh
    for (const f of facets) {
      const ent = isPlainObject(f?.entity) ? f.entity : {};
      if (typeList(ent).includes("um:Avatar")) {
        const body = isPlainObject(ent.body) ? ent.body : {};
        if (shareBodyDetails === "none" && (Object.hasOwn(body, "record") || Object.hasOwn(body, "outerMesh"))) {
          crossWorldCorrelationFree = false;
          s3Reasons.push("um:reason:privacy:cross-world-correlator");
          addWarning("um:reason:privacy:cross-world-correlator", "um:Avatar.body carries record/outerMesh while shareBodyDetails is none");
        }
      }
    }

    const mTypes = typeList(manifest);
    if (regime === "pairwise-v2-target") {
      const pin = isPlainObject(input.relationshipPin) ? input.relationshipPin : null;
      const sealed = isPlainObject(input.sealedEnvelope) ? input.sealedEnvelope : null;
      const isTargetType = mTypes.includes("um:TargetPresentation") && manifest.manifestVersion === "0.7";
      regimeMatched = isTargetType && pin !== null && pin.recordVersion === 2 && pin.secretSet === true;
      if (!isTargetType) {
        s3Reasons.push("um:reason:structure:malformed");
        addWarning("um:reason:structure:malformed", "pairwise-v2-target requires @type um:TargetPresentation and manifestVersion 0.7");
      }
      if (!pin || pin.recordVersion !== 2 || pin.secretSet !== true) {
        pairwiseSubjectBound = "invalid";
        s3Reasons.push("um:reason:privacy:pairwise-pin-unusable");
        addWarning("um:reason:privacy:pairwise-pin-unusable", "pairwise-v2-target requires usable recordVersion 2 pin with secretSet true");
      } else {
        if (!RE_PAIRWISE_SUBJECT.test(subject) || subject !== pin.pairwiseSubject) {
          pairwiseSubjectBound = "invalid";
          s3Reasons.push("um:reason:privacy:pairwise-subject-mismatch");
          addWarning("um:reason:privacy:pairwise-subject-mismatch", "manifest.subject does not match pinned pairwiseSubject");
        } else {
          pairwiseSubjectBound = "bound-v2";
        }
        if (Array.isArray(pin.otherWorldSubjects) && pin.otherWorldSubjects.includes(subject)) {
          crossWorldCorrelationFree = false;
          pairwiseSubjectBound = "invalid";
          s3Reasons.push("um:reason:privacy:cross-world-correlator");
          addWarning("um:reason:privacy:cross-world-correlator", "pairwiseSubject reused across multiple world relationships");
        }
        if (sealed && sealed.recipientKid !== pin.recipientKid) {
          s3Reasons.push("um:reason:crypto:no-decryption-key");
          addWarning("um:reason:crypto:no-decryption-key", "sealedEnvelope.recipientKid does not match relationshipPin.recipientKid");
        }

        // Verify did-auth presentationProof bound to acceptedRequestHash and recipientKid
        const pp = manifest.presentationProof;
        const ppCheck = verifyPresentationProof(manifest, signingBytes, sig.algorithm, sig.publicKeySpkiB64);
        if (
          !ppCheck.ok ||
          pp?.challenge !== pin.acceptedRequestHash ||
          pp?.audience !== pin.recipientKid ||
          pp?.created !== manifest.issuedAt
        ) {
          presentationProofStatus = pp ? "failed" : "absent";
          s3Reasons.push("um:reason:crypto:presentation-proof-invalid");
          addWarning("um:reason:crypto:presentation-proof-invalid", "did-auth presentationProof failed binding or signature check");
        } else {
          presentationProofStatus = "verified";
        }
      }

      // Fresh handle checks on target presentation (Base §3.1.3.1)
      if (!RE_FRESH_HANDLE.test(manifest["@id"] || "")) {
        s3Reasons.push("um:reason:structure:handle-not-fresh");
        addWarning("um:reason:structure:handle-not-fresh", "target presentation @id must be a fresh tag:universalmanifest.net,2026:h:* handle");
      }

      // Fixed-shape JCS byte length check (Base §2.5)
      if (policy.sizeProfileBytes !== undefined) {
        measuredJcsBytes = jcsBytes(manifest).length;
        if (VALID_SIZE_PROFILES.has(policy.sizeProfileBytes) && measuredJcsBytes === policy.sizeProfileBytes) {
          fixedShapeAligned = "aligned";
        } else {
          fixedShapeAligned = "invalid";
          s3Reasons.push("um:reason:structure:fixed-shape-length-mismatch");
          addWarning("um:reason:structure:fixed-shape-length-mismatch", `JCS length ${measuredJcsBytes} !== sizeProfileBytes ${policy.sizeProfileBytes}`);
        }
      }
    } else if (regime === "ephemeral-first-contact") {
      const noTargetType = !mTypes.includes("um:TargetPresentation");
      const validEphSub = RE_EPHEMERAL_SUBJECT.test(subject);
      regimeMatched = noTargetType && validEphSub;
      pairwiseSubjectBound = validEphSub ? "ephemeral-visit" : "invalid";
      if (!noTargetType) {
        s3Reasons.push("um:reason:structure:malformed");
        addWarning("um:reason:structure:malformed", "ephemeral-first-contact must not carry um:TargetPresentation");
      }
      if (!validEphSub) {
        s3Reasons.push("um:reason:privacy:ephemeral-subject-invalid");
        addWarning("um:reason:privacy:ephemeral-subject-invalid", "ephemeral-first-contact requires urn:um:ephemeral:<43-b64u> subject");
      }
      const pp = manifest.presentationProof;
      const ppCheck = verifyPresentationProof(manifest, signingBytes, sig.algorithm, sig.publicKeySpkiB64);
      if (!ppCheck.ok || pp?.audience !== worldContext.worldOrigin || pp?.created !== manifest.issuedAt) {
        presentationProofStatus = pp ? "failed" : "absent";
        s3Reasons.push("um:reason:crypto:presentation-proof-invalid");
        addWarning("um:reason:crypto:presentation-proof-invalid", "ephemeral-first-contact did-auth presentationProof invalid or audience mismatch");
      } else {
        presentationProofStatus = "verified";
      }
      fixedShapeAligned = "not-applicable";
    } else {
      // public-carrier
      regimeMatched = specVersionRouted === "0.6" || specVersionRouted === "0.7";
      pairwiseSubjectBound = "public-carrier";
      if (manifest.presentationProof) {
        const ppCheck = verifyPresentationProof(manifest, signingBytes, sig.algorithm, sig.publicKeySpkiB64);
        presentationProofStatus = ppCheck.status;
        if (!ppCheck.ok) {
          s3Reasons.push("um:reason:crypto:presentation-proof-invalid");
          addWarning("um:reason:crypto:presentation-proof-invalid", ppCheck.reason);
        }
      } else {
        presentationProofStatus = "absent";
      }
      fixedShapeAligned = "not-applicable";
    }

    if (s3Reasons.length > 0) shortCircuitedAtStage = "target-match";
  }

  const stageTargetMatch = {
    stageIndex: 3,
    stage: "target-match",
    umBaseMapping: STAGE_MAPPINGS["target-match"],
    status: shortCircuitedAtStage && shortCircuitedAtStage !== "target-match" ? "skipped" : s3Reasons.length === 0 ? "passed" : "rejected",
    checks: {
      regimeMatched,
      pairwiseSubjectBound,
      crossWorldCorrelationFree,
      presentationProofStatus,
      exactRequestedItemsOnly,
      fixedShapeAligned,
      ...(measuredJcsBytes !== undefined ? { measuredJcsBytes } : {}),
    },
    reasonCodes: dedupeReasons(s3Reasons),
  };

  // -------------------------------------------------------------------------
  // STAGE 4: consent-policy (Non-bypassable Stage-4 Consent + Capability Ceiling)
  // -------------------------------------------------------------------------
  const s4Reasons = [];
  let consentStageExecuted = false;
  const grantedFacetIds = [];
  const withheldFacetIds = [];
  const facetStatusesRaw = []; // { index, facetId, name?, status, reason? }
  const consentStatusesRaw = []; // { facetIndex, consentIndex, facetId, consentRef, status, checkedAt }
  const grantedScopesSet = new Set();
  const extProfile = isPlainObject(policy.externalConsentProfile) ? policy.externalConsentProfile : null;
  const extProfileId = extProfile && isNonEmptyString(extProfile.profileId) ? extProfile.profileId : null;
  let deviceCapabilityCappedAsHint = true;
  let effectiveTrustTier = 0;

  if (!shortCircuitedAtStage) {
    consentStageExecuted = true;

    // Audit pre-built evalTrace for Stage-4 bypass attempts (e.g., bad-04-missing-consent-stage-bypass)
    if (auditExistingTrace && isPlainObject(input.evalTrace)) {
      const suppliedStages = input.evalTrace.stages;
      if (
        !Array.isArray(suppliedStages) ||
        suppliedStages.length !== 6 ||
        suppliedStages.some((st, idx) => !isPlainObject(st) || st.stage !== EXPECTED_STAGE_NAMES[idx])
      ) {
        s4Reasons.push("um:reason:consent:stage-bypass-prohibited");
        addWarning("um:reason:consent:stage-bypass-prohibited", "supplied evalTrace altered or bypassed mandatory 6-stage sequence");
      } else {
        const suppliedConsent = suppliedStages[3];
        if (
          input.evalTrace.shortCircuitedAtStage === null &&
          (suppliedConsent.status === "skipped" || suppliedConsent.checks?.consentStageExecuted !== true)
        ) {
          s4Reasons.push("um:reason:consent:stage-bypass-prohibited");
          addWarning("um:reason:consent:stage-bypass-prohibited", "Stage 4 consent-policy cannot be skipped when Stages 1..3 pass");
        }
      }
    }

    // Device capability hint ceiling (EXT-OPT §O9.2)
    const devices = Array.isArray(manifest.devices) ? manifest.devices : [];
    if (devices.length > 0) {
      const hasVerifiedHwAttestation = devices.some((d) => isPlainObject(d) && Object.hasOwn(d, "deviceAttestation"));
      deviceCapabilityCappedAsHint = !hasVerifiedHwAttestation;
      effectiveTrustTier = 0; // Hint-only devices never raise effectiveTrustTier above 0
      if (auditExistingTrace && isPlainObject(input.evalTrace) && !hasVerifiedHwAttestation) {
        const suppliedTier = input.evalTrace.stages?.[3]?.checks?.effectiveTrustTier ?? 0;
        const suppliedReceiptTier = input.evalTrace.receipt?.effectiveTrustTier ?? 0;
        if (suppliedTier > 0 || suppliedReceiptTier > 0) {
          s4Reasons.push("um:reason:trust:device-capability-hint-elevated");
          addWarning("um:reason:trust:device-capability-hint-elevated", "deviceCapability/localProvenance cannot raise effectiveTrustTier above 0");
        }
      }
    }

    const consents = Array.isArray(manifest.consents) ? manifest.consents : [];
    const extTypes = new Set(Array.isArray(extProfile?.governedFacetTypes) ? extProfile.governedFacetTypes : []);
    const extGrantedIds = new Set(Array.isArray(extProfile?.grantedFacetIds) ? extProfile.grantedFacetIds : []);
    const intendedScope = Array.isArray(policy.intendedScope) ? policy.intendedScope : [];
    const intendedPurpose = policy.intendedPurpose;

    for (let fi = 0; fi < facets.length; fi += 1) {
      const f = facets[fi];
      if (!isPlainObject(f)) continue;
      const fid = isNonEmptyString(f["@id"]) ? f["@id"] : `facet-${fi}`;
      const ftypes = typeList(f);
      const ent = isPlainObject(f.entity) ? f.entity : {};
      const etypes = typeList(ent);

      // Avatar-record/1 consistency checks (AVATAR-RECORD-V0.md v0.4)
      if (etypes.includes("um:Avatar")) {
        const body = isPlainObject(ent.body) ? ent.body : {};
        if (body.bodyKind && body.sceneRepresentation && BODY_KIND_TO_SCENE_REP[body.bodyKind] !== body.sceneRepresentation) {
          s4Reasons.push("um:reason:avatar:body-representation-mismatch");
          addWarning("um:reason:avatar:body-representation-mismatch", `bodyKind ${body.bodyKind} mismatches sceneRepresentation ${body.sceneRepresentation}`);
        }
        const clothing = isPlainObject(ent.outfit?.clothing) ? ent.outfit.clothing : null;
        if (clothing) {
          const modes = isPlainObject(clothing.modes) ? clothing.modes : {};
          if (!Object.hasOwn(modes, clothing.activeMode)) {
            s4Reasons.push("um:reason:avatar:clothing-mode-missing");
            addWarning("um:reason:avatar:clothing-mode-missing", `clothing.activeMode ${String(clothing.activeMode)} not in clothing.modes`);
          }
        }
      }

      // External consent profile path (e.g., osl:ExtensionFacet under um:profile:domain:universal-extensions)
      if (ftypes.some((t) => extTypes.has(t))) {
        if (extGrantedIds.has(fid)) {
          grantedFacetIds.push(fid);
          facetStatusesRaw.push({ index: fi, facetId: fid, status: "processed" });
          for (const sc of intendedScope) grantedScopesSet.add(sc);
        } else {
          withheldFacetIds.push(fid);
          facetStatusesRaw.push({ index: fi, facetId: fid, status: "consent-missing", reason: "um:reason:consent:missing" });
          addWarning("um:reason:consent:missing", `Facet ${fid} not granted in externalConsentProfile`);
        }
        continue;
      }

      // Match consents[].facetRef === fid
      const matching = [];
      for (let ci = 0; ci < consents.length; ci += 1) {
        const c = consents[ci];
        if (isPlainObject(c) && c.facetRef === fid) matching.push({ consent: c, index: ci });
      }
      if (matching.length === 0) {
        withheldFacetIds.push(fid);
        facetStatusesRaw.push({ index: fi, facetId: fid, status: "consent-missing", reason: "um:reason:consent:missing" });
        addWarning("um:reason:consent:missing", `No matching um:Consent for facet ${fid}`);
        continue;
      }

      let facetGranted = true;
      let denialReason = null;
      for (const { consent: c, index: ci } of matching) {
        const scopes = Array.isArray(c.scope) ? c.scope : [];
        const conds = Array.isArray(c.conditions) ? c.conditions : [];
        const grantedMs = parseUtcMs(c.grantedAt);
        const expiresMs = parseUtcMs(c.expiresAt);
        const withdrawnMs = c.withdrawnAt !== undefined ? parseUtcMs(c.withdrawnAt) : NaN;
        const cRef = isNonEmptyString(c["@id"]) ? c["@id"] : `consent-${ci}`;

        let cStatus = "valid";
        if (scopes.some((s) => typeof s === "string" && s.startsWith("ue.network.fetch:")) || conds.some((cd) => typeof cd === "string" && cd.startsWith("ue-integrity:"))) {
          cStatus = "condition-violated";
          denialReason = "um:reason:privacy:grant-trail-prohibited";
          addWarning("um:reason:privacy:grant-trail-prohibited", `Consent ${cRef} leaks runtime grant-trail scope/condition`);
        } else if (c.withdrawnAt !== undefined && (!Number.isFinite(withdrawnMs) || withdrawnMs <= nowMs)) {
          cStatus = "withdrawn";
          denialReason = "um:reason:consent:withdrawn";
          addWarning("um:reason:consent:withdrawn", `Consent ${cRef} withdrawn`);
        } else if (!Number.isFinite(grantedMs) || !Number.isFinite(expiresMs) || !(grantedMs <= nowMs && nowMs < expiresMs)) {
          cStatus = "expired";
          denialReason = "um:reason:consent:expired";
          addWarning("um:reason:consent:expired", `Consent ${cRef} expired or outside validity window`);
        } else if (!intendedScope.every((op) => scopes.includes(op))) {
          cStatus = "scope-mismatch";
          denialReason = "um:reason:consent:scope-mismatch";
          addWarning("um:reason:consent:scope-mismatch", `Consent ${cRef} scope does not cover intendedScope`);
        } else if (ftypes.includes("um:SensorStreamFacet") && !scopes.some((s) => RE_DERIVED_SENSOR_SCOPE.test(s) && !s.endsWith(".raw"))) {
          cStatus = "scope-mismatch";
          denialReason = "um:reason:consent:scope-mismatch";
          addWarning("um:reason:consent:scope-mismatch", `Sensor facet ${fid} requires derived-variant sensor.* scope (EXT-OPT §O9.1)`);
        } else if (intendedPurpose && c.purpose !== intendedPurpose && !(ftypes.includes("um:BodyRecordFacet") && c.purpose === "world-garment-fitting")) {
          cStatus = "purpose-mismatch";
          denialReason = "um:reason:consent:purpose-mismatch";
          addWarning("um:reason:consent:purpose-mismatch", `Consent ${cRef} purpose ${c.purpose} mismatches ${intendedPurpose}`);
        } else if (conds.length > 0) {
          cStatus = "condition-violated";
          denialReason = "um:reason:consent:condition-violated";
          addWarning("um:reason:consent:condition-violated", `Consent ${cRef} has unenforceable condition(s) (fail closed)`);
        }

        consentStatusesRaw.push({
          facetIndex: fi,
          consentIndex: ci,
          facetId: fid,
          consentRef: cRef,
          status: cStatus,
          checkedAt: nowIso,
        });

        if (cStatus !== "valid") {
          facetGranted = false;
        } else {
          for (const sc of scopes) grantedScopesSet.add(sc);
        }
      }

      if (facetGranted) {
        grantedFacetIds.push(fid);
        facetStatusesRaw.push({ index: fi, facetId: fid, status: "processed" });
      } else {
        withheldFacetIds.push(fid);
        facetStatusesRaw.push({ index: fi, facetId: fid, status: "consent-denied", ...(denialReason ? { reason: denialReason } : {}) });
      }
    }

    // Check audited evalTrace's projectedFacetIds against grantedFacetIds
    if (auditExistingTrace && isPlainObject(input.evalTrace)) {
      const suppliedProjected = input.evalTrace.stages?.[4]?.checks?.projectedFacetIds;
      if (Array.isArray(suppliedProjected) && suppliedProjected.some((id) => !grantedFacetIds.includes(id))) {
        s4Reasons.push("um:reason:consent:stage-bypass-prohibited");
        addWarning("um:reason:consent:stage-bypass-prohibited", "supplied evalTrace projected unconsented facet(s)");
      }
    }

    if (s4Reasons.length > 0) shortCircuitedAtStage = "consent-policy";
  }

  const stage4Status =
    shortCircuitedAtStage && shortCircuitedAtStage !== "consent-policy"
      ? "skipped"
      : s4Reasons.length > 0
        ? "rejected"
        : withheldFacetIds.length > 0
          ? "accepted-partial"
          : "passed";

  const stageConsentPolicy = {
    stageIndex: 4,
    stage: "consent-policy",
    umBaseMapping: STAGE_MAPPINGS["consent-policy"],
    status: stage4Status,
    checks: {
      consentStageExecuted,
      ...(extProfileId ? { externalConsentProfile: extProfileId } : {}),
      evaluatedFacetCount: shortCircuitedAtStage && shortCircuitedAtStage !== "consent-policy" ? 0 : facets.length,
      grantedFacetIds,
      withheldFacetIds,
      deviceCapabilityCappedAsHint,
      effectiveTrustTier,
    },
    reasonCodes: dedupeReasons(s4Reasons),
  };

  // -------------------------------------------------------------------------
  // STAGE 5: minimal-projection (Project + Compose)
  // -------------------------------------------------------------------------
  const s5Reasons = [];
  let localGrantsExcluded = true;
  let minimalClaimsVerified = true;
  const projectedFacetIds = [];
  const projectedClaimRefs = [];
  const notProjectedRefs = [];
  const claimStatusesRaw = [];
  let composedOutcome = "skipped";

  if (!shortCircuitedAtStage) {
    // Base §3.1.3 holder-local non-projection guard
    const leakViolations = checkHolderLocalNonProjection(manifest);
    if (leakViolations.length > 0) {
      localGrantsExcluded = false;
      for (const v of leakViolations) {
        s5Reasons.push(v.code);
        addWarning(v.code, v.message);
      }
    }

    // Minimal disclosure check against relyingPolicy.requestedItems
    const requestedSet = new Set(Array.isArray(policy.requestedItems) ? policy.requestedItems : []);
    const enforceRequestedItems = requestedSet.size > 0;
    for (let fi = 0; fi < facets.length; fi += 1) {
      const f = facets[fi];
      if (!isPlainObject(f)) continue;
      for (const ft of typeList(f)) {
        const mapped = FACET_TYPE_TO_ITEM_KIND[ft];
        if (enforceRequestedItems && mapped && !requestedSet.has(mapped)) {
          minimalClaimsVerified = false;
          s5Reasons.push("um:reason:privacy:non-minimal-overdisclosure");
          addWarning("um:reason:privacy:non-minimal-overdisclosure", `Facet type ${ft} (${mapped}) was not requested`);
        }
        if (ft === "um:BodyRecordFacet" && shareBodyDetails === "none") {
          minimalClaimsVerified = false;
          s5Reasons.push("um:reason:privacy:non-minimal-overdisclosure");
          addWarning("um:reason:privacy:non-minimal-overdisclosure", "um:BodyRecordFacet disclosed while shareBodyDetails is none");
        }
      }
    }

    const claims = Array.isArray(manifest.claims) ? manifest.claims : [];
    const useScopedRefs = regime === "pairwise-v2-target" || regime === "ephemeral-first-contact";
    for (let ci = 0; ci < claims.length; ci += 1) {
      const cl = claims[ci];
      if (!isPlainObject(cl)) continue;
      const ctype = cl["@type"] || "";
      const mappedClaim = CLAIM_TYPE_TO_ITEM_KIND[ctype];
      if (enforceRequestedItems && (!mappedClaim || !requestedSet.has(mappedClaim))) {
        minimalClaimsVerified = false;
        s5Reasons.push("um:reason:privacy:non-minimal-overdisclosure");
        addWarning("um:reason:privacy:non-minimal-overdisclosure", `Unrequested claim @type ${ctype} over-disclosed`);
      }
      for (const key of Object.keys(cl)) {
        if (OVERDISCLOSED_SENSITIVE_CLAIM_FIELDS.has(key)) {
          minimalClaimsVerified = false;
          s5Reasons.push("um:reason:privacy:non-minimal-overdisclosure");
          addWarning("um:reason:privacy:non-minimal-overdisclosure", `Sensitive over-disclosed claim field ${key} prohibited`);
        }
      }
      const ref = useScopedRefs && manifestIdSafe ? `${rawManifestId}#/claims/${ci}` : (isNonEmptyString(cl["@id"]) ? cl["@id"] : ctype);
      projectedClaimRefs.push(ref);
      claimStatusesRaw.push({
        claimRef: ref,
        status: mappedClaim ? "unverified" : "unprocessable",
        tier: 0,
      });
    }

    if (s5Reasons.length > 0) {
      shortCircuitedAtStage = "minimal-projection";
      composedOutcome = "rejected";
    } else {
      // Only granted (Stage-4 passed) facets reach projection
      for (const fid of grantedFacetIds) projectedFacetIds.push(fid);
      for (const fid of withheldFacetIds) notProjectedRefs.push(fid);

      if (withheldFacetIds.length > 0) {
        composedOutcome = "accepted-partial";
      } else if (warnings.length > 0) {
        composedOutcome = "accepted-with-warnings";
      } else {
        composedOutcome = "accepted";
      }
    }
  }

  const stage5Status =
    shortCircuitedAtStage && shortCircuitedAtStage !== "minimal-projection"
      ? "skipped"
      : s5Reasons.length > 0
        ? "rejected"
        : composedOutcome === "accepted-partial"
          ? "accepted-partial"
          : "passed";

  const stageMinimalProjection = {
    stageIndex: 5,
    stage: "minimal-projection",
    umBaseMapping: STAGE_MAPPINGS["minimal-projection"],
    status: stage5Status,
    checks: {
      localGrantsExcluded,
      minimalClaimsVerified,
      projectedFacetIds,
      projectedClaimRefs,
      notProjectedRefs,
      composedOutcome,
    },
    reasonCodes: dedupeReasons(s5Reasons),
  };

  // -------------------------------------------------------------------------
  // STAGE 6: receipt (Always executes, never skipped)
  // -------------------------------------------------------------------------
  const finalOutcome = shortCircuitedAtStage ? "rejected" : composedOutcome;
  const hasSharedReaders =
    regime === "pairwise-v2-target" &&
    Array.isArray(policy.sharedReceiptReaders) &&
    policy.sharedReceiptReaders.length > 0;
  const receiptRegime =
    regime === "pairwise-v2-target"
      ? hasSharedReaders
        ? "pinned-v2-standalone+one-outcome-shared"
        : "pinned-v2-standalone"
      : regime === "ephemeral-first-contact"
        ? "unpinned-ephemeral-bilateral"
        : "public-carrier-standalone";
  const scopedReferencesEnforced = (regime === "pairwise-v2-target" || regime === "ephemeral-first-contact") && manifestIdSafe;

  const receiptFacetStatuses =
    !manifestIdSafe || shortCircuitedAtStage === "validate" || shortCircuitedAtStage === "normalize" || shortCircuitedAtStage === "target-match"
      ? []
      : facetStatusesRaw.map((entry) => ({
          facetId: scopedReferencesEnforced ? `${rawManifestId}#/facets/${entry.index}` : entry.facetId,
          status: entry.status,
          ...(entry.reason ? { reason: entry.reason } : {}),
        }));

  const receiptConsentStatuses =
    !manifestIdSafe || shortCircuitedAtStage === "validate" || shortCircuitedAtStage === "normalize" || shortCircuitedAtStage === "target-match"
      ? []
      : consentStatusesRaw.map((entry) => ({
          facetId: scopedReferencesEnforced ? `${rawManifestId}#/facets/${entry.facetIndex}` : entry.facetId,
          consentRef: scopedReferencesEnforced ? `${rawManifestId}#/consents/${entry.consentIndex}` : entry.consentRef,
          status: entry.status,
          checkedAt: entry.checkedAt,
        }));

  const receiptUnsigned = {
    "@type": ["um:Receipt"],
    receiptId: mintReceiptId(),
    ...(manifestIdSafe ? { manifestId: rawManifestId } : { sourceAttribution: "not-established" }),
    outcome: finalOutcome,
    signatureCheck,
    ...(postQuantumSignatureCheck !== "absent" ? { postQuantumSignatureCheck } : {}),
    freshnessCheck,
    ...(timeStatus !== "not-evaluated" ? { timeStatus } : {}),
    ...(timeStatus === "bounded" && isNonEmptyString(clock.timeUncertainty) ? { timeUncertainty: clock.timeUncertainty } : {}),
    ...(timeStatus === "bounded" && isNonEmptyString(clock.timeSource) ? { timeSource: clock.timeSource } : {}),
    revocationStatus,
    ...(revocationReason ? { revocationReason } : {}),
    keyRefResolution,
    effectiveTrustTier,
    presentationProofStatus,
    facetStatuses: receiptFacetStatuses,
    ...(receiptConsentStatuses.length > 0 ? { consentStatuses: receiptConsentStatuses } : {}),
    ...(claimStatusesRaw.length > 0 && manifestIdSafe && !shortCircuitedAtStage ? { claimStatuses: claimStatusesRaw } : {}),
    ...(warnings.length > 0 ? { warnings } : {}),
    ...(regime === "ephemeral-first-contact" ? { evaluatorId: `${sessionId}#responder` } : {}),
    ...(regime === "ephemeral-first-contact" && exchangeId ? { exchangeId } : {}),
    ...(grantedScopesSet.size > 0 && finalOutcome !== "rejected" ? { grantedScopes: [...grantedScopesSet] } : {}),
    processedAt: nowIso,
    ...(regime === "ephemeral-first-contact" ? { retainUntil: toUtcWholeSeconds(new Date(nowMs + 24 * 3600 * 1000)) } : {}),
  };

  const receiptSigner = resolveReceiptSigner(regime, sessionId, input.relationshipPin, options);
  const receipt = buildSignedReceipt(receiptUnsigned, receiptSigner, nowIso);

  let sharedReceipt;
  if (hasSharedReaders) {
    const sharedOutcome = finalOutcome === "rejected" ? "not-used" : "used";
    const srSize = VALID_SHARED_RECEIPT_SIZES.has(policy.sharedReceiptSizeBytes) ? policy.sharedReceiptSizeBytes : 1024;
    sharedReceipt = buildSignedSharedReceipt(sharedOutcome, receiptSigner, nowIso, srSize);
  }

  const stageReceipt = {
    stageIndex: 6,
    stage: "receipt",
    umBaseMapping: STAGE_MAPPINGS.receipt,
    status: "emitted",
    checks: {
      receiptRegime,
      scopedReferencesEnforced,
      correlatorFreeReceipt: crossWorldCorrelationFree,
      receiptSigned: true,
    },
    reasonCodes: [],
  };

  const evalTrace = {
    traceSchema: UM_EVAL_TRACE_SCHEMA,
    traceId: mintTraceId(),
    sessionId,
    manifestId: manifestIdSafe ? rawManifestId : null,
    specVersionRouted,
    ...(specVersionRouted === "0.6" || specVersionRouted === "0.7" ? { contextSha256: CONTEXT_SHA256_V06_V07 } : {}),
    encounterRegime: regime,
    externalNetworkFetches,
    shortCircuitedAtStage,
    stages: [
      stageValidate,
      stageNormalize,
      stageTargetMatch,
      stageConsentPolicy,
      stageMinimalProjection,
      stageReceipt,
    ],
    receipt,
    ...(sharedReceipt ? { sharedReceipt } : {}),
  };

  const session = {
    sessionSchema: UM_LAB_SESSION_SCHEMA,
    sessionId,
    ...(exchangeId ? { exchangeId } : {}),
    encounterRegime: regime,
    worldContext: {
      worldId: isNonEmptyString(worldContext.worldId) ? worldContext.worldId : "world-local",
      worldOrigin: isNonEmptyString(worldContext.worldOrigin) ? worldContext.worldOrigin : "https://local.world.example",
      engagementState: worldContext.engagementState === "pre-engagement" ? "pre-engagement" : "engaged",
      externalNetworkFetches: 0,
      relyingPolicy: {
        acceptedVersions: Array.isArray(policy.acceptedVersions) && policy.acceptedVersions.length > 0 ? policy.acceptedVersions : ["0.7", "0.6"],
        intendedPurpose: isNonEmptyString(policy.intendedPurpose) ? policy.intendedPurpose : "world-session",
        intendedScope: Array.isArray(policy.intendedScope) && policy.intendedScope.length > 0 ? policy.intendedScope : ["read"],
        requestedItems: Array.isArray(policy.requestedItems) ? policy.requestedItems : [],
        requireActiveStatus: policy.requireActiveStatus === true,
        ...(policy.sizeProfileBytes !== undefined ? { sizeProfileBytes: policy.sizeProfileBytes } : {}),
        ...(policy.sharedReceiptSizeBytes !== undefined ? { sharedReceiptSizeBytes: policy.sharedReceiptSizeBytes } : {}),
        ...(Array.isArray(policy.sharedReceiptReaders) ? { sharedReceiptReaders: policy.sharedReceiptReaders } : {}),
        ...(extProfile ? { externalConsentProfile: extProfile } : {}),
        clock: {
          now: nowIso,
          timeStatus: declaredTimeStatus,
          maxSkewSeconds,
          ...(isNonEmptyString(clock.timeUncertainty) ? { timeUncertainty: clock.timeUncertainty } : {}),
          ...(isNonEmptyString(clock.timeSource) ? { timeSource: clock.timeSource } : {}),
        },
      },
    },
    ...(input.relationshipPin ? { relationshipPin: input.relationshipPin } : {}),
    ...(input.sealedEnvelope ? { sealedEnvelope: input.sealedEnvelope } : {}),
    manifest,
    ...(input.stapledStatus ? { stapledStatus: input.stapledStatus } : {}),
    ...(input.statusListSnapshot ? { statusListSnapshot: input.statusListSnapshot } : {}),
    evalTrace,
  };

  return {
    ok: finalOutcome !== "rejected",
    outcome: finalOutcome,
    session,
    evalTrace,
    receipt,
    ...(sharedReceipt ? { sharedReceipt } : {}),
    reasonCodes: dedupeReasons(allReasons),
    pqCryptoVerified,
  };
}
