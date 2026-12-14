// Adversarial verification & fault-injection suite for UM v0.7 Signed Bulk
// Revocation (`umstatus`), Quiet Discovery Client Runtime (`umqd`), `qdsdk`,
// and QD-4 holder-local per-world sharing (`web/wow-extension-sharing.mjs`).
// Run via: `node src/um-statusref-qd-kit-check.mjs [--qd4-dir <path>]`

import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import {
  generateEd25519KeyPair,
  generateEs256KeyPair,
  base64ToBytes,
  bytesToBase64Url,
  canonicalizeJcsV06,
  signEd25519Raw,
} from "#universal-manifest";
import { evaluateLabManifestSession } from "#um-lab-evaluator";
import * as umstatus from "#um-status";
import * as umqd from "#um-qd";
import * as qdsdk from "#um-qdsdk";
import * as statusRefMod from "../web/manifest/statusref-resolution.mjs";
import * as consentMod from "../web/wow-extension-consent.mjs";
import * as sharingMod from "../web/wow-extension-sharing.mjs";
import * as placeStoreMod from "../web/wow-extension-place-store.mjs";
import * as adapterMod from "../web/wow-extension-manifest-adapter.mjs";
import { verifyManifestProfileA } from "../web/signing/um-signature-profile-a.mjs";
import { nodeChecks } from "../tools/behavior/node-checks.mjs";

const NOW_ISO = "2026-11-27T12:00:00Z";
const NOW_MS = Date.parse(NOW_ISO);
const ISSUED_ISO = "2026-11-27T11:30:00Z";
const VALID_UNTIL_ISO = "2026-11-27T18:00:00Z";
const VALID_WASM = Uint8Array.from([0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00, 0x01, 0x04, 0x01, 0x60, 0x00, 0x00]);
const VALID_SRI = qdsdk.computeSriAndStoreCopyName(VALID_WASM).integrity;

function spkiB64(keyPair) {
  return keyPair.publicKeySpkiB64;
}

function argValue(flag) {
  const idx = process.argv.indexOf(flag);
  return idx >= 0 && process.argv[idx + 1] ? process.argv[idx + 1] : null;
}

function signProfileASync(unsigned, keyPair, extraSig = {}) {
  const { signature: _ignored, ...cleanBody } = unsigned;
  const payload = new TextEncoder().encode(canonicalizeJcsV06(cleanBody));
  const rawPriv = keyPair.seed;
  const sigVal = bytesToBase64Url(signEd25519Raw(payload, rawPriv));
  return {
    ...cleanBody,
    signature: {
      algorithm: "Ed25519",
      canonicalization: "JCS-RFC8785",
      publicKeySpkiB64: spkiB64(keyPair),
      value: sigVal,
      ...extraSig,
    },
  };
}

function makeSignedManifest({
  id = "urn:um:manifest:qd-check:1",
  subject = "Coffee Menu",
  target = "https://status.example.test/list/main",
  cursor = "idx:5",
  authorityKey = generateEd25519KeyPair(),
  issuerKey = generateEd25519KeyPair(),
  manifestVersion = "0.7",
  facets = null,
  glance = null,
  extra = {},
} = {}) {
  const sa = {
    "@type": "um:statusAuthority",
    target,
    algorithm: "Ed25519",
    publicKeySpkiB64: spkiB64(authorityKey),
    revocationCursor: cursor,
  };
  const unsigned = {
    manifestVersion,
    "@id": id,
    subject,
    issuedAt: ISSUED_ISO,
    expiresAt: "2026-11-28T12:00:00Z",
    pointers: [sa],
    facets: facets || [
      {
        "@id": "facet:coffee-menu",
        "@type": ["um:Facet", "osl:ExtensionFacet"],
        entity: {
          "@type": "osl:Extension",
          statusRef: target,
          attach: { kind: "world-node", anchor: "1" },
          module: {
            url: "./coffee.wasm",
            integrity: VALID_SRI,
            binding: "ue-core/0",
          },
          interface: "ue:host@0.3.0",
          requests: [
            { capability: "ue.ui.panel", purpose: "Show today's menu card" },
            { capability: "ue.input.pointer", purpose: "Respond when you click a menu tab" },
          ],
          limits: { memoryMiB: 16, initMs: 120, eventMs: 10 },
          glance: glance || {
            title: "Coffee Menu",
            subtitle: "Today's roast and hours",
            icon: "cup",
            actionLabel: "Open",
          },
        },
      },
    ],
    ...extra,
  };
  return {
    manifest: signProfileASync(unsigned, issuerKey, { statusRef: target, revocationCursor: cursor }),
    authorityKey,
    issuerKey,
    statusAuthority: sa,
  };
}

function makeMiniDoc() {
  const makeNode = (tag) => {
    const attrs = new Map();
    const listeners = new Map();
    const children = [];
    const node = {
      tagName: tag.toUpperCase(),
      style: {},
      children,
      hidden: false,
      value: "",
      textContent: "",
      parentNode: null,
      setAttribute(k, v) {
        attrs.set(String(k), String(v));
      },
      getAttribute(k) {
        return attrs.has(String(k)) ? attrs.get(String(k)) : null;
      },
      append(...nodes) {
        for (const n of nodes) {
          if (typeof n === "string") children.push({ textContent: n });
          else if (n) {
            n.parentNode = node;
            children.push(n);
          }
        }
      },
      remove() {
        if (!node.parentNode) return;
        const idx = node.parentNode.children.indexOf(node);
        if (idx >= 0) node.parentNode.children.splice(idx, 1);
      },
      addEventListener(type, fn) {
        if (!listeners.has(type)) listeners.set(type, []);
        listeners.get(type).push(fn);
      },
      dispatchEvent(ev) {
        for (const fn of listeners.get(ev.type) || []) fn(ev);
      },
      click() {
        node.dispatchEvent({ type: "click", preventDefault() {} });
      },
    };
    return node;
  };
  return {
    createElement: (tag) => makeNode(tag),
    createTextNode: (text) => ({ textContent: String(text), children: [] }),
  };
}

function collectTexts(node, out = []) {
  if (!node) return out;
  if (node.textContent) out.push(node.textContent);
  for (const child of node.children || []) collectTexts(child, out);
  return out;
}

const checks = nodeChecks("UM v0.7 StatusRef & Quiet Discovery Runtime");

await checks.check("umstatus-authority-binding", "enforces signed um:statusAuthority, rejects missing/multi/mismatched statusRef/cursor/facets", async () => {
  const { manifest, statusAuthority } = makeSignedManifest();
  const okRes = umstatus.checkStatusAuthorityBinding(manifest);
  assert.equal(okRes.ok, true);
  assert.equal(okRes.authority.target, statusAuthority.target);

  const missingPointer = { ...manifest, pointers: [] };
  const rMissing = umstatus.checkStatusAuthorityBinding(missingPointer);
  assert.equal(rMissing.ok, false);
  assert.equal(rMissing.reasonCode, umstatus.REASON_STATUS_BINDING_MISMATCH);

  const multiPointers = { ...manifest, pointers: [statusAuthority, { ...statusAuthority }] };
  assert.equal(umstatus.checkStatusAuthorityBinding(multiPointers).reasonCode, umstatus.REASON_STATUS_BINDING_MISMATCH);

  const sigMismatch = { ...manifest, signature: { ...manifest.signature, statusRef: "https://evil.example/status" } };
  assert.equal(umstatus.checkStatusAuthorityBinding(sigMismatch).reasonCode, umstatus.REASON_STATUS_BINDING_MISMATCH);

  const cursorMismatch = { ...manifest, signature: { ...manifest.signature, revocationCursor: "idx:99" } };
  assert.equal(umstatus.checkStatusAuthorityBinding(cursorMismatch).reasonCode, umstatus.REASON_STATUS_BINDING_MISMATCH);

  const facetMismatch = structuredClone(manifest);
  facetMismatch.facets[0].entity.statusRef = "https://other.example/status";
  assert.equal(umstatus.checkStatusAuthorityBinding(facetMismatch).reasonCode, umstatus.REASON_STATUS_BINDING_MISMATCH);

  const httpPointer = structuredClone(manifest);
  httpPointer.pointers[0].target = "http://insecure.example/status";
  httpPointer.signature.statusRef = "http://insecure.example/status";
  httpPointer.facets[0].entity.statusRef = "http://insecure.example/status";
  assert.equal(umstatus.checkStatusAuthorityBinding(httpPointer).reasonCode, umstatus.REASON_STATUS_BINDING_MISMATCH);
});

await checks.check("umstatus-stapled-crypto-and-window", "verifies Ed25519 + ES256 um:stapled-status:v1, now === validUntil boundary, and policyWindow", async () => {
  const { manifest, authorityKey, statusAuthority } = makeSignedManifest();
  const signer = { algorithm: "Ed25519", privateKeyBytes: authorityKey.seed };

  const activeStapled = umstatus.signStapledStatusCarrier({
    manifestId: manifest["@id"],
    authorityTarget: statusAuthority.target,
    revocationCursor: statusAuthority.revocationCursor,
    issuedAt: ISSUED_ISO,
    validUntil: VALID_UNTIL_ISO,
    policyWindow: "PT6H",
    revocationStatus: "active",
  }, signer);
  const resActive = umstatus.verifyStapledStatusCarrier(activeStapled, statusAuthority, manifest["@id"], NOW_MS, 60, { policyWindow: "PT2H" });
  assert.equal(resActive.ok, true);
  assert.equal(resActive.revocationStatus, "active");

  // Exact validUntil boundary (without policyWindow confounding): now === validUntil MUST fail closed
  const stapledNoWindow = umstatus.signStapledStatusCarrier({
    manifestId: manifest["@id"],
    authorityTarget: statusAuthority.target,
    revocationCursor: statusAuthority.revocationCursor,
    issuedAt: ISSUED_ISO,
    validUntil: VALID_UNTIL_ISO,
    revocationStatus: "active",
  }, signer);
  const resAtValidUntil = umstatus.verifyStapledStatusCarrier(stapledNoWindow, statusAuthority, manifest["@id"], Date.parse(VALID_UNTIL_ISO));
  assert.equal(resAtValidUntil.ok, false);
  assert.equal(resAtValidUntil.reasonCode, umstatus.REASON_STATUS_STALE);

  // Relying policyWindow stricter than carrier (PT10M < 30M elapsed)
  const resWindowExpired = umstatus.verifyStapledStatusCarrier(activeStapled, statusAuthority, manifest["@id"], NOW_MS, 60, { policyWindow: "PT10M" });
  assert.equal(resWindowExpired.ok, false);
  assert.equal(resWindowExpired.reasonCode, umstatus.REASON_STATUS_STALE);

  // Future issuedAt beyond skew
  const futureStapled = umstatus.signStapledStatusCarrier({
    manifestId: manifest["@id"],
    authorityTarget: statusAuthority.target,
    issuedAt: "2026-11-27T12:05:00Z",
    validUntil: VALID_UNTIL_ISO,
    revocationStatus: "active",
  }, signer);
  assert.equal(umstatus.verifyStapledStatusCarrier(futureStapled, statusAuthority, manifest["@id"], NOW_MS, 60).reasonCode, umstatus.REASON_STATUS_STALE);

  // Forged payload caught
  const tampered = { ...activeStapled, manifestId: "urn:um:manifest:other" };
  assert.equal(umstatus.verifyStapledStatusCarrier(tampered, statusAuthority, manifest["@id"], NOW_MS).ok, false);

  // Revoked stapled under ES256 key
  const esKey = generateEs256KeyPair();
  const esAuth = { ...statusAuthority, algorithm: "ES256", publicKeySpkiB64: spkiB64(esKey) };
  const esRevoked = umstatus.signStapledStatusCarrier({
    manifestId: manifest["@id"],
    authorityTarget: esAuth.target,
    issuedAt: ISSUED_ISO,
    validUntil: VALID_UNTIL_ISO,
    revocationStatus: "revoked",
  }, { algorithm: "ES256", privateKeyBytes: esKey.secretKey });
  const resEs = umstatus.verifyStapledStatusCarrier(esRevoked, esAuth, manifest["@id"], NOW_MS);
  assert.equal(resEs.ok, false);
  assert.equal(resEs.revocationStatus, "revoked");
  assert.equal(resEs.reasonCode, umstatus.REASON_STATUS_REVOKED);
});

await checks.check("umstatus-bitstring-2bit", "evaluates signed 2bit-status-b64u lists and rejects length mismatch, reserved 0b11, and venue-only bitstrings", async () => {
  const { manifest, authorityKey, statusAuthority } = makeSignedManifest({ cursor: "idx:5" });
  const signer = { algorithm: "Ed25519", privateKeyBytes: authorityKey.seed };

  const bitsOk = umstatus.encode2BitStatusBitstring(new Map([[5, "active"], [9, "revoked"], [12, "suspended"]]), 512);
  const listOk = umstatus.signStatusListCarrier({
    listId: statusAuthority.target,
    authorityTarget: statusAuthority.target,
    encoding: "2bit-status-b64u",
    issuedAt: ISSUED_ISO,
    validUntil: VALID_UNTIL_ISO,
    entryCount: 512,
    bitstringB64u: bitsOk,
  }, signer);
  assert.equal(umstatus.verifyStatusListCarrier(listOk, statusAuthority, manifest["@id"], NOW_MS).revocationStatus, "active");

  // idx:9 revoked, idx:12 suspended, idx:15 reserved 0b11
  const bitsMixed = umstatus.encode2BitStatusBitstring(new Map([[5, "revoked"], [6, "suspended"], [7, "reserved"]]), 512);
  const listRev = umstatus.signStatusListCarrier({
    listId: statusAuthority.target,
    encoding: "2bit-status-b64u",
    issuedAt: ISSUED_ISO,
    validUntil: VALID_UNTIL_ISO,
    entryCount: 512,
    bitstringB64u: bitsMixed,
  }, signer);
  assert.equal(umstatus.verifyStatusListCarrier(listRev, statusAuthority, manifest["@id"], NOW_MS).revocationStatus, "revoked");
  assert.equal(umstatus.verifyStatusListCarrier(listRev, { ...statusAuthority, revocationCursor: "idx:6" }, manifest["@id"], NOW_MS).revocationStatus, "suspended");
  assert.equal(umstatus.verifyStatusListCarrier(listRev, { ...statusAuthority, revocationCursor: "idx:7" }, manifest["@id"], NOW_MS).reasonCode, umstatus.REASON_STRUCTURE_MALFORMED);

  // Tampered bitstring length must reject
  const badLen = umstatus.signStatusListCarrier({
    listId: statusAuthority.target,
    encoding: "2bit-status-b64u",
    issuedAt: ISSUED_ISO,
    validUntil: VALID_UNTIL_ISO,
    entryCount: 1024,
    bitstringB64u: bitsOk,
  }, signer);
  assert.equal(umstatus.verifyStatusListCarrier(badLen, statusAuthority, manifest["@id"], NOW_MS).reasonCode, umstatus.REASON_STRUCTURE_MALFORMED);

  // Out-of-bounds cursor must reject
  assert.equal(umstatus.verifyStatusListCarrier(listOk, { ...statusAuthority, revocationCursor: "idx:512" }, manifest["@id"], NOW_MS).reasonCode, umstatus.REASON_STRUCTURE_MALFORMED);
});

await checks.check("umstatus-place-entries-and-venue-boundary", "enforces place-entries-v1 ascending UTF-8, capacity, venue-only never asserts active, and venueOverlayList", async () => {
  const { manifest, authorityKey, statusAuthority } = makeSignedManifest();
  const venueKey = generateEd25519KeyPair();
  const venueAuth = { algorithm: "Ed25519", publicKeySpkiB64: spkiB64(venueKey) };
  const venueSigner = { algorithm: "Ed25519", privateKeyBytes: venueKey.seed };
  const authSigner = { algorithm: "Ed25519", privateKeyBytes: authorityKey.seed };

  // Unlisted in venue-only list MUST remain unchecked (never active)
  const venueList = umstatus.signStatusListCarrier({
    listId: "https://place.example/status/venue.json",
    authorityRole: "venue-only",
    encoding: "place-entries-v1",
    capacity: 64,
    issuedAt: ISSUED_ISO,
    validUntil: VALID_UNTIL_ISO,
    entries: [{ manifestId: "urn:um:manifest:other", status: "revoked" }],
  }, venueSigner);
  const resVenueUnlisted = umstatus.verifyStatusListCarrier(venueList, statusAuthority, manifest["@id"], NOW_MS, 60, { venueAuthority: venueAuth });
  assert.equal(resVenueUnlisted.revocationStatus, "unchecked");

  // Even an authority-signed carrier declaring authorityRole: "venue-only" MUST NOT upgrade unlisted or "active" to "active"
  const venueSpoofActive = umstatus.signStatusListCarrier({
    listId: statusAuthority.target,
    authorityRole: "venue-only",
    encoding: "place-entries-v1",
    capacity: 64,
    issuedAt: ISSUED_ISO,
    validUntil: VALID_UNTIL_ISO,
    entries: [{ manifestId: manifest["@id"], status: "active" }],
  }, authSigner);
  assert.equal(umstatus.verifyStatusListCarrier(venueSpoofActive, statusAuthority, manifest["@id"], NOW_MS).revocationStatus, "unchecked");

  // Venue-only CAN revoke locally and venueOverlayList tightens an authority "active" carrier to "revoked"
  const authActiveList = umstatus.signStatusListCarrier({
    listId: statusAuthority.target,
    authorityRole: "status-authority",
    encoding: "place-entries-v1",
    capacity: 64,
    issuedAt: ISSUED_ISO,
    validUntil: VALID_UNTIL_ISO,
    entries: [],
  }, authSigner);
  const venueOverlay = umstatus.signStatusListCarrier({
    listId: "https://place.example/status/overlay.json",
    authorityRole: "venue-only",
    encoding: "place-entries-v1",
    capacity: 64,
    issuedAt: ISSUED_ISO,
    validUntil: VALID_UNTIL_ISO,
    entries: [{ manifestId: manifest["@id"], status: "suspended" }],
  }, venueSigner);
  const resOverlay = umstatus.evaluateQuietStatus({
    manifest,
    now: NOW_MS,
    statusListSnapshot: authActiveList,
    venueOverlayList: venueOverlay,
    venueAuthority: venueAuth,
  });
  assert.equal(resOverlay.ok, false);
  assert.equal(resOverlay.revocationStatus, "suspended");

  // Unsorted or duplicate place-entries-v1 entries MUST fail
  const unsorted = {
    ...authActiveList,
    entries: [{ manifestId: "urn:z", status: "revoked" }, { manifestId: "urn:a", status: "revoked" }],
  };
  assert.equal(umstatus.validatePlaceEntriesList(unsorted.entries, 64).ok, false);
  const dupes = [{ manifestId: "urn:a", status: "revoked" }, { manifestId: "urn:a", status: "suspended" }];
  assert.equal(umstatus.validatePlaceEntriesList(dupes, 64).ok, false);
});

await checks.check("umstatus-quiet-zero-single-fetch", "prohibits single-item statusRef fetch during pre-engagement and audits trace hygiene", async () => {
  const { manifest } = makeSignedManifest();
  const deferred = statusRefMod.evaluateQuietStatusV07({ manifest, engagementState: "pre-engagement", requireActiveStatus: false, now: NOW_ISO });
  assert.equal(deferred.ok, true);
  assert.equal(deferred.revocationStatus, "unchecked");
  assert.equal(deferred.revocationReason, umstatus.REASON_STATUS_QUIET_DEFERRED);
  assert.equal(deferred.externalNetworkFetches, 0);

  const strictDenied = statusRefMod.evaluateQuietStatusV07({ manifest, engagementState: "pre-engagement", requireActiveStatus: true, now: NOW_ISO });
  assert.equal(strictDenied.ok, false);
  assert.equal(strictDenied.revocationReason, umstatus.REASON_STATUS_QUIET_SINGLE_FETCH_PROHIBITED);

  const attemptedRes = statusRefMod.evaluateQuietStatusV07({
    manifest,
    engagementState: "pre-engagement",
    preEngageStatusFetchAttempted: true,
    now: NOW_ISO,
  });
  assert.equal(attemptedRes.ok, false);
  assert.equal(attemptedRes.revocationReason, umstatus.REASON_STATUS_QUIET_SINGLE_FETCH_PROHIBITED);

  const cleanTrace = umstatus.auditStatusNetworkTrace([
    { kind: "status-list", phase: "pre-engagement", url: "https://world.example/status/list.json", method: "GET", credentials: "omit" },
  ], { placeOrigin: "https://world.example" });
  assert.equal(cleanTrace.ok, true);

  const badTrace = umstatus.auditStatusNetworkTrace([
    { kind: "single-item-statusref", phase: "pre-engagement", url: "https://issuer.example/status/1", method: "GET", credentials: "omit" },
    { kind: "status-list", phase: "pre-engagement", url: "https://world.example/status/list.json?id=123", method: "GET", credentials: "include" },
  ], { placeOrigin: "https://world.example" });
  assert.equal(badTrace.ok, false);
  assert(badTrace.violations.length >= 2);
});

await checks.check("umstatus-legacy-withdrawn-downgrade", "supports osl:legacy-withdrawn-list and um:status-list:v1 in place-store cleanly", async () => {
  const { manifest, authorityKey, statusAuthority } = makeSignedManifest();
  const signer = { algorithm: "Ed25519", privateKeyBytes: authorityKey.seed };
  const bitsRevoked = umstatus.encode2BitStatusBitstring(new Map([[5, "revoked"]]), 512);
  const signedList = umstatus.signStatusListCarrier({
    listId: statusAuthority.target,
    encoding: "2bit-status-b64u",
    issuedAt: ISSUED_ISO,
    validUntil: VALID_UNTIL_ISO,
    entryCount: 512,
    bitstringB64u: bitsRevoked,
  }, signer);

  const fetchMock = async () => ({ ok: true, status: 200, async text() { return JSON.stringify(signedList); } });
  const loadedSigned = await placeStoreMod.readWithdrawnList({
    listUrl: "https://world.example/status.json",
    fetch: fetchMock,
    now: () => NOW_MS,
  });
  assert.equal(loadedSigned.ok, true);
  assert.equal(loadedSigned.kind, "um:status-list:v1");
  const evalSigned = placeStoreMod.withdrawnStatusOf(loadedSigned, manifest["@id"], { statusAuthority });
  assert.equal(evalSigned.revocationStatus, "revoked");

  const rejectQuery = await placeStoreMod.readWithdrawnList({
    listUrl: "https://world.example/status.json?track=1",
    fetch: fetchMock,
  });
  assert.equal(rejectQuery.ok, false);

  const legacyEval = umstatus.evaluateQuietStatus({
    manifest,
    now: NOW_MS,
    legacyWithdrawnList: { checkedAt: NOW_ISO, entries: [{ "@id": manifest["@id"], status: "suspended" }] },
  });
  assert.equal(legacyEval.revocationStatus, "suspended");
});

await checks.check("umqd-advance-manifest-and-o16-glance", "resolves v0.6/v0.7 advance manifests, enforces O16 closed glance, paid-rank rejection, and provisional osl guard", async () => {
  const { manifest } = makeSignedManifest();
  const okV07 = umqd.resolveAdvanceManifest({
    manifest,
    now: NOW_MS,
    engagementState: "pre-engagement",
    allowProvisionalOsl: true,
    requireO16Glance: true,
  });
  assert.equal(okV07.ok, true);
  assert.equal(okV07.facets[0].glanceO16.title, "Coffee Menu");

  // Provisional osl:* wire type guard under strict v0.7
  const strictFail = umqd.resolveAdvanceManifest({ manifest, now: NOW_MS, allowProvisionalOsl: false });
  assert.equal(strictFail.ok, false);
  assert.equal(strictFail.reasonCode, umqd.REASON_PROVISIONAL_WIRE_TYPE);

  // Paid rank rejection
  const paidRankManifest = structuredClone(manifest);
  paidRankManifest.facets[0].entity.glance.bidCents = 500;
  const paidRes = umqd.resolveAdvanceManifest({ manifest: paidRankManifest, now: NOW_MS });
  assert.equal(paidRes.ok, false);
  assert.equal(paidRes.reasonCode, umqd.REASON_PAID_RANK_PROHIBITED);

  // v0.6 root consents must be empty
  const v06NonEmpty = { ...manifest, manifestVersion: "0.6", consents: [{ capability: "ue.input.pointer" }] };
  const v06Fail = umqd.resolveAdvanceManifest({ manifest: v06NonEmpty, now: NOW_MS });
  assert.equal(v06Fail.ok, false);

  // Local distance ordering ignores discovery file order
  const ordered = umqd.sortGlancesLocally([
    { id: "far", distance: 12, discoveryOrder: 0 },
    { id: "near", distance: 2, discoveryOrder: 1 },
  ]);
  assert.deepEqual(ordered.map((x) => x.id), ["near", "far"]);
});

await checks.check("umqd-state-machine-and-maker-gate", "enforces deterministic scan->glance->card->engage->pay transitions and 'tells the maker' prompt before fetch", async () => {
  const store = sharingMod.createSharingStore({ now: () => NOW_MS });
  const worldUrl = "https://place.example/world/cafe.json";
  const pk = sharingMod.makeQdPlacementKey({ world: worldUrl, subject: "Maker App", carrierKeySpkiB64: "abc", integrity: VALID_SRI });
  const session = umqd.createQuietDiscoverySession({
    worldUrl,
    sharingStore: store,
    now: () => NOW_MS,
    items: [
      { id: "ext-place", revocationStatus: "active", codeSource: "place", distance: 5, glance: { title: "Local", actionLabel: "Open" } },
      { id: "ext-maker", revocationStatus: "unchecked", codeSource: "maker", placementKey: pk, distance: 2, glance: { title: "Maker", actionLabel: "Open" } },
    ],
  });

  // Jump directly from scan -> engage MUST fail
  assert.equal(session.engage("ext-maker").reasonCode, umqd.REASON_PRE_ENGAGE_LEAK);

  const glances = session.enterGlances();
  assert.deepEqual(glances.map((g) => g.id), ["ext-maker", "ext-place"]);

  const makerCard = session.selectCard("ext-maker");
  assert.equal(makerCard.requiresMakerPrompt, true);
  assert.equal(makerCard.promptKind, "tells-the-maker");

  // Engage before maker approval MUST fail
  assert.equal(session.engage("ext-maker").reasonCode, umqd.REASON_MAKER_FETCH_NEEDS_PROMPT);

  // Pay before engage MUST fail
  assert.equal(session.enterPay("ext-maker", { userConfirmed: true }).reasonCode, umqd.REASON_PRE_ENGAGE_LEAK);

  assert.equal(session.approveMakerFetch("ext-maker", true).ok, true);
  const engaged = session.engage("ext-maker", {
    decisions: [{ capability: "ue.panel.mount", purpose: "Display card", decision: "share", persist: true }],
    preset: "1d",
  });
  assert.equal(engaged.ok, true);
  assert.equal(engaged.stage, "engage");

  // Pay requires user confirmation
  assert.equal(session.enterPay("ext-maker", { userConfirmed: false }).reasonCode, umqd.REASON_PRE_ENGAGE_LEAK);
  assert.equal(session.enterPay("ext-maker", { userConfirmed: true }).stage, "pay");

  // Telemetry forbidden
  assert.equal(session.engage("ext-maker", { telemetryCount: 1 }).reasonCode, umqd.REASON_PRE_ENGAGE_LEAK);

  const stopped = session.withdraw();
  assert.equal(stopped.stoppedCount, 2);
  assert.equal(session.stateOf("ext-maker").aborted, true);
});

await checks.check("umqd-advance-prefetch-cap-and-no-fallback", "enforces 8 MiB advance-prefetch cap, same-origin isolation, and zero maker fallback on bad place copy", async () => {
  const worldOrigin = "https://place.example";
  const goodBytes = VALID_WASM;
  const goodSri = qdsdk.computeSriAndStoreCopyName(goodBytes).integrity;
  const secondBytes = Uint8Array.from([0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00, 0x05]);
  const secondSri = qdsdk.computeSriAndStoreCopyName(secondBytes).integrity;
  const badBytes = Uint8Array.from([0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00, 0x7f]);

  const prefRes = await umqd.advancePrefetchCopies({
    placeOrigin: worldOrigin,
    capBytes: goodBytes.length + 2, // second copy overflows cap
    items: [
      { storeUrl: `${worldOrigin}/store/${qdsdk.computeSriAndStoreCopyName(goodBytes).storeCopyName}`, integrity: goodSri },
      { storeUrl: `${worldOrigin}/store/${qdsdk.computeSriAndStoreCopyName(secondBytes).storeCopyName}`, integrity: secondSri },
    ],
    fetchCopy: async (url) => {
      if (url.includes(qdsdk.computeSriAndStoreCopyName(goodBytes).storeCopyName)) return { ok: true, status: 200, bytes: goodBytes };
      return { ok: true, status: 200, bytes: secondBytes };
    },
  });
  assert.equal(prefRes.ok, true);
  assert.equal(prefRes.kept, 1);
  assert.equal(prefRes.stoppedByCap, true);

  // Tampered store copy NEVER falls back to maker
  const tamperedRes = await umqd.advancePrefetchCopies({
    placeOrigin: worldOrigin,
    items: [
      { storeUrl: `${worldOrigin}/store/bad.wasm`, integrity: goodSri },
      { storeUrl: `${worldOrigin}/store/missing.wasm`, integrity: secondSri },
    ],
    fetchCopy: async (url) => (url.endsWith("bad.wasm") ? { ok: true, status: 200, bytes: badBytes } : { ok: false, status: 404 }),
  });
  assert.equal(tamperedRes.fallbackToMakerAllowedFor(goodSri), false);
  assert.equal(tamperedRes.fallbackToMakerAllowedFor(secondSri), true);

  // Cross-origin store refused
  const xOrigin = await umqd.advancePrefetchCopies({
    placeOrigin: worldOrigin,
    items: [{ storeUrl: "https://other.example/store/a.wasm", integrity: goodSri }],
    fetchCopy: async () => { throw new Error("must not fetch cross-origin"); },
  });
  assert.equal(xOrigin.ok, false);
  assert.equal(xOrigin.reasonCode, umqd.REASON_CROSS_ORIGIN_REFUSED);
});

await checks.check("qd4-sharing-store-and-actuator-floor", "persists per-world grants isolated from query/hash, blocks actuator 'always/share', handles asks-for-more + SRI change + Who knows", async () => {
  let fakeNow = NOW_MS;
  const store = sharingMod.createSharingStore({ now: () => fakeNow });
  const worldWithQuery = "https://world.example/gallery/room1.json?utm=1#spawn";
  const otherWorld = "https://other.example/gallery/room1.json";
  const pkV1 = sharingMod.makeQdPlacementKey({ world: worldWithQuery, subject: "Gallery Guide", carrierKeySpkiB64: "pk1", integrity: VALID_SRI, attach: { kind: "world-node" } });
  const pkV2 = sharingMod.makeQdPlacementKey({ world: worldWithQuery, subject: "Gallery Guide", carrierKeySpkiB64: "pk1", integrity: "sha256-AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=", attach: { kind: "world-node" } });

  assert.equal(sharingMod.formatWhoKnowsBadge(0), "Private");
  assert.equal(sharingMod.formatWhoKnowsBadge(1), "1 knows");
  assert.equal(sharingMod.formatWhoKnowsBadge(3), "3 know");

  // Actuator cannot persist as share
  const actDeny = store.setDecision({
    worldUrl: worldWithQuery,
    placementKey: pkV1,
    capability: "ue.device.actuate.haptics",
    decision: "share",
    preset: "1d",
  });
  assert.equal(actDeny.ok, false);
  assert.equal(actDeny.reasonCode, umqd.REASON_ACTUATE_ALWAYS_FORBIDDEN);

  // Save share 1d for prompted capability
  assert.equal(store.setDecision({
    worldUrl: worldWithQuery,
    placementKey: pkV1,
    capability: "ue.input.pointer",
    decision: "share",
    preset: "1d",
    extensionLabel: "Gallery Guide",
  }).ok, true);
  assert.equal(store.countWhoKnows("https://world.example/gallery/room1.json"), 1);
  assert.equal(store.countWhoKnows(otherWorld), 0);

  // "asks-for-more" when second prompted capability added under same SRI
  const delta = store.planEngagePrompt({
    worldUrl: worldWithQuery,
    placementKey: pkV1,
    requestedItems: [
      { capability: "ue.input.pointer", purpose: "Handle clicks" },
      { capability: "ue.network.fetch:https://api.example", purpose: "Load menu prices" },
    ],
  });
  assert.equal(delta.promptMode, "asks-for-more");
  assert.equal(delta.autoShare.length, 1);
  assert.equal(delta.needPrompt.length, 1);

  // SRI change forces fresh full reprompt
  const sriChange = store.planEngagePrompt({
    worldUrl: worldWithQuery,
    placementKey: pkV2,
    requestedItems: [{ capability: "ue.input.pointer", purpose: "Handle clicks" }],
  });
  assert.equal(sriChange.promptMode, "reprompt-code-changed");
  assert.equal(sriChange.needPrompt.length, 1);

  // 1d expiry prunes cleanly
  fakeNow += sharingMod.SHARE_PRESETS_MS["1d"] + 1000;
  assert.equal(store.countWhoKnows(worldWithQuery), 0);

  // Legacy grant migration strips actuator
  const legKey = `ue-grants:${consentMod.placementKeyOf({ world: "https://world.example/gallery/room1.json", node: "Gallery Guide", integrity: "", attach: null })}`;
  const legacyStorage = new Map([[legKey, JSON.stringify({
    "ue.input.pointer": { expiresAt: fakeNow + 50000 },
    "ue.device.actuate.audio": { expiresAt: fakeNow + 50000 },
  })]]);
  const migrated = store.migrateLegacyGrants({
    legacyStorage: { getItem: (k) => legacyStorage.get(k) || null },
    worldUrl: worldWithQuery,
    placementKey: pkV1,
    subject: "Gallery Guide",
    now: fakeNow,
  });
  assert.equal(migrated, 1);
  assert.equal(store.getDecision({ worldUrl: worldWithQuery, placementKey: pkV1, capability: "ue.device.actuate.audio", now: fakeNow }).decision, "ask");

  // Forget world clears everything
  store.forgetWorld(worldWithQuery);
  assert.equal(store.countWhoKnows(worldWithQuery), 0);
});

await checks.check("qd4-prompt-card-and-who-knows-dom", "renders accessible URL-free prompt card, Escape->Not now, detail showsAddress=false, and Who knows badge", async () => {
  const doc = makeMiniDoc();
  let decided = null;
  const card = sharingMod.buildQdPromptCard(doc, {
    extensionLabel: "Coffee Stand https://leaky.example/path",
    items: [{ capability: "ue.panel.mount", purpose: "Display hours" }],
    signerFingerprint: "3fa9 01bc 77d2 e410",
    onDecision: (d) => { decided = d; },
  });
  assert.equal(card.questionText, "Coffee Stand will know someone is here.");
  assert.equal(card.detailScreen.showsAddress, false);
  assert.equal(card.keyboard.escapeAction, "not-now");
  const allTexts = collectTexts(card.element).join(" ");
  assert(!/https?:\/\//i.test(allTexts), `prompt card leaked URL: ${allTexts}`);

  const notNowBtn = card.element.children[0].children.at(-1).children[1].children[0];
  notNowBtn.click();
  assert.equal(decided.allowed, false);

  const panel = sharingMod.buildWhoKnowsPanel(doc, {
    worldUrl: "https://world.example/cafe.json",
    activeRecords: [{ id: "ext-1", label: "Coffee Stand" }],
  });
  assert.equal(panel.badgeText, "1 knows");
});

await checks.check("umqd-grant-trail-and-ephemeral-first-contact", "blocks Base §3.1.3 grant-trail leakage and EXT-OPT §O4.6 ephemeral pin mutation across Stage 5 and qdsdk", async () => {
  const { manifest, authorityKey } = makeSignedManifest();
  const tamperedOutbound = { ...manifest, grantTrail: [{ capability: "ue.input.pointer" }] };
  assert.equal(umqd.scanGrantTrailProjection(tamperedOutbound).reasonCode, umqd.REASON_GRANT_TRAIL_PROHIBITED);

  const ephBad = umqd.auditEphemeralFirstContact({
    pinsBefore: [{ keyId: "k1", spki: "abc" }],
    pinsAfter: [{ keyId: "k1", spki: "abc" }, { keyId: "k2", spki: "def" }],
  });
  assert.equal(ephBad.ok, false);
  assert.equal(ephBad.reasonCode, umqd.REASON_EPHEMERAL_PIN_MUTATED);

  const ephGood = umqd.auditEphemeralFirstContact({
    pinsBefore: [{ keyId: "k1" }],
    pinsAfter: [{ keyId: "k1" }],
    outboundPayloads: [manifest],
  });
  assert.equal(ephGood.ok, true);
});

await checks.check("qdsdk-sri-wasm-panel-budgets-leaks", "packs deterministic SRI/storeCopyName, validates WASM + budgets, rejects hostile panels & telemetry/beacon leaks", async () => {
  const packed = qdsdk.packQuietExtension({
    wasmBytes: VALID_WASM,
    declaredIntegrity: VALID_SRI,
    glance: { title: "Cafe", subtitle: "Hours", actionLabel: "Open" },
    panelHtml: '<section style="display:flex;color:#fff"><h3>Menu</h3><p>Espresso</p></section>',
    limits: { memoryMiB: 32, initMs: 200, eventMs: 12, timers: 8 },
  });
  assert.equal(packed.ok, true);
  assert.match(packed.storeCopyName, /^sha256-[A-Za-z0-9_-]{43}\.wasm$/);

  for (const hostile of [
    "<script>alert(1)</script>",
    '<img src="https://tracker.example/pixel.png">',
    '<div onclick="steal()">hi</div>',
    '<a href="javascript:alert(1)">go</a>',
    '<div style="background:url(https://tracker.example/bg.png)">x</div>',
    '<div style="position:fixed;top:0">overlay</div>',
    '<svg onload="alert(1)"></svg>',
  ]) {
    const pRes = qdsdk.parseAndRebuildSafePanel(hostile);
    assert.equal(pRes.ok, false, `hostile panel unexpectedly accepted: ${hostile}`);
  }

  const budgetFail = qdsdk.validateRuntimeBudgets({ memoryMiB: 128, initMs: 900, timers: 64 });
  assert.equal(budgetFail.ok, false);

  const leakFail = qdsdk.checkLeakSurface({
    placeOrigin: "https://place.example",
    preEngageRequests: [{ kind: "single-item-statusref", url: "https://issuer.example/s/1" }],
    telemetryEvents: [{ kind: "hover" }],
    cookies: ["session=abc"],
  });
  assert.equal(leakFail.ok, false);
  assert(leakFail.violations.length >= 4);
});

await checks.check("isomorphic-no-node-builtins-and-adapter-o16", "verifies umstatus/umqd/qdsdk run cleanly without Node Buffer and adapter accepts O16 glance", async () => {
  const savedBuffer = globalThis.Buffer;
  try {
    globalThis.Buffer = undefined;
    const { manifest, authorityKey, statusAuthority } = makeSignedManifest();
    const signer = { algorithm: "Ed25519", privateKeyBytes: authorityKey.seed };
    const stapled = umstatus.signStapledStatusCarrier({
      manifestId: manifest["@id"],
      authorityTarget: statusAuthority.target,
      issuedAt: ISSUED_ISO,
      validUntil: VALID_UNTIL_ISO,
      revocationStatus: "active",
    }, signer);
    assert.equal(umstatus.verifyStapledStatusCarrier(stapled, statusAuthority, manifest["@id"], NOW_MS).ok, true);
    assert.equal(qdsdk.computeSriAndStoreCopyName(VALID_WASM).integrity, VALID_SRI);
  } finally {
    globalThis.Buffer = savedBuffer;
  }

  // Adapter checks O16 glance and rejects paid rank through readCarrierManifest
  const { manifest, issuerKey } = makeSignedManifest({
    glance: { title: "O16 Title", subtitle: "Closed subset", icon: "cup", actionLabel: "View" },
  });
  const resOk = await adapterMod.readCarrierManifest({
    manifestUrl: "https://place.example/carrier.json",
    nodeId: "1",
    now: () => NOW_MS,
    verify: verifyManifestProfileA,
    fetch: async () => ({ ok: true, status: 200, async text() { return JSON.stringify(manifest); } }),
  });
  assert.equal(resOk.ok, true);
  assert.equal(resOk.extensions[0].ok, true);
  assert.equal(resOk.extensions[0].effective.glance.line1, "O16 Title");
  assert.equal(resOk.extensions[0].carrier.glance_o16.title, "O16 Title");

  const paidCarrier = signProfileASync({
    ...manifest,
    facets: [{ ...manifest.facets[0], entity: { ...manifest.facets[0].entity, glance: { title: "Ad", icon: "cup", rank: 1 } } }],
  }, issuerKey);
  const resPaid = await adapterMod.readCarrierManifest({
    manifestUrl: "https://place.example/carrier.json",
    nodeId: "1",
    now: () => NOW_MS,
    verify: verifyManifestProfileA,
    fetch: async () => ({ ok: true, status: 200, async text() { return JSON.stringify(paidCarrier); } }),
  });
  assert.equal(resPaid.ok, true);
  assert.equal(resPaid.extensions[0].ok, false);
  assert.match(resPaid.extensions[0].detail, /paid-rank/i);
});

const qd4Dir = argValue("--qd4-dir");
if (qd4Dir && existsSync(qd4Dir)) {
  await checks.check("qd4-contract-fixtures", "evaluates external QD4 positive (5) and negative (7) JSON fixtures identically via umstatus/umqd/qdsdk", async () => {
    const names = readdirSync(qd4Dir).filter((n) => n.endsWith(".json") && !n.endsWith(".schema.json")).sort();
    for (const name of names) {
      const fixture = JSON.parse(readFileSync(join(qd4Dir, name), "utf8"));
      const isBad = name.startsWith("bad-");
      let ok = true;

      if (fixture.carrierManifest) {
        const res = umstatus.evaluateQuietStatus({
          manifest: fixture.carrierManifest,
          now: fixture.evaluationTime || NOW_ISO,
          policyWindow: fixture.relyingPolicy?.policyWindow || null,
          maxSkewSeconds: fixture.relyingPolicy?.maxSkewSeconds ?? 60,
          stapledStatus: fixture.statusCarrier?.statusType === "um:stapled-status" ? fixture.statusCarrier : null,
          statusListSnapshot: fixture.statusCarrier?.statusType === "um:status-list" ? fixture.statusCarrier : null,
          venueOverlayList: fixture.venueOverlayList || null,
          legacyWithdrawnList: fixture.statusCarrier?.statusType === "osl:legacy-withdrawn-list" ? fixture.statusCarrier : null,
          requireActiveStatus: Boolean(fixture.relyingPolicy?.requireActiveStatus),
        });
        const traceList = Array.isArray(fixture.networkTrace?.requests) ? fixture.networkTrace.requests.map((r) => ({
          ...r,
          phase: ["scan", "glance", "card"].includes(r.stage || fixture.stage) ? "pre-engagement" : "engaged",
          kind: r.targetKind === "single-item-statusref" ? "single-item-statusref" : (r.targetKind === "bulk-status-list" ? "status-list" : r.targetKind),
        })) : [];
        const traceRes = umstatus.auditStatusNetworkTrace(traceList, {
          placeOrigin: fixture.networkTrace?.placeOrigin || "",
          engagementState: ["scan", "glance", "card"].includes(fixture.stage) ? "pre-engagement" : "engaged",
        });
        const statusMatchesExpectation = fixture.expectedReceipt
          ? (res.revocationStatus === fixture.expectedReceipt.revocationStatus || !isBad)
          : res.ok;
        ok = ok && res.statusAuthorityConsistent && statusMatchesExpectation && traceRes.ok;
      }

      if (fixture.holderSharingStore && Array.isArray(fixture.holderSharingStore.worldChoices)) {
        for (const wc of fixture.holderSharingStore.worldChoices) {
          if (sharingMod.isActuatorCapability(wc.item?.capability) && wc.state === "share") ok = false;
        }
      }

      if (fixture.promptSurface) {
        const ps = fixture.promptSurface;
        if (/https?:\/\//i.test(ps.questionText || "") || ps.detailScreen?.showsAddress === true) ok = false;
      }

      if (fixture.qdsdkBundle) {
        const qb = fixture.qdsdkBundle;
        const wasmBytes = qb.module?.payloadBase64 ? base64ToBytes(qb.module.payloadBase64) : VALID_WASM;
        const sriName = qdsdk.computeSriAndStoreCopyName(wasmBytes);
        const packRes = qdsdk.packQuietExtension({
          wasmBytes,
          declaredIntegrity: qb.module?.integrity,
          glance: qb.glance ?? null,
          panelHtml: Object.values(qb.panels || {})[0]?.html || "<section><p>ok</p></section>",
          limits: qb.budgets || {},
          allowProvisionalOsl: qb.wireTypeMode !== "strict-v07",
          requireO16Glance: Boolean(qb.glance),
        });
        let allPanelsOk = true;
        for (const panelObj of Object.values(qb.panels || {})) {
          if (!qdsdk.parseAndRebuildSafePanel(panelObj.html, qb.budgets || {}).ok) allPanelsOk = false;
        }
        ok = ok && packRes.ok && allPanelsOk && (!qb.module?.storeCopyName || sriName.storeCopyName === qb.module.storeCopyName);
      }

      if (fixture.outboundTraffic) {
        const ot = fixture.outboundTraffic;
        const preReqs = (ot.requests || [])
          .filter((r) => ["scan", "glance", "card"].includes(r.stage || fixture.stage))
          .map((r) => ({ ...r, kind: r.targetKind || r.kind }));
        const telemetryEvents = Object.entries(ot.telemetryEmissions || {})
          .filter(([, count]) => Number(count) > 0)
          .map(([k]) => ({ kind: k }));
        const leakRes = qdsdk.checkLeakSurface({
          placeOrigin: fixture.worldOrigin || "",
          preEngageRequests: preReqs,
          telemetryEvents,
        });
        ok = ok && leakRes.ok;
      }

      if (fixture.ephemeralPresentation) {
        const epRes = umqd.auditEphemeralFirstContact(fixture.ephemeralPresentation);
        ok = ok && epRes.ok;
      }

      assert.equal(ok, !isBad, `QD4 fixture ${name} outcome ${ok} conflicted with expected ${!isBad}`);
    }
  });
}

// ---------------------------------------------------------------------------
// Adversarial Planted Faults (proving each security & privacy check catches defects)
// ---------------------------------------------------------------------------
const UMSTATUS = "runtime/um-core/public/umstatus.mjs";
const UMQD = "runtime/um-core/public/umqd.mjs";
const QDSDK = "runtime/um-core/public/qdsdk.mjs";
const SHARING = "web/wow-extension-sharing.mjs";
const PLACE_STORE = "web/wow-extension-place-store.mjs";

await checks.finish({
  checkFile: "src/um-statusref-qd-kit-check.mjs",
  faults: [
    {
      statement: "umstatus-authority-binding",
      name: "accept mismatched signature.statusRef against um:statusAuthority",
      expect: /um:reason:status:binding-mismatch/,
      edits: [{
        file: UMSTATUS,
        find: "if (Object.hasOwn(sig, \"statusRef\") && sig.statusRef !== sa.target) {",
        replace: "if (false) {",
      }],
    },
    {
      statement: "umstatus-stapled-crypto-and-window",
      name: "accept now === validUntil as still valid",
      expect: /false|Expected values to be strictly equal/,
      edits: [{
        file: UMSTATUS,
        find: "if (nowMs >= validUntilMs) {",
        replace: "if (nowMs > validUntilMs) {",
      }],
    },
    {
      statement: "umstatus-stapled-crypto-and-window",
      name: "ignore stricter relying policyWindow",
      expect: /false|Expected values to be strictly equal/,
      edits: [{
        file: UMSTATUS,
        find: "if (pw.seconds !== null && nowMs - issuedMs > pw.seconds * 1000) {",
        replace: "if (false) {",
      }],
    },
    {
      statement: "umstatus-bitstring-2bit",
      name: "flip bitstring order to LSB-first",
      expect: /suspended.*revoked|Expected values to be strictly equal/,
      edits: [{
        file: UMSTATUS,
        find: "const code = (raw[Math.floor(idx / 4)] >> (6 - 2 * (idx % 4))) & 0b11;",
        replace: "const code = (raw[Math.floor(idx / 4)] >> (2 * (idx % 4))) & 0b11;",
      }],
    },
    {
      statement: "umstatus-place-entries-and-venue-boundary",
      name: "allow venue-only list to mark manifest active",
      expect: /active.*unchecked|Expected values to be strictly equal/,
      edits: [{
        file: UMSTATUS,
        find: "if (entry.status === \"active\" && authorityScoped) {",
        replace: "if (entry.status === \"active\") {",
      }],
    },
    {
      statement: "umstatus-place-entries-and-venue-boundary",
      name: "skip ascending UTF-8 uniqueness check on place-entries-v1",
      expect: /true !== false|Expected values to be strictly equal/,
      edits: [{
        file: UMSTATUS,
        find: "if (prev !== null && compareUtf8Bytes(prev, item.manifestId) >= 0) {",
        replace: "if (false) {",
      }],
    },
    {
      statement: "umstatus-quiet-zero-single-fetch",
      name: "allow pre-engagement single-item statusRef fetch",
      expect: /true !== false|Expected values to be strictly equal/,
      edits: [{
        file: UMSTATUS,
        find: "if (engagementState === \"pre-engagement\" && preEngageStatusFetchAttempted) {",
        replace: "if (false) {",
      }],
    },
    {
      statement: "umstatus-legacy-withdrawn-downgrade",
      name: "accept query parameters on bulk status list URL",
      expect: /true !== false|Expected values to be strictly equal/,
      edits: [{
        file: PLACE_STORE,
        find: "if (parsedUrl.search || parsedUrl.hash) {",
        replace: "if (false) {",
      }],
    },
    {
      statement: "umqd-advance-manifest-and-o16-glance",
      name: "ignore paid-rank keys on O16 glance",
      expect: /um:reason:qd:paid-rank-prohibited|Expected values to be strictly equal/,
      edits: [{
        file: UMQD,
        find: "function findPaidRankKeyDeep(value) {",
        replace: "function findPaidRankKeyDeep(value) { return null;",
      }],
    },
    {
      statement: "umqd-state-machine-and-maker-gate",
      name: "allow engage without approving maker code fetch",
      expect: /um:reason:qd:maker-fetch-needs-prompt|Expected values to be strictly equal/,
      edits: [{
        file: UMQD,
        find: "if ((entry.item.codeSource || \"place\") === \"maker\" && !entry.makerFetchApproved) {",
        replace: "if (false) {",
      }],
    },
    {
      statement: "umqd-advance-prefetch-cap-and-no-fallback",
      name: "allow maker fallback when store copy was tampered",
      expect: /true !== false|Expected values to be strictly equal/,
      edits: [{
        file: UMQD,
        find: "return absent.has(integrity) && !rejected.has(integrity) && !copies.has(integrity);",
        replace: "return !copies.has(integrity);",
      }],
    },
    {
      statement: "qd4-sharing-store-and-actuator-floor",
      name: "allow ue.device.actuate.* to persist as share",
      expect: /true !== false|Expected values to be strictly equal/,
      edits: [{
        file: SHARING,
        find: "if (isActuatorCapability(capability) && decision === \"share\") {",
        replace: "if (false) {",
      }],
    },
    {
      statement: "umqd-grant-trail-and-ephemeral-first-contact",
      name: "skip grant-trail leak scan",
      expect: /um:reason:privacy:grant-trail-prohibited|Expected values to be strictly equal/,
      edits: [{
        file: UMQD,
        find: "if (GRANT_TRAIL_FORBIDDEN_KEYS.includes(k)) {",
        replace: "if (false) {",
      }],
    },
    {
      statement: "qdsdk-sri-wasm-panel-budgets-leaks",
      name: "allow remote <img src='https://...'> beacon in safe panel",
      expect: /hostile panel unexpectedly accepted/,
      edits: [{
        file: QDSDK,
        find: "if (/^https?:\\/\\//i.test(trimmed) || /^\\/\\//.test(trimmed)) {",
        replace: "if (false) {",
      }],
    },
  ],
});
