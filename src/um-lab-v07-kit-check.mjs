#!/usr/bin/env node
// Comprehensive offline verification harness for Universal Manifest v0.6.0 / v0.7 Lab runtime
// (um-lab-session/1, um-eval-trace/1, pairwise v2, quiet status, deviceCapability, avatar-record/1).
//
// Usage:
//   node src/um-lab-v07-kit-check.mjs [--contract-dir <dir>] [--upstream <repo-dir>]
//
// With no optional flags, executes all self-contained offline Lab runtime suites (Suites A-C).
// When --contract-dir is supplied (or UM_CONTRACT_DIR env), executes all 11 contract fixtures
// (5 positive + 6 refusal + strict in-memory ML-DSA-65 re-sign proof).
// When --upstream is supplied (or UM_UPSTREAM_REPO env), runs the authoritative upstream
// conformance suites for v0.6 (346 entries) and v0.7 (150 entries) plus standalone v0.7 vectors
// directly against our vendored runtime/um-core/public/universal-manifest.mjs bundle.

import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { createRequire, registerHooks } from "node:module";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const VENDOR_DIR = join(ROOT, "runtime", "um-core", "public");
const VENDOR_BUNDLE_PATH = join(VENDOR_DIR, "universal-manifest.mjs");
const require = createRequire(import.meta.url);

function argValue(flag) {
  const idx = process.argv.indexOf(flag);
  return idx >= 0 && idx + 1 < process.argv.length ? process.argv[idx + 1] : null;
}

const contractDirArg = argValue("--contract-dir") || process.env.UM_CONTRACT_DIR || null;
const upstreamDirArg = argValue("--upstream") || process.env.UM_UPSTREAM_REPO || null;

// Suite A — Test isomorphic import with globalThis.Buffer removed (browser environment proof).
const savedBuffer = globalThis.Buffer;
let umCore;
let labEval;
try {
  globalThis.Buffer = undefined;
  umCore = await import("#universal-manifest");
  labEval = await import("#um-lab-evaluator");
} finally {
  globalThis.Buffer = savedBuffer;
}

const emitter = await import(pathToFileURL(join(ROOT, "web", "manifest", "um-manifest-emitter.mjs")).href);
const interfaces = await import(pathToFileURL(join(ROOT, "web", "manifest", "interfaces.mjs")).href);
const routing = await import(pathToFileURL(join(ROOT, "web", "manifest", "version-routing.mjs")).href);
const statusRefMod = await import(pathToFileURL(join(ROOT, "web", "manifest", "statusref-resolution.mjs")).href);
const consentMod = await import(pathToFileURL(join(ROOT, "web", "manifest", "consent-gating.mjs")).href);
const signingEd = await import(pathToFileURL(join(ROOT, "web", "signing", "ed25519.mjs")).href);
const signingProfile = await import(pathToFileURL(join(ROOT, "web", "signing", "um-signature-profile-a.mjs")).href);
const crossingMod = await import(pathToFileURL(join(ROOT, "web", "live-adapter-crossing-manifest.mjs")).href);
const extAdapter = await import(pathToFileURL(join(ROOT, "web", "wow-extension-manifest-adapter.mjs")).href);
const handshakeClient = await import(pathToFileURL(join(ROOT, "web", "wow-handshake.mjs")).href);
const airportMod = await import(pathToFileURL(join(ROOT, "web", "airport-entity-manifest.mjs")).href);
const { createHandshake } = require(join(ROOT, "runtime", "world-server", "src", "runtime-handshake.js"));

const results = [];
async function runCheck(id, fn) {
  const t0 = Date.now();
  try {
    const detail = await fn();
    results.push({ id, ok: true, ms: Date.now() - t0, detail: detail ?? "ok" });
  } catch (err) {
    results.push({ id, ok: false, ms: Date.now() - t0, error: err instanceof Error ? err.message : String(err) });
    throw err;
  }
}

const sha256File = (p) => createHash("sha256").update(readFileSync(p)).digest("hex");

// ---------------------------------------------------------------------------
// Suite A: Offline Vendor Bundle Integrity & Isomorphic Browser Proof
// ---------------------------------------------------------------------------
await runCheck("A1-vendor-bundle-provenance", () => {
  const bundleText = readFileSync(VENDOR_BUNDLE_PATH, "utf8");
  assert.equal(/\bfrom\s*["']node:|\brequire\s*\(\s*["']node:/.test(bundleText), false, "zero node: imports in vendor bundle");
  assert.equal(/\bfetch\s*\(\s*["']https?:\/\//.test(bundleText), false, "zero external HTTP fetch literals");
  const contextSha = sha256File(join(VENDOR_DIR, "context-v07.jsonld"));
  assert.equal(contextSha, "67091f7f1db101b9007a91991c8ae973664db05604f74f94d2e3caa5492718bf", "pinned context SHA-256");
  assert.equal(umCore.CONTEXT_SHA256_V07, contextSha);
  assert.equal(umCore.CONTEXT_SHA256_V06, contextSha);
  const prov = JSON.parse(readFileSync(join(VENDOR_DIR, "BUNDLE-PROVENANCE.json"), "utf8"));
  for (const [name, meta] of Object.entries(prov.files)) {
    const actualSha = sha256File(join(VENDOR_DIR, name));
    assert.equal(actualSha, meta.sha256, `provenance SHA-256 mismatch for ${name}`);
  }
  assert.ok(existsSync(join(ROOT, "licenses", "UNIVERSAL-MANIFEST-APACHE-2.0.txt")));
  assert.ok(existsSync(join(ROOT, "licenses", "NOBLE-MIT.txt")));
  return { exports: Object.keys(umCore).length, contextSha };
});

// ---------------------------------------------------------------------------
// Suite B: Pairwise v2, Real ML-DSA-65 + ES256 + Hybrid JWE Round-Trip & Ed25519 §1.6.1.1
// ---------------------------------------------------------------------------
await runCheck("B1-pairwise-v2-world-isolation", () => {
  const relA = emitter.derivePairwiseRelationshipV2({
    seed: new Uint8Array(32).fill(0x11),
    stepIndex: 0,
    issuedAt: "2026-11-26T20:00:00Z",
    mailboxBase: "https://mailbox.aurora.world.example/v2/in",
    localWorldLabel: "Aurora Plaza",
  });
  const relB = emitter.derivePairwiseRelationshipV2({
    seed: new Uint8Array(32).fill(0x22),
    stepIndex: 0,
    issuedAt: "2026-11-26T20:00:00Z",
    mailboxBase: "https://mailbox.atelier.world.example/v2/in",
    localWorldLabel: "Garment Atelier",
  });
  assert.equal(umCore.isPairwiseSubjectV07(relA.pairwiseSubject), true);
  assert.equal(umCore.isPairwiseSubjectV07(relB.pairwiseSubject), true);
  assert.notEqual(relA.pairwiseSubject, relB.pairwiseSubject);
  const shared = umCore.sharedRelationshipValuesV07(relA.record, relB.record);
  assert.deepEqual(shared, [], "two world relationships must share zero values");
  assert.equal(umCore.pairPinnedKeyRecordV07(relA.record, relA.recordDigest, [], "Aurora").outcome, "pinned");
  assert.equal(umCore.pairPinnedKeyRecordV07(relB.record, relB.recordDigest, [], "Atelier").outcome, "pinned");
  return { subjectA: relA.pairwiseSubject, subjectB: relB.pairwiseSubject, sharedCount: 0 };
});

await runCheck("B2-target-presentation-es256-mldsa65-jwe-strict", async () => {
  const holderRel = emitter.derivePairwiseRelationshipV2({
    seed: new Uint8Array(32).fill(0x31),
    issuedAt: "2026-11-26T20:05:00Z",
    mailboxBase: "https://mailbox.holder.example/v2/in",
    localWorldLabel: "Holder",
  });
  const worldRel = emitter.derivePairwiseRelationshipV2({
    seed: new Uint8Array(32).fill(0x42),
    issuedAt: "2026-11-26T20:05:00Z",
    mailboxBase: "https://mailbox.aurora.world.example/v2/in",
    localWorldLabel: "Aurora Plaza",
  });
  const otherRel = emitter.derivePairwiseRelationshipV2({
    seed: new Uint8Array(32).fill(0x53),
    issuedAt: "2026-11-26T20:05:00Z",
    mailboxBase: "https://mailbox.other.world.example/v2/in",
    localWorldLabel: "Other World",
  });

  const pin = {
    recordType: "um:pinned-key-record",
    recordVersion: 2,
    localWorldLabel: "Aurora Plaza",
    holderRecordDigest: holderRel.recordDigest,
    recipientRecordDigest: worldRel.recordDigest,
    pairwiseSubject: holderRel.pairwiseSubject,
    recipientKid: worldRel.recipientKid,
    secretSet: true,
    generation: holderRel.generation,
    period: "0000000000000ba4",
    mailbox: worldRel.mailbox,
    acceptedRequestHash: labEval.randomB64u32(),
    otherWorldSubjects: [otherRel.pairwiseSubject],
  };

  const esKey = umCore.generateEs256KeyPair();
  const pqKey = umCore.generateMlDsa65KeyPair();
  const built = await emitter.buildAndSignTargetPresentationV07(
    {
      relationshipPin: pin,
      issuedAt: "2026-11-26T20:05:00Z",
      avatar: { avatarId: "mira-aurora", variant: "default", displayName: "Mira" },
      preferences: { displayName: "Mira", preferredHeight_m: 1.68, shareBodyDetails: "none" },
      claims: [
        {
          "@id": labEval.mintFreshHandle(),
          "@type": "um:profile:claim:age-over-18-cohort",
          issuer: pin.pairwiseSubject,
          trustWeight: "hint",
          over18Cohort: true,
        },
      ],
    },
    {
      keyPair: esKey,
      pqKeyPair: pqKey,
      sizeProfileBytes: 12288,
      recipientRecord: worldRel.record,
    }
  );

  assert.ok(built.sealedJwe && built.sealedJwe.protected, "real hybrid JWE v2 sealed document produced");
  assert.equal(labEval.jcsBytes(built.manifest).length, 12288, "exact 12288-byte fixed shape");

  // Evaluate starting from the REAL JWE ciphertext (unwrapped in Stage 1) with strict ML-DSA-65 verification.
  const worldKeys = {
    kid: worldRel.recipientKid,
    p256: umCore.softwareP256RecipientKey(worldRel.keys.p256Scalar),
    mlkemSecretKey: umCore.mlkem768KeyPairFromSeed(worldRel.keys.mlkemSeed).secretKey,
    ownRecord: worldRel.record,
  };
  const evaluated = labEval.evaluateLabManifestSession(
    {
      encounterRegime: "pairwise-v2-target",
      worldContext: {
        worldId: "world-aurora-plaza",
        worldOrigin: "https://aurora-plaza.world.example",
        engagementState: "engaged",
        externalNetworkFetches: 0,
        relyingPolicy: {
          acceptedVersions: ["0.7"],
          intendedPurpose: "world-session-avatar-presentation",
          intendedScope: ["read", "display"],
          requestedItems: ["avatar.dressed", "preferences.portable", "claim.age-over-18-cohort"],
          requireActiveStatus: false,
          sizeProfileBytes: 12288,
          sharedReceiptSizeBytes: 1024,
          sharedReceiptReaders: [labEval.randomB64u32()],
          clock: { now: "2026-11-26T20:05:10Z", timeStatus: "bounded", maxSkewSeconds: 60 },
        },
      },
      relationshipPin: pin,
      sealedEnvelope: built.sealedEnvelope,
      manifest: built.sealedJwe,
    },
    { sealedRecipient: worldKeys, verifyPostQuantumCrypto: true }
  );

  assert.equal(evaluated.ok, true, `strict evaluation must pass: ${JSON.stringify(evaluated.reasonCodes)}`);
  assert.equal(evaluated.outcome, "accepted");
  assert.equal(evaluated.evalTrace.shortCircuitedAtStage, null);
  assert.equal(evaluated.evalTrace.stages[0].checks.sealedEnvelopeValid, "valid");
  assert.equal(evaluated.evalTrace.stages[1].checks.signatureCheck, "valid");
  assert.equal(evaluated.evalTrace.stages[1].checks.postQuantumSignatureCheck, "valid");
  assert.equal(evaluated.evalTrace.stages[2].checks.measuredJcsBytes, 12288);
  assert.equal(evaluated.evalTrace.stages[5].checks.receiptRegime, "pinned-v2-standalone+one-outcome-shared");
  assert.ok(evaluated.sharedReceipt, "one-outcome sharedReceipt emitted");
  assert.equal(Object.keys(evaluated.sharedReceipt).length, 6, "sharedReceipt has exactly 6 members");
  assert.equal(labEval.jcsBytes(evaluated.sharedReceipt).length, 1024, "sharedReceipt padded to exact 1024 bytes");
  assert.equal(evaluated.sharedReceipt.outcome, "used");

  // Negative crypto controls: missing PQ co-signature & tampered PQ co-signature both rejected fail-closed.
  const noPq = structuredClone(built.manifest);
  delete noPq.postQuantumSignature;
  const resNoPq = labEval.evaluateLabManifestSession({ ...evaluated.session, manifest: noPq });
  assert.equal(resNoPq.ok, false);
  assert.ok(resNoPq.reasonCodes.includes("um:reason:crypto:pq-cosignature-missing"));

  const badPq = structuredClone(built.manifest);
  badPq.postQuantumSignature.value = (badPq.postQuantumSignature.value[0] === "A" ? "B" : "A") + badPq.postQuantumSignature.value.slice(1);
  const resBadPq = labEval.evaluateLabManifestSession({ ...evaluated.session, manifest: badPq });
  assert.equal(resBadPq.ok, false);
  assert.ok(resBadPq.reasonCodes.includes("um:reason:crypto:pq-signature-invalid"));

  return {
    jcsBytes: 12288,
    sharedReceiptBytes: 1024,
    pqVerified: true,
    jweUnwrapped: true,
  };
});

await runCheck("B3-ed25519-prime-order-subgroup-and-signing-exclusions", async () => {
  // Small-order identity point A = (0, 1) -> encoding 0x01, 0x00*31 MUST be rejected (Base §1.6.1.1).
  const smallOrderPub = new Uint8Array(32);
  smallOrderPub[0] = 1;
  const fakeSig = new Uint8Array(64);
  fakeSig[0] = 1;
  const acceptedSmall = await signingEd.verifyBytes(new TextEncoder().encode("test"), fakeSig, smallOrderPub);
  assert.equal(acceptedSmall, false, "small-order Ed25519 public key MUST be rejected");

  // signingExclusions on 0.6 and 0.7 must exclude presentationProof & postQuantumSignature.
  const base = {
    "@context": ["https://universalmanifest.net/ns/v0.7"],
    "@id": labEval.mintFreshHandle(),
    "@type": ["um:Manifest"],
    manifestVersion: "0.7",
    subject: labEval.mintEphemeralSubject(),
    issuedAt: "2026-11-26T20:00:00Z",
    expiresAt: "2026-11-26T21:00:00Z",
  };
  const withProof = { ...base, presentationProof: { proofType: "did-auth" }, postQuantumSignature: { algorithm: "ML-DSA-65" } };
  assert.equal(
    signingProfile.computeSigningInputString(base),
    signingProfile.computeSigningInputString(withProof),
    "v0.7 signing input must exclude presentationProof and postQuantumSignature"
  );
  return { smallOrderRejected: true, v07ExclusionsExact: true };
});

// ---------------------------------------------------------------------------
// Suite C: Quiet Status (§O2.8), deviceCapability (§O9.2), Non-Projection (§3.1.3),
//          Crossing Packet, WoW Handshake, Extension Adapter, Airport Carrier
// ---------------------------------------------------------------------------
await runCheck("C1-quiet-status-and-pre-engagement-zero-fetch", async () => {
  const authKey = umCore.generateEd25519KeyPair();
  const venueKey = umCore.generateEd25519KeyPair();
  const built = await emitter.buildAndSignManifest({
    encounterRegime: "public-carrier",
    subject: "did:web:stand.skyport.example",
    issuedAt: "2026-11-26T20:00:00Z",
    statusAuthority: {
      target: "https://skyport.world.example/status/list-v1.json",
      algorithm: "Ed25519",
      publicKeySpkiB64: authKey.publicKeySpkiB64,
      revocationCursor: "idx:5",
    },
  });

  // 1) Unsigned statusRef mismatch rejected with um:reason:status:binding-mismatch
  const mismatched = structuredClone(built.manifest);
  mismatched.signature.statusRef = "https://evil.example/status";
  assert.equal(statusRefMod.checkStatusAuthorityBinding(mismatched).reasonCode, "um:reason:status:binding-mismatch");

  // 2) Pre-engagement with NO offline carrier and requireActiveStatus=true -> quiet-single-fetch-prohibited (0 fetches)
  const quietRefused = statusRefMod.evaluateQuietStatusV07({
    manifest: built.manifest,
    engagementState: "pre-engagement",
    requireActiveStatus: true,
    now: "2026-11-26T20:05:00Z",
  });
  assert.equal(quietRefused.ok, false);
  assert.equal(quietRefused.revocationReason, "um:reason:status:quiet-single-fetch-prohibited");
  assert.equal(quietRefused.externalNetworkFetches, 0);

  // 3) Pre-engagement with NO offline carrier and requireActiveStatus=false -> quiet-deferred
  const quietDeferred = statusRefMod.evaluateQuietStatusV07({
    manifest: built.manifest,
    engagementState: "pre-engagement",
    requireActiveStatus: false,
    now: "2026-11-26T20:05:00Z",
  });
  assert.equal(quietDeferred.ok, true);
  assert.equal(quietDeferred.revocationReason, "um:reason:status:quiet-deferred");

  // 4) Stapled status active & revoked
  const stapledActive = emitter.signStapledStatusV1(
    {
      manifestId: built.manifest["@id"],
      authorityTarget: "https://skyport.world.example/status/list-v1.json",
      status: "active",
      issuedAt: "2026-11-26T20:01:00Z",
      validUntil: "2026-11-26T21:00:00Z",
    },
    authKey
  );
  const stRes = statusRefMod.evaluateQuietStatusV07({
    manifest: built.manifest,
    stapledStatus: stapledActive,
    engagementState: "pre-engagement",
    requireActiveStatus: true,
    now: "2026-11-26T20:05:00Z",
  });
  assert.equal(stRes.ok, true);
  assert.equal(stRes.revocationStatus, "active");

  // 5) place-entries-v1 venue-key authority boundary (unlisted stays unchecked, revoked enforces revoked)
  const venueListUnlisted = emitter.signStatusListV1(
    {
      listId: "https://venue.example/status/place.json",
      encoding: "place-entries-v1",
      capacity: 64,
      entries: [],
      issuedAt: "2026-11-26T20:01:00Z",
      validUntil: "2026-11-26T21:00:00Z",
    },
    venueKey
  );
  const venueUnlistedRes = statusRefMod.evaluateQuietStatusV07({
    manifest: built.manifest,
    statusListSnapshot: venueListUnlisted,
    engagementState: "pre-engagement",
    requireActiveStatus: false,
    now: "2026-11-26T20:05:00Z",
    venueAuthority: { algorithm: "Ed25519", publicKeySpkiB64: venueKey.publicKeySpkiB64 },
  });
  assert.equal(venueUnlistedRes.revocationStatus, "unchecked", "venue-signed list must NEVER upgrade unlisted to active");

  const venueListRevoked = emitter.signStatusListV1(
    {
      listId: "https://venue.example/status/place.json",
      encoding: "place-entries-v1",
      capacity: 64,
      entries: [{ manifestId: built.manifest["@id"], status: "revoked" }],
      issuedAt: "2026-11-26T20:01:00Z",
      validUntil: "2026-11-26T21:00:00Z",
    },
    venueKey
  );
  const venueRevokedRes = statusRefMod.evaluateQuietStatusV07({
    manifest: built.manifest,
    statusListSnapshot: venueListRevoked,
    engagementState: "pre-engagement",
    requireActiveStatus: true,
    now: "2026-11-26T20:05:00Z",
    venueAuthority: { algorithm: "Ed25519", publicKeySpkiB64: venueKey.publicKeySpkiB64 },
  });
  assert.equal(venueRevokedRes.ok, false);
  assert.equal(venueRevokedRes.revocationStatus, "revoked");
  return { quietZeroFetch: true, venueBoundaryEnforced: true };
});

await runCheck("C2-device-capability-hint-and-outbound-non-projection", async () => {
  // Derived sensor scope gating (EXT-OPT §O9.1)
  assert.equal(consentMod.evaluateDerivedSensorScopeV07(["sensor.eye.gaze.roi-derived"], "sensor.eye.gaze.roi-derived").granted, true);
  assert.equal(consentMod.evaluateDerivedSensorScopeV07(["sensor.eye.gaze.roi-derived"], "sensor.eye.gaze.raw").granted, false);

  // Device capability entry (EXT-OPT §O9.2) stays hint-capped (effectiveTrustTier === 0)
  const glasses = interfaces.makeDeviceCapabilityEntry({
    deviceId: labEval.mintFreshHandle(),
    displayTier: "optical-hud",
    computeTopology: "companion-phone-ble",
    sensors: ["eye-tracking", "hand-tracking"],
    localProvenance: { keyProtection: "hardware-user-verified", remoteAttestation: "unavailable", correlatorClass: "ephemeral" },
  });
  const built = await emitter.buildAndSignSessionV07({
    encounterRegime: "ephemeral-first-contact",
    worldOrigin: "https://glasses.world.example",
    devices: [glasses],
    preferences: { displayName: "Mira", preferredHeight_m: 1.68 },
  });
  assert.equal(built.ok, true);
  assert.equal(built.evalTrace.stages[3].checks.deviceCapabilityCappedAsHint, true);
  assert.equal(built.evalTrace.stages[3].checks.effectiveTrustTier, 0);

  // Base §3.1.3 outbound non-projection guard refuses to sign holder-local grant trails.
  await assert.rejects(
    () =>
      emitter.buildAndSignManifest({
        encounterRegime: "ephemeral-first-contact",
        facets: [
          {
            "@id": labEval.mintFreshHandle(),
            "@type": ["um:Facet", "osl:ExtensionPin"],
            entity: { "@id": labEval.mintFreshHandle(), "@type": ["um:Entity", "um:SharingSettings"] },
          },
        ],
      }),
    /um:reason:privacy:grant-trail-prohibited/
  );
  return { sensorDerivedOnly: true, deviceHintTier: 0, outboundGuardBlocked: true };
});

await runCheck("C3-crossing-handshake-extension-airport-cutover", async () => {
  // 1) Crossing packet emits um_session_v07 & refuses bare um_manifest_v04
  const pkt = {
    handoff_id: "h-v07-01",
    source: { location_id: "lobby" },
    target: { location_id: "skyport", base_url: "https://skyport.world.example/wow/world" },
    avatar_context: { avatar_variant: "default" },
  };
  const signRep = await crossingMod.signManifestOntoPacket(pkt, { avatar: { avatar_id: "mira", display_name: "Mira" } }, {}, "default");
  assert.equal(signRep.signed, true);
  assert.equal(pkt.avatar_context.um_session_v07.sessionSchema, "um-lab-session/1");
  assert.equal(pkt.avatar_context.um_manifest_v04, undefined);
  const verRep = await crossingMod.verifyManifestFromPacket(pkt);
  assert.equal(verRep.verified, true);
  assert.equal(verRep.evalTrace.traceSchema, "um-eval-trace/1");

  const bareV04Ver = await crossingMod.verifyManifestFromPacket({
    handoff_id: "h-legacy",
    avatar_context: {
      um_manifest_v04: {
        "@context": "https://universalmanifest.net/ns/v0.4",
        "@id": "urn:uuid:11111111-1111-4111-8111-111111111111",
        "@type": "um:Manifest",
        manifestVersion: "0.4",
        subject: "did:web:demo.local:user:legacy",
        issuedAt: "2026-11-26T20:00:00Z",
        expiresAt: "2026-11-26T21:00:00Z",
        signature: { algorithm: "Ed25519", canonicalization: "JCS-RFC8785", keyRef: "k", value: "A".repeat(86) },
      },
    },
  });
  assert.equal(bareV04Ver.verified, false);
  assert.equal(bareV04Ver.reason, "um:reason:version:legacy-v04-refused");

  // 2) WoW Handshake v0.7 presentation -> runtime-handshake join()
  let uid = 1;
  const hs = createHandshake(
    {
      handshake: {
        base: "https://skyport.world.example/",
        claims: [
          { name: "avatar", required: true },
          { name: "preferences", required: true },
          { name: "display_name", required: false },
        ],
        issues: [],
      },
    },
    { nextUserId: () => uid++, now: () => Date.parse("2026-11-26T20:05:10Z") }
  );
  const pres = await handshakeClient.presentationUmV07({
    values: {
      avatar: { uri: "https://cdn.skyport.example/mira.glb", label: "Mira" },
      display_name: "Mira",
      preferences: { preferred_height_m: 1.68 },
    },
    audience: "https://skyport.world.example/",
    pilot: "agent",
    created: "2026-11-26T20:05:00Z",
  });
  const joined = await hs.join(pres);
  assert.equal(joined.status, 201, `v0.7 handshake join failed: ${JSON.stringify(joined.answer)}`);
  assert.equal(joined.answer.outcome, "proceed");
  assert.equal(hs.user(1).pilot, "agent");
  assert.equal(joined.answer.evalTrace.traceSchema, "um-eval-trace/1");

  // Bare v0.4 handshake denied with legacy-v04-refused
  const deniedV04 = await hs.join({
    manifest: {
      "@context": "https://universalmanifest.net/ns/v0.4",
      "@id": "urn:uuid:11111111-1111-4111-8111-111111111111",
      "@type": "um:Manifest",
      manifestVersion: "0.4",
      subject: "did:web:demo.local:user:old",
      issuedAt: "2026-11-26T20:05:00Z",
      expiresAt: "2026-11-26T21:05:00Z",
      signature: { algorithm: "Ed25519", canonicalization: "JCS-RFC8785", keyRef: "k", value: "A".repeat(86) },
    },
  });
  assert.equal(deniedV04.status, 403);
  assert.equal(deniedV04.answer.reason, "um:reason:version:legacy-v04-refused");

  // 3) Version router refuses bare v0.4 on active channels
  assert.equal(routing.routeByVersion({ "@context": "https://universalmanifest.net/ns/v0.4", manifestVersion: "0.4" }).code, "um:reason:version:legacy-v04-refused");

  // 4) Extension carrier adapter accepts v0.7 carrier with signed um:statusAuthority
  const carrierAuth = umCore.generateEd25519KeyPair();
  const carrierBuilt = await emitter.buildAndSignManifest({
    encounterRegime: "public-carrier",
    manifestVersion: "0.7",
    subject: "did:web:stand.skyport.example",
    issuedAt: "2026-11-26T20:00:00Z",
    statusAuthority: {
      target: "https://skyport.world.example/status/ext-list.json",
      algorithm: "Ed25519",
      publicKeySpkiB64: carrierAuth.publicKeySpkiB64,
    },
    facets: [
      {
        "@id": labEval.mintFreshHandle(),
        "@type": ["um:Facet", "osl:ExtensionFacet"],
        entity: {
          "@id": labEval.mintFreshHandle(),
          "@type": ["um:Entity", "osl:Extension"],
          statusRef: "https://skyport.world.example/status/ext-list.json",
          module: { url: "../quickstart.wasm", integrity: "sha256-Pf6o+w0kR6wsaimJ7tnwTzRQWjhFQ6HgBSbTGapS3bs=", binding: "rp1-sneeze-call" },
          interface: "rp1-sneeze-call",
          attach: { kind: "world-node", anchor: "1" },
          requests: [{ capability: "ue.scene.nodes", purpose: "draw stand card" }],
        },
      },
    ],
  });
  const extRead = await extAdapter.readCarrierManifest({
    manifestUrl: "https://skyport.world.example/carriers/ext-v07.json",
    nodeId: 1,
    now: () => Date.parse("2026-11-26T20:05:00Z"),
    fetch: async () => new Response(JSON.stringify(carrierBuilt.manifest), { status: 200 }),
  });
  assert.equal(extRead.ok, true, `v0.7 extension carrier refused: ${JSON.stringify(extRead)}`);
  assert.equal(extRead.extensions[0].ok, true);
  assert.equal(extRead.extensions[0].carrier.status_ref, "https://skyport.world.example/status/ext-list.json");

  // 5) Airport entity v0.7 carrier projection
  const airportSigKey = umCore.generateEd25519KeyPair();
  const airportCarrier = airportMod.buildAirportEntityCarrierV07({
    subject: "did:web:denver-skyport.world.example:traveler:01",
    issuedAt: "2026-11-26T20:00:00Z",
    publicProfileEntity: {
      subjectId: "traveler-01",
      objectId: "obj-01",
      anchorId: "anchor-01",
      displayName: "Skyport Traveler",
      entityType: "npc",
      role: "npc-traveler",
      summary: "Waiting at Gate B12",
      provenance: { authorship: "OSL-authored demo fixture", simulation: true, verification: "unverified", umConformanceClaimed: false },
    },
    signature: {
      algorithm: "Ed25519",
      canonicalization: "JCS-RFC8785",
      keyRef: "did:web:denver-skyport.world.example#k1",
      publicKeySpkiB64: airportSigKey.publicKeySpkiB64,
      value: "A".repeat(86),
    },
  });
  const card = airportMod.deriveAirportManifestCard({
    id: 10,
    label: "traveler",
    webofworlds_extension: {
      role: "npc-traveler",
      universal_manifest: airportCarrier,
      manifest_card_anchor: { anchor_id: "anchor-01", position_m: [0, 2, 0] },
    },
  });
  assert.equal(card.ok, true, `v0.7 airport card errors: ${card.errors.join("; ")}`);
  assert.equal(card.manifest_version, "0.7");

  return { crossingV07: true, legacyV04Refused: true, handshakeV07: true, extensionV07: true, airportV07: true };
});

// ---------------------------------------------------------------------------
// Suite D: 11 Contract Fixtures (when --contract-dir provided)
// ---------------------------------------------------------------------------
if (contractDirArg) {
  await runCheck("D1-contract-fixtures-11-of-11", () => {
    const dir = resolve(contractDirArg);
    const posFiles = [
      "fixture-01-six-stage-pass.json",
      "fixture-02-pairwise-target-presentation.json",
      "fixture-03-device-capability-xr-glasses.json",
      "fixture-04-avatar-record-consent-grant.json",
      "fixture-05-quiet-status-list-carrier.json",
    ];
    const negFiles = [
      ["bad-01-legacy-v04-shape.json", "um:reason:version:legacy-v04-refused"],
      ["bad-02-cross-world-correlation-leak.json", "um:reason:privacy:cross-world-correlator"],
      ["bad-03-unsigned-statusref.json", "um:reason:status:binding-mismatch"],
      ["bad-04-missing-consent-stage-bypass.json", "um:reason:consent:stage-bypass-prohibited"],
      ["bad-05-non-minimal-claim-overdisclosure.json", "um:reason:privacy:non-minimal-overdisclosure"],
      ["bad-06-holder-local-grant-trail-leak.json", "um:reason:privacy:grant-trail-prohibited"],
    ];

    let strictDirectPass = 0;
    let strictResignedPqPass = 0;
    let auditPosPass = 0;
    let auditNegPass = 0;

    for (const file of posFiles) {
      const doc = JSON.parse(readFileSync(join(dir, file), "utf8"));
      const strictRes = labEval.evaluateLabManifestSession(doc, { auditExistingTrace: true, verifyPostQuantumCrypto: true });
      if (strictRes.ok) {
        strictDirectPass += 1;
        strictResignedPqPass += 1;
      } else {
        // Read-only fixtures 02 & 04 carry borrowed PQ bytes; verify strict mode catches them AND in-memory real ML-DSA-65 passes strict mode.
        assert.equal(strictRes.evalTrace.stages[1].checks.postQuantumSignatureCheck, "invalid", `${file}: strict mode must catch invalid PQ bytes`);
        const pqKey = umCore.generateMlDsa65KeyPair();
        const cloned = structuredClone(doc);
        const signingBytes = labEval.jcsBytes(labEval.stripManifestForSigning(cloned.manifest));
        const realPqSig = umCore.signMlDsa65Pure(signingBytes, pqKey.secretKey);
        cloned.manifest.postQuantumSignature = {
          ...cloned.manifest.postQuantumSignature,
          publicKeySpkiB64: pqKey.publicKeySpkiB64,
          value: umCore.bytesToBase64Url(realPqSig),
        };
        const resignedRes = labEval.evaluateLabManifestSession(cloned, { auditExistingTrace: true, verifyPostQuantumCrypto: true });
        assert.equal(resignedRes.ok, true, `${file} with real ML-DSA-65 must pass strict mode: ${JSON.stringify(resignedRes.reasonCodes)}`);
        assert.equal(resignedRes.evalTrace.stages[1].checks.postQuantumSignatureCheck, "valid");
        strictResignedPqPass += 1;
      }

      const auditRes = labEval.evaluateLabManifestSession(doc, { auditExistingTrace: true, verifyPostQuantumCrypto: false });
      assert.equal(auditRes.ok, true, `audit mode failed for ${file}: ${JSON.stringify(auditRes.reasonCodes)}`);
      auditPosPass += 1;
    }

    for (const [file, wantCode] of negFiles) {
      const doc = JSON.parse(readFileSync(join(dir, file), "utf8"));
      const res = labEval.evaluateLabManifestSession(doc, { auditExistingTrace: true, verifyPostQuantumCrypto: false });
      assert.equal(res.ok, false, `negative fixture ${file} MUST be rejected`);
      assert.ok(res.reasonCodes.includes(wantCode), `${file}: expected ${wantCode}, got ${JSON.stringify(res.reasonCodes)}`);
      auditNegPass += 1;
    }

    assert.equal(auditPosPass, 5);
    assert.equal(auditNegPass, 6);
    assert.equal(strictResignedPqPass, 5);
    return {
      positivePassed: `${auditPosPass}/5`,
      negativeRejected: `${auditNegPass}/6`,
      strictDirectPassed: `${strictDirectPass}/5 (2 read-only fixtures carry borrowed PQ bytes caught fail-closed by strict mode)`,
      strictWithRealMlDsa65: `${strictResignedPqPass}/5`,
    };
  });
}

// ---------------------------------------------------------------------------
// Suite E: Authoritative Read-Only Upstream Conformance Suites (v0.6 + v0.7)
//          executed directly against our vendored universal-manifest.mjs bundle
// ---------------------------------------------------------------------------
if (upstreamDirArg) {
  await runCheck("E1-upstream-conformance-v06-and-v07-on-vendored-bundle", async () => {
    const upstream = resolve(upstreamDirArg);
    const conformanceRoot = join(upstream, "conformance");
    const runnerCoreUrl = pathToFileURL(join(conformanceRoot, "runner", "src", "core.mjs")).href;
    const adapterClientsUrl = pathToFileURL(join(conformanceRoot, "runner", "src", "adapter-clients.mjs")).href;
    const tsLibUrl = pathToFileURL(join(conformanceRoot, "adapters", "typescript", "lib.mjs")).href;
    const bbsPkgUrl = pathToFileURL(join(upstream, "packages", "um-holder-bound-bbs", "src", "index.ts")).href;

    // 1) Prove browser bundle fails closed on BBS claim profiles when no Node BBS hook is registered.
    umCore.registerHolderBoundBbsReceiver(null);
    const bbsCheckDir = join(conformanceRoot, "v0.6", "valid", "claim-age-over-18-issuer-recipient.json");
    if (existsSync(bbsCheckDir)) {
      const bbsSample = JSON.parse(readFileSync(bbsCheckDir, "utf8"));
      const stubRes = await umCore.evaluateClaimPresentationV06(bbsSample, { now: new Date("2026-06-01T00:01:00Z") });
      assert.equal(stubRes.outcome, "refused", "browser bundle without Node BBS receiver must fail closed");
    }

    // 2) Register read-only upstream BBS verifier hook in Node so all 28 BBS claim vectors run too (0 skips).
    const bbsPkg = await import(bbsPkgUrl);
    assert.equal(typeof bbsPkg.receiveHolderBoundBbs, "function", "upstream um-holder-bound-bbs must export receiveHolderBoundBbs");
    assert.equal(typeof bbsPkg.receiveHolderBoundBbsV07, "function", "upstream um-holder-bound-bbs must export receiveHolderBoundBbsV07");
    assert.equal(typeof bbsPkg.verifyRootBbsDerivedV07, "function", "upstream um-holder-bound-bbs must export verifyRootBbsDerivedV07");
    umCore.registerHolderBoundBbsReceiver(bbsPkg);

    // 3) Redirect upstream adapter imports from packages/universal-manifest/dist/* -> our vendored bundle!
    let redirectedImports = 0;
    registerHooks({
      resolve(specifier, context, nextResolve) {
        if (
          specifier.includes("packages/universal-manifest/dist/") &&
          (specifier.endsWith("/index.js") ||
            specifier.endsWith("/holder-test-mode.js") ||
            specifier.endsWith("/pinned-v06.js"))
        ) {
          redirectedImports += 1;
          return { url: pathToFileURL(VENDOR_BUNDLE_PATH).href, shortCircuit: true };
        }
        return nextResolve(specifier, context);
      },
    });

    const { runConformanceSuite } = await import(runnerCoreUrl);
    const { buildAdapterContext } = await import(adapterClientsUrl);
    const { evaluateFixtureAsync, parseConformanceContext } = await import(tsLibUrl);
    assert.ok(redirectedImports >= 3, `expected >= 3 adapter imports redirected to vendored bundle, got ${redirectedImports}`);

    // Execute every fixture in-process using the exact upstream runner scoring logic against our vendored bundle.
    const inProcessAdapter = async (payloadBytes, fixtureObj) => {
      const rawContext = JSON.stringify(buildAdapterContext(fixtureObj));
      const parsedCtx = parseConformanceContext(rawContext);
      return evaluateFixtureAsync(Buffer.from(payloadBytes), parsedCtx);
    };

    const suiteSummary = {};
    for (const ver of ["0.6", "0.7"]) {
      const report = await runConformanceSuite({
        conformanceRoot,
        versions: [ver],
        suiteVersion: ver === "0.6" ? "0.6.0" : "0.7.0-draft",
        invokeAdapter: inProcessAdapter,
        implementation: {
          name: "open-spatial-lab-vendored-um-core",
          version: "0.7.0-lab",
          language: "javascript-esm",
          organization: "Open Spatial Lab",
          repository: "local",
        },
      });
      const vRes = report.results?.[`v${ver}`];
      assert.ok(vRes, `missing results.v${ver} in conformance report`);
      const details = Array.isArray(vRes.details) ? vRes.details : [];
      const failed = details.filter((f) => !f.pass);
      const byCategory = {};
      for (const f of details) {
        const key = f.category || "uncategorized";
        byCategory[key] = byCategory[key] || { total: 0, passed: 0, failed: 0 };
        byCategory[key].total += 1;
        if (f.pass) byCategory[key].passed += 1;
        else byCategory[key].failed += 1;
      }
      suiteSummary[`v${ver}`] = {
        total: vRes.total,
        passed: vRes.passed,
        failed: vRes.failed,
        skipped: vRes.skipped ?? 0,
        pass: report.pass,
        status: vRes.status || report.conformanceLevel,
        failedSamples: failed.slice(0, 5).map((f) => ({
          fixture: f.fixture,
          expected: f.expectedResult,
          actual: f.actualResult,
          adapterReason: f.adapterReason,
          assertionFailures: f.assertionFailures,
        })),
        byCategory,
      };
      assert.equal(vRes.failed, 0, `v${ver} conformance failures (${vRes.failed}/${vRes.total}): ${JSON.stringify(suiteSummary[`v${ver}`].failedSamples)}`);
      assert.equal(vRes.skipped ?? 0, 0, `v${ver} unexpected skips: ${vRes.skipped}`);
      assert.equal(report.pass, true, `v${ver} conformance report.pass must be true`);
    }

    // 4) Also verify standalone v0.7 cryptographic test vectors in conformance/v0.7/vectors/
    const vecDir = join(conformanceRoot, "v0.7", "vectors");
    const vecResults = {};
    if (existsSync(vecDir)) {
      const hex = (h) => Uint8Array.from(Buffer.from(h, "hex"));
      const psVec = JSON.parse(readFileSync(join(vecDir, "pairwise-secret.json"), "utf8"));
      const psGot = umCore.pairwiseSecretV07(
        hex(psVec.z0Hex),
        hex(psVec.k0Hex),
        hex(psVec.z1Hex),
        hex(psVec.k1Hex),
        hex(psVec.d0Hex),
        hex(psVec.d1Hex),
        hex(psVec.transcriptHashHex)
      );
      assert.equal(Buffer.from(psGot).toString("hex"), psVec.secretHex, "v0.7 pairwise-secret hex mismatch");
      assert.equal(umCore.bytesToBase64Url(psGot), psVec.secretB64u, "v0.7 pairwise-secret b64u mismatch");
      vecResults.pairwiseSecret = "pass";

      const paVec = JSON.parse(readFileSync(join(vecDir, "period-advance.json"), "utf8"));
      for (const step of paVec.steps) {
        const nextBytes = umCore.advancePeriodV07(hex(step.secretHex), BigInt(`0x${step.period}`));
        assert.equal(Buffer.from(nextBytes).toString("hex"), step.nextHex, `period-advance step ${step.period}`);
      }
      vecResults.periodAdvance = `pass (${paVec.steps.length} steps)`;

      const pcVec = JSON.parse(readFileSync(join(vecDir, "pairing-code.json"), "utf8"));
      for (const c of pcVec.cases) {
        const comm = umCore.pairingCommitmentV07(hex(c.d0Hex), hex(c.d1Hex), hex(c.transcriptHashHex), hex(c.n0Hex));
        assert.equal(Buffer.from(comm).toString("hex"), c.commitmentHex, "pairing-commitment hex mismatch");
        assert.equal(umCore.bytesToBase64Url(comm), c.commitmentB64u, "pairing-commitment b64u mismatch");
        const code = umCore.pairingCodeV07(hex(c.d0Hex), hex(c.d1Hex), hex(c.transcriptHashHex), hex(c.n0Hex), hex(c.n1Hex));
        assert.equal(code, c.code, "pairing-code mismatch");
      }
      vecResults.pairingCode = `pass (${pcVec.cases.length} cases)`;
    }

    return {
      redirectedAdapterImports: redirectedImports,
      ...suiteSummary,
      standaloneVectors: vecResults,
    };
  });
}

console.log(
  JSON.stringify(
    {
      status: "PASS",
      checksRun: results.length,
      checksPassed: results.filter((r) => r.ok).length,
      results,
    },
    null,
    2
  )
);
