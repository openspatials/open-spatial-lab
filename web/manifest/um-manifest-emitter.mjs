// Universal Manifest v0.6.0 / v0.7 JSON-LD emitter (pairwise v2 + ephemeral first-contact + public-carrier).
//
// Emits schema-valid Universal Manifest v0.7 (default) and v0.6 envelopes backed by
// @universal-manifest/core (#universal-manifest) and the 6-stage Lab evaluator (#um-lab-evaluator):
//   - Default wire "0.7" (@context: ["https://universalmanifest.net/ns/v0.7"]), optional "0.6".
//   - Encounter regimes: "pairwise-v2-target" (urn:um:pairwise:<43-b64u>, ES256 + ML-DSA-65 +
//     did-auth presentationProof + fixed-shape padding + hybrid JWE sealing),
//     "ephemeral-first-contact" (urn:um:ephemeral:<43-b64u>, single-use Ed25519/ES256 + did-auth),
//     and "public-carrier" (0.6 or 0.7 venue/extension carriers).
//   - Fresh >=128-bit non-UUID handles (tag:universalmanifest.net,2026:h:<43-b64u>) and
//     whole-second UTC Z timestamps.
//   - Per-facet um:Consent emission and pre-sign Base §3.1.3 holder-local non-projection guard.
//   - Fixed signing-input exclusion set across manifestVersion 0.4, 0.5, 0.6, and 0.7.

import {
  UM_V07_CONTEXT,
  UM_V06_CONTEXT,
  UM_V07_MANIFEST_VERSION,
  UM_V06_MANIFEST_VERSION,
  CONTEXT_SHA256_V06_V07,
  UM_FACET_TYPE,
  UM_ENTITY_TYPE,
  makeAvatarDefinition,
  validateAvatarDefinition,
  makeLoadingPointer,
  validateLoadingPointer,
  makeAvatarRecordFacet,
  makeUserPreferencesFacet,
  makeContinuityFacet,
  makeConsentEntry,
} from "./interfaces.mjs";
import { buildRp1Section } from "./rp1-model.mjs";
import { jcsCanonicalizeToBytes } from "../signing/jcs-rfc8785.mjs";
import { findUnsafeNumber } from "../signing/ijson.mjs";
import {
  generateKeyPair,
  signBytes,
  derivePublicKeyRaw,
  rawPublicKeyToSpki,
  bytesToBase64,
  bytesToBase64Url,
} from "../signing/ed25519.mjs";
import { publicKeyToDidKey } from "../signing/did.mjs";
import { verifySignatureV06V07 } from "../signing/um-signature-profile-a.mjs";
import {
  canonicalizeJcsV06,
  makeRelationshipRecordV07,
  pinnedKeyRecordDigestV06,
  sharedRelationshipValuesV07,
  sealDocumentV07,
  generateEd25519KeyPair,
  generateEs256KeyPair,
  generateMlDsa65KeyPair,
  signEd25519Raw,
  signEs256Raw,
  signMlDsa65Pure,
  bytesToBase64Url as coreBytesToBase64Url,
  base64UrlToBytes as coreBase64UrlToBytes,
  sha256Bytes as coreSha256Bytes,
  randomBytes as coreRandomBytes,
  seededStepSourceV06,
  concatBytes,
} from "#universal-manifest";
import {
  UM_LAB_SESSION_SCHEMA,
  checkHolderLocalNonProjection,
  evaluateLabManifestSession,
  mintFreshHandle,
  mintSessionId,
  mintExchangeId,
  mintEphemeralSubject,
  toUtcWholeSeconds,
  stripManifestForSigning,
  buildPresentationProofInput,
  padToExactJcsBytes,
  jcsBytes,
  signPayloadBytes,
} from "#um-lab-evaluator";

export const UM_MANIFEST_EMITTER_VERSION = "v0.7-runtime-v2";

const SIGNING_INPUT_ALWAYS_EXCLUDED = ["signature"];
const SIGNING_INPUT_V04_PLUS_EXCLUDED = ["presentationProof", "postQuantumSignature"];
const SIGNING_EXCLUDED_VERSIONS = new Set(["0.4", "0.5", "0.6", "0.7"]);
const SIG_PLACEHOLDER_86 = "A".repeat(86);
const MLDSA_PLACEHOLDER_4412 = "A".repeat(4412);
const TEXT_ENCODER = new TextEncoder();

export const UM_MANIFEST_EMISSION = Object.freeze({
  standard: "Universal Manifest v0.7 (Pairwise v2) / v0.6.0 Core",
  context: UM_V07_CONTEXT,
  contextV06: UM_V06_CONTEXT,
  contextSha256: CONTEXT_SHA256_V06_V07,
  manifestVersion: UM_V07_MANIFEST_VERSION,
  supportedVersions: Object.freeze([UM_V07_MANIFEST_VERSION, UM_V06_MANIFEST_VERSION]),
  schema_valid_v07: true,
  signature_profiles: Object.freeze([
    "A (Ed25519 prime-order §1.6.1.1 + JCS-RFC8785)",
    "B (ES256 raw R||S §O15 + JCS-RFC8785)",
    "PQ (ML-DSA-65 conjunctive postQuantumSignature)",
  ]),
  signed: true,
  evaluator_pipeline: "um-eval-trace/1 (6-stage deterministic fail-closed evaluator)",
  live_signing_wired: true,
  full_conformance: false,
  scope_boundary:
    "Universal Manifest v0.7 / v0.6.0 emission with pairwise v2 target presentations, ephemeral first-contact, " +
    "avatar-record/1 facets, per-facet um:Consent, Base §3.1.3 outbound non-projection guard, and deterministic " +
    "6-stage Lab evaluation (um-lab-session/1, um-eval-trace/1). Does not claim institutional ratification.",
});

// ---------------------------------------------------------------------------
// Pairwise v2 relationship derivation (Base §2.6, §7.1.3)
// ---------------------------------------------------------------------------

/**
 * Derive a fresh, world-isolated UM v0.7 version-2 pinned key record and key material.
 * Two worlds never share subject, signing key, keyAgreement kid/p256/mlkem768, PQ key,
 * mailbox, or generation (verified via sharedRelationshipValuesV07).
 */
export function derivePairwiseRelationshipV2({
  seed,
  stepIndex = 0,
  issuedAt,
  mailboxBase = "https://mailbox.world.example/v2/in",
  localWorldLabel = "world-local",
} = {}) {
  const randomFn =
    seed instanceof Uint8Array
      ? seededStepSourceV06(seed, stepIndex).random
      : (length) => coreRandomBytes(length);
  const ts = toUtcWholeSeconds(issuedAt || new Date());
  const cleanMailbox = String(mailboxBase).replace(/\/+$/, "");
  const created = makeRelationshipRecordV07(randomFn, { issuedAt: ts, mailboxBase: cleanMailbox });
  const recordDigest = pinnedKeyRecordDigestV06(created.record);
  const recipientKid =
    created.record.keyAgreement?.kid ||
    coreBytesToBase64Url(coreSha256Bytes(TEXT_ENCODER.encode(`um:v07:hint:${recordDigest}`)));
  return {
    localWorldLabel,
    record: created.record,
    recordDigest,
    pairwiseSubject: created.record.subject,
    recipientKid,
    mailbox: created.record.mailbox,
    generation: created.record.generation,
    keys: created.keys,
  };
}

export { sharedRelationshipValuesV07 };

// ---------------------------------------------------------------------------
// Core manifest builder (defaults to UM v0.7; never derives DID from continuityId)
// ---------------------------------------------------------------------------

export function buildManifest(state) {
  const s = state && typeof state === "object" ? state : {};
  const regime = ["pairwise-v2-target", "ephemeral-first-contact", "public-carrier"].includes(s.encounterRegime)
    ? s.encounterRegime
    : s.relationshipPin
      ? "pairwise-v2-target"
      : "ephemeral-first-contact";

  const version = s.manifestVersion === UM_V06_MANIFEST_VERSION ? UM_V06_MANIFEST_VERSION : UM_V07_MANIFEST_VERSION;
  const contextUri = version === UM_V06_MANIFEST_VERSION ? UM_V06_CONTEXT : UM_V07_CONTEXT;
  const issuedAt = toUtcWholeSeconds(s.issuedAt || new Date());
  const ttl = Number.isFinite(Number(s.ttlSeconds)) ? Number(s.ttlSeconds) : 3600;
  const expiresAt = toUtcWholeSeconds(new Date(Date.parse(issuedAt) + ttl * 1000));

  const subject = resolveSubjectForRegime(s, regime);
  const manifestId =
    typeof s.id === "string" && s.id.length > 0 && !s.id.startsWith("urn:uuid:")
      ? s.id
      : mintFreshHandle();

  const keyRef =
    typeof s.keyRef === "string" && s.keyRef.length > 0
      ? s.keyRef
      : regime === "pairwise-v2-target"
        ? `${subject}#signing`
        : regime === "ephemeral-first-contact"
          ? `${subject}#ephemeral-1`
          : `${subject}#carrier-key-1`;

  const types = regime === "pairwise-v2-target" ? ["um:Manifest", "um:TargetPresentation"] : ["um:Manifest"];
  const manifest = {
    "@context": [contextUri],
    "@id": manifestId,
    "@type": types,
    manifestVersion: version,
    subject,
    issuedAt,
    expiresAt,
  };

  if (Number.isInteger(s.requiredTrustTier)) {
    manifest.requiredTrustTier = s.requiredTrustTier;
  }

  const facets = [];
  const consents = [];
  const consentScope = Array.isArray(s.consentScope) && s.consentScope.length > 0 ? s.consentScope.slice() : ["read", "display"];
  const consentPurpose =
    typeof s.consentPurpose === "string" && s.consentPurpose.length > 0
      ? s.consentPurpose
      : regime === "pairwise-v2-target"
        ? "world-session-avatar-presentation"
        : "world-crossing-arrival";

  // 1) Explicit pre-built facets (caller-supplied v0.7 facets)
  if (Array.isArray(s.facets)) {
    for (const f of s.facets) {
      if (f && typeof f === "object") facets.push(f);
    }
  }

  // 2) Avatar facet -> avatar-record/1 um:AvatarFacet (poseRef moved to um:Continuity per AVATAR-RECORD-V0 §7)
  let extractedPoseRef = typeof s.poseRef === "string" ? s.poseRef : null;
  if (s.avatar) {
    const def = looksLikeAvatarDefinition(s.avatar) ? s.avatar : makeAvatarDefinition(s.avatar);
    const check = validateAvatarDefinition(def);
    if (check.valid) {
      if (!extractedPoseRef && typeof def.poseRef === "string") extractedPoseRef = def.poseRef;
      const avatarFacetId = mintFreshHandle();
      const avatarEntityId = mintFreshHandle();
      const avatarFacet = makeAvatarRecordFacet({
        facetId: avatarFacetId,
        entityId: avatarEntityId,
        avatarId: def.avatarId,
        displayName: def.displayName || def.avatarId,
        shareBodyDetails: s.shareBodyDetails || "none",
        modelFiles: Array.isArray(s.avatar.modelFiles) ? s.avatar.modelFiles : [],
        body: s.avatar.body || {},
        outfit: s.avatar.outfit,
        ownerPrefers: s.avatar.ownerPrefers,
        requiredTrustTier: def.requiredTrustTier,
      });
      facets.push(avatarFacet);
    }
  }

  // 3) Continuity facet (carries handoffId, sourceLocationId, targetLocationId, and poseRef)
  const hasContinuity =
    s.handoffId != null || s.sourceLocationId != null || s.targetLocationId != null || extractedPoseRef != null;
  if (hasContinuity && !facets.some((f) => Array.isArray(f["@type"]) && f["@type"].includes("um:ContinuityFacet"))) {
    facets.push(
      makeContinuityFacet({
        facetId: mintFreshHandle(),
        entityId: mintFreshHandle(),
        handoffId: s.handoffId != null ? String(s.handoffId) : undefined,
        sourceLocationId: s.sourceLocationId != null ? String(s.sourceLocationId) : undefined,
        targetLocationId: s.targetLocationId != null ? String(s.targetLocationId) : undefined,
        poseRef: extractedPoseRef || undefined,
      })
    );
  }

  // 4) Portable preferences facet
  if (s.preferences && typeof s.preferences === "object") {
    facets.push(
      makeUserPreferencesFacet({
        facetId: mintFreshHandle(),
        entityId: mintFreshHandle(),
        displayName: s.preferences.displayName || s.avatar?.displayName || "Visitor",
        preferredHeight_m: s.preferences.preferredHeight_m ?? 1.68,
        shareBodyDetails: s.preferences.shareBodyDetails || s.shareBodyDetails || "none",
        preferredViewRung: s.preferences.preferredViewRung,
        language: s.preferences.language,
      })
    );
  }

  if (facets.length > 0) manifest.facets = facets;

  if (Array.isArray(s.claims) && s.claims.length > 0) {
    manifest.claims = s.claims.slice();
  }

  // 5) Per-facet um:Consent entries (Base §1.4.4 / Stage 4 non-bypassable consent)
  if (Array.isArray(s.consents)) {
    for (const c of s.consents) {
      if (c && typeof c === "object") consents.push(c);
    }
  }
  const coveredRefs = new Set(consents.map((c) => c.facetRef));
  if (s.autoEmitConsents !== false) {
    for (const f of facets) {
      const fid = f?.["@id"];
      if (!fid || coveredRefs.has(fid)) continue;
      // Skip external-consent-governed extension facets when explicitly marked
      if (Array.isArray(f["@type"]) && f["@type"].includes("osl:ExtensionFacet") && regime === "public-carrier") continue;
      const isBodyFacet = Array.isArray(f["@type"]) && f["@type"].includes("um:BodyRecordFacet");
      consents.push(
        makeConsentEntry({
          consentId: mintFreshHandle(),
          facetRef: fid,
          scope: consentScope,
          purpose: isBodyFacet ? "world-garment-fitting" : consentPurpose,
          grantedAt: issuedAt,
          expiresAt,
        })
      );
      coveredRefs.add(fid);
    }
  }
  if (consents.length > 0) manifest.consents = consents;

  // 6) Pointers (statusAuthority + loading pointers)
  const pointers = Array.isArray(s.pointers) ? s.pointers.slice() : [];
  if (s.statusAuthority && typeof s.statusAuthority === "object") {
    pointers.push({
      "@id": s.statusAuthority["@id"] || mintFreshHandle(),
      "@type": "um:statusAuthority",
      target: s.statusAuthority.target,
      algorithm: s.statusAuthority.algorithm || "Ed25519",
      publicKeySpkiB64: s.statusAuthority.publicKeySpkiB64,
      ...(s.statusAuthority.revocationCursor ? { revocationCursor: s.statusAuthority.revocationCursor } : {}),
    });
  }
  if (s.loading) {
    const ptr = looksLikeLoadingPointer(s.loading) ? s.loading : makeLoadingPointer(s.loading);
    if (validateLoadingPointer(ptr).valid) pointers.push(loadingPointerFromInterface(ptr, expiresAt));
  }
  if (Array.isArray(s.loadingPointers)) {
    for (const raw of s.loadingPointers) {
      if (!raw) continue;
      const ptr = looksLikeLoadingPointer(raw) ? raw : makeLoadingPointer(raw);
      if (validateLoadingPointer(ptr).valid) pointers.push(loadingPointerFromInterface(ptr, expiresAt));
    }
  }
  if (pointers.length > 0) manifest.pointers = pointers;

  if (Array.isArray(s.devices) && s.devices.length > 0) {
    manifest.devices = s.devices.slice();
  }

  if (s.actorState && typeof s.actorState === "object") {
    manifest.actorState = {
      principal: s.actorState.principal || subject,
      ...(s.actorState.executor ? { executor: s.actorState.executor } : {}),
    };
  } else if (typeof s.pilot === "string" && ["human", "agent", "hybrid"].includes(s.pilot)) {
    manifest.actorState = {
      principal: subject,
      executor: { type: s.pilot },
    };
  }

  // Optional RP1 section integration
  if (s.rp1 && typeof s.rp1 === "object") {
    const rp1 = buildRp1Section(s.rp1, {
      issuedAt,
      ttlSeconds: ttl,
      ...(s.rp1Options && typeof s.rp1Options === "object" ? s.rp1Options : {}),
    });
    if (rp1) {
      if (Array.isArray(rp1.facets) && rp1.facets.length > 0) manifest.facets = [...(manifest.facets || []), ...rp1.facets];
      if (Array.isArray(rp1.pointers) && rp1.pointers.length > 0) manifest.pointers = [...(manifest.pointers || []), ...rp1.pointers];
      if (Array.isArray(rp1.consents) && rp1.consents.length > 0) manifest.consents = [...(manifest.consents || []), ...rp1.consents];
    }
  }

  const alg = s.signatureAlgorithm || (regime === "pairwise-v2-target" ? "ES256" : "Ed25519");
  manifest.signature = {
    algorithm: alg,
    canonicalization: "JCS-RFC8785",
    keyRef,
    ...(s.statusAuthority?.target ? { statusRef: s.statusAuthority.target } : {}),
    ...(s.statusAuthority?.revocationCursor ? { revocationCursor: s.statusAuthority.revocationCursor } : {}),
  };

  return manifest;
}

// ---------------------------------------------------------------------------
// Signing & Verification (Ed25519 §1.6.1.1, ES256 §O15, ML-DSA-65, did-auth)
// ---------------------------------------------------------------------------

/**
 * Build and sign a UM v0.7 (or v0.6) manifest with pre-sign Base §3.1.3 non-projection guard,
 * optional ES256 + ML-DSA-65 co-signature, did-auth presentationProof, and exact fixed-shape padding.
 */
export async function buildAndSignManifest(state, options = {}) {
  if (options.sign === false) {
    return { manifest: buildManifest(state), signed: false, keyPair: null, signingInputBytes: null, didKey: null };
  }

  const s = state && typeof state === "object" ? { ...state } : {};
  const regime = ["pairwise-v2-target", "ephemeral-first-contact", "public-carrier"].includes(s.encounterRegime)
    ? s.encounterRegime
    : s.relationshipPin
      ? "pairwise-v2-target"
      : "ephemeral-first-contact";
  s.encounterRegime = regime;

  const alg = options.algorithm || s.signatureAlgorithm || (regime === "pairwise-v2-target" ? "ES256" : "Ed25519");
  s.signatureAlgorithm = alg;

  let keyPair;
  let didKey = null;
  let publicKeySpkiB64;
  let signFn;

  if (alg === "ES256") {
    keyPair = options.keyPair || generateEs256KeyPair();
    publicKeySpkiB64 = keyPair.publicKeySpkiB64;
    const scalar = keyPair.secretKey instanceof Uint8Array ? keyPair.secretKey : keyPair.scalar;
    signFn = async (bytes) => signEs256Raw(bytes, scalar);
  } else {
    const canUseWebCrypto = Boolean(globalThis.crypto && globalThis.crypto.subtle);
    keyPair = options.keyPair || (canUseWebCrypto ? await generateKeyPair() : generateEd25519KeyPair());
    const privateKeyInput = pickPrivateKeyInput(keyPair);
    if (typeof keyPair.publicKeySpkiB64 === "string" && keyPair.publicKeySpkiB64.length > 0) {
      publicKeySpkiB64 = keyPair.publicKeySpkiB64;
    } else {
      const spkiBytes = await resolvePublicKeySpki(keyPair);
      publicKeySpkiB64 = bytesToBase64(spkiBytes);
    }
    if (options.bindDidSubject === true) {
      const rawPublicKey =
        keyPair.publicKey instanceof Uint8Array
          ? keyPair.publicKey
          : await derivePublicKeyRaw(privateKeyInput);
      didKey = publicKeyToDidKey(rawPublicKey);
      if (regime === "public-carrier") {
        s.keyRef = `${didKey}#${didKey.slice("did:key:".length)}`;
        if (!s.subject) s.subject = didKey;
      }
    }
    signFn = async (bytes) => {
      if (keyPair.seed instanceof Uint8Array && !keyPair.privateKey) {
        return signEd25519Raw(bytes, keyPair.seed);
      }
      return signBytes(bytes, privateKeyInput);
    };
  }

  let manifest = buildManifest(s);

  // Pre-sign Base §3.1.3 holder-local non-projection guard (refuse to sign grant-trail leaks).
  const leakViolations = checkHolderLocalNonProjection(manifest);
  if (leakViolations.length > 0) {
    throw new Error(`${leakViolations[0].code}: ${leakViolations[0].message}`);
  }

  if (typeof manifest.manifestVersion !== "string") {
    throw new Error("refusing to sign: manifestVersion must be a string (signing-input exclusion gate)");
  }

  const unsafeNumber = findUnsafeNumber(stripForSigning(manifest));
  if (unsafeNumber) {
    throw new Error(
      `refusing to sign: number ${unsafeNumber.value} at ${unsafeNumber.path} is outside I-JSON safe range ±(2^53-1)`
    );
  }

  // Optional PQ signer (mandatory for pairwise-v2-target)
  const pqKeyPair =
    options.pqKeyPair || (regime === "pairwise-v2-target" ? generateMlDsa65KeyPair() : null);

  // Presentation proof metadata (mandatory for pairwise-v2-target and ephemeral-first-contact)
  const needPresentationProof =
    options.presentationProof !== false &&
    (regime === "pairwise-v2-target" || regime === "ephemeral-first-contact");
  const ppChallenge =
    options.challenge ||
    s.relationshipPin?.acceptedRequestHash ||
    coreBytesToBase64Url(coreRandomBytes(32));
  const ppAudience =
    options.audience ||
    (regime === "pairwise-v2-target" ? s.relationshipPin?.recipientKid : s.worldOrigin) ||
    "https://local.world.example";

  const baseSigMeta = {
    algorithm: alg,
    canonicalization: "JCS-RFC8785",
    keyRef: manifest.signature.keyRef,
    publicKeySpkiB64,
    created: manifest.issuedAt,
    ...(manifest.signature.statusRef ? { statusRef: manifest.signature.statusRef } : {}),
    ...(manifest.signature.revocationCursor ? { revocationCursor: manifest.signature.revocationCursor } : {}),
  };

  // Fixed-shape padding computation BEFORE signing when sizeProfileBytes is requested (Base §2.5)
  const sizeProfileBytes = options.sizeProfileBytes ?? s.sizeProfileBytes;
  if (sizeProfileBytes !== undefined) {
    const pqKeyRef = `${manifest.subject}#pq-signing`;
    const padded = padToExactJcsBytes(null, sizeProfileBytes, (padding) => ({
      ...stripManifestForSigning(manifest),
      padding,
      signature: { ...baseSigMeta, value: SIG_PLACEHOLDER_86 },
      ...(needPresentationProof
        ? {
            presentationProof: {
              proofType: "did-auth",
              challenge: ppChallenge,
              audience: ppAudience,
              created: manifest.issuedAt,
              proofValue: SIG_PLACEHOLDER_86,
            },
          }
        : {}),
      ...(pqKeyPair
        ? {
            postQuantumSignature: {
              algorithm: "ML-DSA-65",
              canonicalization: "JCS-RFC8785",
              keyRef: pqKeyRef,
              publicKeySpkiB64: pqKeyPair.publicKeySpkiB64,
              value: MLDSA_PLACEHOLDER_4412,
            },
          }
        : {}),
    }));
    manifest = { ...stripManifestForSigning(manifest), padding: padded.doc.padding };
  }

  const signingInputObj = stripForSigning(manifest);
  const signingInputBytes = jcsCanonicalizeToBytes(signingInputObj);
  const sigBytes = await signFn(signingInputBytes);

  manifest.signature = {
    ...baseSigMeta,
    value: bytesToBase64Url(sigBytes),
  };

  if (needPresentationProof) {
    const ppInput = buildPresentationProofInput(signingInputBytes, ppChallenge, ppAudience, manifest.issuedAt);
    const ppSigBytes = await signFn(ppInput);
    manifest.presentationProof = {
      proofType: "did-auth",
      challenge: ppChallenge,
      audience: ppAudience,
      created: manifest.issuedAt,
      proofValue: bytesToBase64Url(ppSigBytes),
    };
  }

  if (pqKeyPair) {
    const pqSigBytes = signMlDsa65Pure(signingInputBytes, pqKeyPair.secretKey);
    manifest.postQuantumSignature = {
      algorithm: "ML-DSA-65",
      canonicalization: "JCS-RFC8785",
      keyRef: `${manifest.subject}#pq-signing`,
      publicKeySpkiB64: pqKeyPair.publicKeySpkiB64,
      value: coreBytesToBase64Url(pqSigBytes),
    };
  }

  return {
    manifest,
    signed: true,
    keyPair,
    pqKeyPair,
    signingInputBytes,
    didKey: didKey || manifest.subject,
  };
}

/**
 * Build, sign, optionally JWE-seal, and evaluate a UM v0.7 pairwise-v2 TargetPresentation
 * (ES256 + ML-DSA-65 + did-auth + fixed-shape padding + hybrid JWE).
 */
export async function buildAndSignTargetPresentationV07(state, options = {}) {
  const s = state && typeof state === "object" ? { ...state } : {};
  const pin = s.relationshipPin;
  if (!pin || pin.recordVersion !== 2 || pin.secretSet !== true) {
    throw new Error("buildAndSignTargetPresentationV07 requires a usable v2 relationshipPin (secretSet === true)");
  }
  const signedResult = await buildAndSignManifest(
    {
      ...s,
      encounterRegime: "pairwise-v2-target",
      manifestVersion: UM_V07_MANIFEST_VERSION,
      subject: pin.pairwiseSubject,
      signatureAlgorithm: "ES256",
      sizeProfileBytes: options.sizeProfileBytes ?? s.sizeProfileBytes ?? 12288,
    },
    {
      ...options,
      algorithm: "ES256",
      challenge: pin.acceptedRequestHash,
      audience: pin.recipientKid,
    }
  );

  let sealedJwe = null;
  if (options.recipientRecord && options.recipientRecord.keyAgreement) {
    const ka = options.recipientRecord.keyAgreement;
    const plaintext = TEXT_ENCODER.encode(canonicalizeJcsV06(signedResult.manifest));
    const recVer = options.recipientRecord.recordVersion === 2 ? 2 : 1;
    sealedJwe = sealDocumentV07(
      plaintext,
      "um+ld+json",
      [
        {
          kid: ka.kid || pin.recipientKid,
          publicKey: coreBase64UrlToBytes(ka.p256),
          mlkemPublicKey: coreBase64UrlToBytes(ka.mlkem768),
        },
      ],
      [recVer]
    );
  }

  const sealedEnvelope = {
    protectedHeader: {
      alg: "UM-ECDH-ES-P256+MLKEM768+A256KW-2",
      enc: "A256GCM",
      cty: "um+ld+json",
    },
    recipientCount: 1,
    recipientKid: pin.recipientKid,
  };

  return {
    ...signedResult,
    sealedEnvelope,
    sealedJwe,
  };
}

/**
 * Build, sign, and evaluate a complete um-lab-session/1 envelope for Lab crossings and sessions.
 */
export async function buildAndSignSessionV07(state, options = {}) {
  const s = state && typeof state === "object" ? { ...state } : {};
  const regime = ["pairwise-v2-target", "ephemeral-first-contact", "public-carrier"].includes(s.encounterRegime)
    ? s.encounterRegime
    : s.relationshipPin
      ? "pairwise-v2-target"
      : "ephemeral-first-contact";

  const worldOrigin = s.worldOrigin || s.worldContext?.worldOrigin || "https://local.world.example";
  const worldId = s.worldId || s.worldContext?.worldId || "world-local";
  const issuedAt = toUtcWholeSeconds(s.issuedAt || new Date());

  const signedRes =
    regime === "pairwise-v2-target"
      ? await buildAndSignTargetPresentationV07(s, options)
      : await buildAndSignManifest({ ...s, encounterRegime: regime, worldOrigin, issuedAt }, options);

  const requestedItems = Array.isArray(s.requestedItems)
    ? s.requestedItems.slice()
    : inferRequestedItemsFromFacets(signedRes.manifest);
  const consentScope = Array.isArray(s.consentScope) && s.consentScope.length > 0 ? s.consentScope.slice() : ["read", "display"];
  const intendedPurpose =
    s.consentPurpose ||
    (regime === "pairwise-v2-target" ? "world-session-avatar-presentation" : "world-crossing-arrival");

  const sessionDraft = {
    sessionSchema: UM_LAB_SESSION_SCHEMA,
    sessionId: s.sessionId || mintSessionId(),
    ...(regime === "ephemeral-first-contact" ? { exchangeId: s.exchangeId || mintExchangeId() } : {}),
    encounterRegime: regime,
    worldContext: s.worldContext || {
      worldId,
      worldOrigin,
      engagementState: s.engagementState || "engaged",
      externalNetworkFetches: 0,
      relyingPolicy: {
        acceptedVersions: ["0.7", "0.6"],
        intendedPurpose,
        intendedScope: consentScope,
        requestedItems,
        requireActiveStatus: s.requireActiveStatus === true,
        ...(regime === "pairwise-v2-target" ? { sizeProfileBytes: options.sizeProfileBytes ?? s.sizeProfileBytes ?? 12288 } : {}),
        ...(Array.isArray(s.sharedReceiptReaders) && s.sharedReceiptReaders.length > 0
          ? { sharedReceiptReaders: s.sharedReceiptReaders, sharedReceiptSizeBytes: s.sharedReceiptSizeBytes ?? 1024 }
          : {}),
        clock: {
          now: issuedAt,
          timeStatus: "bounded",
          maxSkewSeconds: 60,
        },
      },
    },
    ...(s.relationshipPin
      ? {
          relationshipPin: {
            otherWorldSubjects: [],
            ...s.relationshipPin,
          },
        }
      : {}),
    ...(signedRes.sealedEnvelope ? { sealedEnvelope: signedRes.sealedEnvelope } : {}),
    manifest: signedRes.manifest,
    ...(s.stapledStatus ? { stapledStatus: s.stapledStatus } : {}),
    ...(s.statusListSnapshot ? { statusListSnapshot: s.statusListSnapshot } : {}),
  };

  const evaluated = evaluateLabManifestSession(sessionDraft, options);
  return {
    ...signedRes,
    session: evaluated.session,
    evalTrace: evaluated.evalTrace,
    receipt: evaluated.receipt,
    ...(evaluated.sharedReceipt ? { sharedReceipt: evaluated.sharedReceipt } : {}),
    projected: evaluated.projected,
    ok: evaluated.ok,
    outcome: evaluated.outcome,
    reasonCodes: evaluated.reasonCodes,
  };
}

/** Sign an offline um:stapled-status:v1 carrier (EXT-OPT §O2.8.2). */
export function signStapledStatusV1(fields, signer) {
  const unsigned = {
    statusType: "um:stapled-status",
    statusVersion: 1,
    manifestId: fields.manifestId,
    ...(fields.facetId ? { facetId: fields.facetId } : {}),
    authorityTarget: fields.authorityTarget,
    status: fields.status || "active",
    issuedAt: toUtcWholeSeconds(fields.issuedAt || new Date()),
    validUntil: toUtcWholeSeconds(fields.validUntil),
    ...(fields.policyWindow ? { policyWindow: fields.policyWindow } : {}),
  };
  const payload = concatBytes(TEXT_ENCODER.encode("um:stapled-status:v1\n"), jcsBytes(unsigned));
  const value = signPayloadBytes(payload, signer);
  return {
    ...unsigned,
    signature: {
      algorithm: signer.algorithm || "Ed25519",
      canonicalization: "JCS-RFC8785",
      value,
    },
  };
}

/** Sign an offline um:status-list:v1 carrier (2bit-status-b64u or place-entries-v1; EXT-OPT §O2.8.3). */
export function signStatusListV1(fields, signer) {
  const unsigned = {
    statusType: "um:status-list",
    statusVersion: 1,
    listId: fields.listId,
    encoding: fields.encoding || "2bit-status-b64u",
    ...(fields.encoding === "place-entries-v1"
      ? { capacity: fields.capacity || 64, entries: Array.isArray(fields.entries) ? fields.entries : [] }
      : { entryCount: fields.entryCount || 512, bitstringB64u: fields.bitstringB64u }),
    issuedAt: toUtcWholeSeconds(fields.issuedAt || new Date()),
    validUntil: toUtcWholeSeconds(fields.validUntil),
    ...(fields.policyWindow ? { policyWindow: fields.policyWindow } : {}),
  };
  const payload = concatBytes(TEXT_ENCODER.encode("um:status-list:v1\n"), jcsBytes(unsigned));
  const value = signPayloadBytes(payload, signer);
  return {
    ...unsigned,
    signature: {
      algorithm: signer.algorithm || "Ed25519",
      canonicalization: "JCS-RFC8785",
      value,
    },
  };
}

export async function verifyManifestSignature(manifest) {
  const report = await verifyManifestSignatureDetailed(manifest);
  return report.ok === true;
}

export async function verifyManifestSignatureDetailed(manifest, opts = {}) {
  if (!manifest || typeof manifest !== "object" || !manifest.signature) {
    return { ok: false, reason: "missing-signature", checks: {} };
  }
  try {
    return await verifySignatureV06V07(manifest, opts);
  } catch (e) {
    return { ok: false, reason: `verify-threw:${(e && e.message) || "error"}`, checks: {} };
  }
}

// ---------------------------------------------------------------------------
// Internal helpers
// ---------------------------------------------------------------------------

function resolveSubjectForRegime(s, regime) {
  if (regime === "pairwise-v2-target") {
    if (s.relationshipPin?.pairwiseSubject) return s.relationshipPin.pairwiseSubject;
    if (typeof s.subject === "string" && s.subject.startsWith("urn:um:pairwise:")) return s.subject;
    throw new Error("pairwise-v2-target requires relationshipPin.pairwiseSubject (urn:um:pairwise:...)");
  }
  if (typeof s.subject === "string" && s.subject.length > 0) {
    if (s.subject.startsWith("did:web:demo.local:user:")) {
      throw new Error("um:reason:privacy:cross-world-correlator: continuityId-derived did:web subject is prohibited");
    }
    return s.subject;
  }
  if (regime === "ephemeral-first-contact") {
    return mintEphemeralSubject();
  }
  // public-carrier fallback
  const pair = generateEd25519KeyPair();
  return publicKeyToDidKey(pair.publicKey);
}

function inferRequestedItemsFromFacets(manifest) {
  const items = new Set();
  const facetMap = {
    "um:AvatarFacet": "avatar.dressed",
    "um:BodyRecordFacet": "avatar.body",
    "um:AvatarOuterMeshFacet": "avatar.outerMesh",
    "um:UserPreferencesFacet": "preferences.portable",
    "um:ContinuityFacet": "session.continuity",
    "um:SensorStreamFacet": "sensor.stream",
    "osl:ExtensionFacet": "extension.world-node",
  };
  for (const f of Array.isArray(manifest?.facets) ? manifest.facets : []) {
    const ts = Array.isArray(f?.["@type"]) ? f["@type"] : typeof f?.["@type"] === "string" ? [f["@type"]] : [];
    for (const t of ts) {
      if (facetMap[t]) items.add(facetMap[t]);
    }
  }
  const claimMap = {
    "um:profile:claim:age-over-18-cohort": "claim.age-over-18-cohort",
    "identity.crossDidBinding": "claim.cross-did-binding",
  };
  for (const c of Array.isArray(manifest?.claims) ? manifest.claims : []) {
    if (c && claimMap[c["@type"]]) items.add(claimMap[c["@type"]]);
  }
  return [...items];
}

function loadingPointerFromInterface(ptr, manifestExpiresAt) {
  const out = { "@type": ptr.pointerType };
  out["@id"] = mintFreshHandle();
  if (ptr.target != null) out.target = ptr.target;
  if (ptr.label != null) out.label = ptr.label;
  out.expiresAt = ptr.expiresAt != null ? toUtcWholeSeconds(ptr.expiresAt) : manifestExpiresAt;
  return out;
}

function stripForSigning(manifest) {
  const excluded =
    typeof manifest.manifestVersion === "string" && SIGNING_EXCLUDED_VERSIONS.has(manifest.manifestVersion)
      ? [...SIGNING_INPUT_ALWAYS_EXCLUDED, ...SIGNING_INPUT_V04_PLUS_EXCLUDED]
      : SIGNING_INPUT_ALWAYS_EXCLUDED;
  const copy = {};
  for (const [k, v] of Object.entries(manifest)) {
    if (excluded.includes(k)) continue;
    copy[k] = v;
  }
  return copy;
}

function pickPrivateKeyInput(keyPair) {
  if (!keyPair) throw new Error("no signing key provided");
  if (keyPair.privateKey) return keyPair.privateKey;
  if (keyPair.seed) return keyPair.seed;
  return keyPair;
}

async function resolvePublicKeySpki(keyPair) {
  if (keyPair && keyPair.publicKeySpki instanceof Uint8Array) return keyPair.publicKeySpki;
  if (keyPair && keyPair.spki instanceof Uint8Array) return keyPair.spki;
  if (keyPair && keyPair.rawPublicKey instanceof Uint8Array) return rawPublicKeyToSpki(keyPair.rawPublicKey);
  if (keyPair && keyPair.publicKey instanceof Uint8Array) return rawPublicKeyToSpki(keyPair.publicKey);
  const raw = await derivePublicKeyRaw(pickPrivateKeyInput(keyPair));
  return rawPublicKeyToSpki(raw);
}

function looksLikeAvatarDefinition(v) {
  return v && typeof v === "object" && "avatarId" in v && "variant" in v;
}

function looksLikeLoadingPointer(v) {
  return v && typeof v === "object" && "pointerType" in v;
}
