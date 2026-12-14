import {
  buildAndSignSessionV07 as umBuildAndSignSessionV07,
  buildAndSignManifest as umBuildAndSignManifest,
  verifyManifestSignatureDetailed as umVerifyManifestSignatureDetailed,
} from "./manifest/um-manifest-emitter.mjs";
import { makeAvatarDefinition as umMakeAvatarDefinition, makeLoadingPointer as umMakeLoadingPointer } from "./manifest/interfaces.mjs";
import { evaluateLabManifestSession } from "./manifest/version-routing.mjs";

export function crossingStateFromPacket(packet, world, defaultAvatarVariant) {
  const ctx = (packet && packet.avatar_context) || {};
  const continuityId =
    (world && world.avatar && world.avatar.continuity_id) ||
    (packet && packet.source && packet.source.continuity_id) ||
    "avatar-local-001";
  const handoffId = (packet && packet.handoff_id) || null;
  const sourceLocationId =
    (packet && packet.source && packet.source.location_id) ||
    ctx.source_location_id ||
    (world && world.location_id) ||
    null;
  const targetLocationId =
    (packet && packet.target && packet.target.location_id) || ctx.target_location_id || null;
  const destUrl =
    (packet && packet.target && (packet.target.base_url || packet.target.destination_url)) || null;
  let worldOrigin = "https://local.world.example";
  if (destUrl) {
    try {
      worldOrigin = new URL(destUrl).origin;
    } catch {
      worldOrigin = "https://local.world.example";
    }
  }
  const equippedItems = Array.isArray(ctx.equippedItems) ? ctx.equippedItems : [];
  const state = {
    encounterRegime: "ephemeral-first-contact",
    worldId: targetLocationId || "world-local",
    worldOrigin,
    continuityId,
    handoffId,
    sourceLocationId,
    targetLocationId,
    avatar: umMakeAvatarDefinition({
      avatarId: (world && world.avatar && world.avatar.avatar_id) || continuityId || "avatar",
      variant: ctx.avatar_variant || defaultAvatarVariant,
      displayName: (world && world.avatar && world.avatar.display_name) || null,
      equipmentProfile: ctx.equipment_profile || null,
      equippedItems,
      poseRef: "avatar_context.geopose_shaped_pose",
    }),
  };
  if (destUrl) {
    state.loading = umMakeLoadingPointer({
      target: destUrl,
      pointerId: `loading-${handoffId || continuityId || "crossing"}`,
      label: "destination loading target",
    });
  }
  return state;
}

export async function signManifestOntoPacket(packet, world, transport, defaultAvatarVariant, options = {}) {
  if (!packet || typeof packet !== "object") return null;
  try {
    const state = crossingStateFromPacket(packet, world, defaultAvatarVariant);
    if (options.relationshipPin) {
      state.encounterRegime = "pairwise-v2-target";
      state.relationshipPin = options.relationshipPin;
    }
    const result = await umBuildAndSignSessionV07(state, { ...options, bindDidSubject: true });
    const manifest = result && result.manifest;
    const session = result && result.session;
    if (!result || !result.signed || !manifest || !manifest.signature || !manifest.signature.value || !session) {
      return { signed: false, error: "emitter did not return a signed manifest" };
    }
    packet.avatar_context = packet.avatar_context || {};
    packet.avatar_context.um_session_v07 = session;

    return {
      signed: true,
      standard: "Universal Manifest v0.7",
      session_schema: session.sessionSchema,
      encounter_regime: session.encounterRegime,
      signature_profile:
        manifest.signature.algorithm === "ES256"
          ? "B (ES256 + ML-DSA-65 + JCS-RFC8785)"
          : "A (Ed25519 prime-order §1.6.1.1 + JCS-RFC8785)",
      did_subject: result.didKey || manifest.subject || null,
      key_ref: manifest.signature.keyRef || null,
      manifest_id: manifest["@id"] || null,
      session_id: session.sessionId,
      eval_outcome: result.evalTrace?.receipt?.outcome || null,
      um_conformance_claimed: false,
      note: "signed on exit as um-lab-session/1 (UM v0.7); evaluated via 6-stage fail-closed evaluator on arrival.",
    };
  } catch (e) {
    return { signed: false, error: (e && e.message) || "sign-on-exit threw" };
  }
}

export async function verifyManifestFromPacket(packet, options = {}) {
  const ctx = packet && packet.avatar_context;
  const sessionV07 = ctx && ctx.um_session_v07 ? ctx.um_session_v07 : null;
  const legacyV04 = ctx && ctx.um_manifest_v04 ? ctx.um_manifest_v04 : null;

  if (!sessionV07 && !legacyV04) {
    return { present: false, verified: null, reason: "no-signed-manifest-in-packet" };
  }

  // Deterministic fail-closed refusal of bare legacy v0.4 downgrade packets via Stage 1 validate.
  if (!sessionV07 && legacyV04) {
    const evaluated = evaluateLabManifestSession(
      {
        encounterRegime: "ephemeral-first-contact",
        worldContext: {
          worldId: (packet?.target?.location_id) || "world-local",
          worldOrigin: "https://local.world.example",
          engagementState: "engaged",
          externalNetworkFetches: 0,
          relyingPolicy: {
            acceptedVersions: ["0.7", "0.6"],
            intendedPurpose: "world-crossing-arrival",
            intendedScope: ["read", "display"],
            requestedItems: [],
            requireActiveStatus: false,
            clock: {
              now: new Date().toISOString().replace(/\.\d{3}Z$/, "Z"),
              timeStatus: "bounded",
              maxSkewSeconds: 60,
            },
          },
        },
        manifest: legacyV04,
      },
      options
    );
    return {
      present: true,
      verified: false,
      outcome: evaluated.outcome,
      reason: evaluated.reasonCodes[0] || "um:reason:version:legacy-v04-refused",
      reasonCodes: evaluated.reasonCodes,
      evalTrace: evaluated.evalTrace,
      receipt: evaluated.receipt,
      did_subject: legacyV04.subject || null,
      key_ref: legacyV04.signature?.keyRef || null,
      manifest_id: legacyV04["@id"] || null,
      handoff_id: (packet && packet.handoff_id) || null,
      standard: "Universal Manifest v0.7 · 6-Stage Evaluator (legacy v0.4 refused)",
      um_conformance_claimed: false,
      verified_at: new Date().toISOString(),
    };
  }

  const manifest = sessionV07.manifest;
  try {
    const sigReport = await umVerifyManifestSignatureDetailed(manifest);
    const evaluated = evaluateLabManifestSession(sessionV07, options);
    const ok = sigReport.ok === true && evaluated.ok === true;
    return {
      present: true,
      verified: ok,
      outcome: ok ? evaluated.outcome : "rejected",
      reason: ok ? "verified" : (evaluated.reasonCodes[0] || sigReport.reason || "evaluation-rejected"),
      reasonCodes: evaluated.reasonCodes,
      checks: sigReport.checks || {},
      evalTrace: evaluated.evalTrace,
      receipt: evaluated.receipt,
      ...(evaluated.sharedReceipt ? { sharedReceipt: evaluated.sharedReceipt } : {}),
      did_subject: manifest?.subject || null,
      key_ref: manifest?.signature?.keyRef || null,
      manifest_id: manifest?.["@id"] || null,
      session_id: sessionV07.sessionId || null,
      handoff_id: (packet && packet.handoff_id) || null,
      standard: "Universal Manifest v0.7 · 6-Stage Evaluator",
      um_conformance_claimed: false,
      verified_at: new Date().toISOString(),
    };
  } catch (e) {
    return { present: true, verified: false, reason: `verify-threw:${(e && e.message) || "error"}` };
  }
}

export { umBuildAndSignManifest as buildAndSignLegacyCompat };
