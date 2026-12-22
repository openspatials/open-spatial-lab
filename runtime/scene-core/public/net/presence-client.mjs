// Neutral live multi-visitor presence runtime client (presence-sync/1).
// Implements Frame Step 2 (stepNetworkIn -> networkMirrorStates + visitors writes)
// and Frame Step 10 (stepNetworkOut -> quantized pose/expression uplink <= 30 Hz).
// Zero renderer, DOM, socket, or BroadcastChannel globals; transports injected cleanly.

import {
  DEFAULT_INTEREST_POLICY,
  DEFAULT_INTERPOLATION_CONFIG,
  DEFAULT_LIFECYCLE_CONFIG,
  DEFAULT_VISITOR_ID_POLICY,
  PRESENCE_SYNC_SCHEMA,
  buildPresenceCapabilities,
  isFiniteNumber,
  validateExpressionDelta,
  validatePoseSnapshot,
  validateVisitorIdPolicy,
} from "./presence-contract.mjs";
import { createInterpolationBuffer } from "./interpolation-buffer.mjs";
import {
  createLifecycleRegistry,
  evaluateCrowdInterest,
  validateInterestManagement,
} from "./interest-policy.mjs";
import {
  createUplinkRateLimiter,
  packExpressionDelta,
  packPoseSnapshot,
} from "./pose-quantizer.mjs";

function derivePairwiseId(worldOrigin, baseIdentity) {
  const input = `${worldOrigin || "world"}::${baseIdentity || "visitor"}`;
  let hash = 2166136261;
  for (let i = 0; i < input.length; i += 1) {
    hash ^= input.charCodeAt(i);
    hash = Math.imul(hash, 16777619) >>> 0;
  }
  return `pw-${hash.toString(36).padStart(7, "0")}`;
}

export function assertVisitorsWriterBoundary(layerWriter) {
  if (!layerWriter) return;
  if (layerWriter.layer !== "visitors" && layerWriter.layerName !== "visitors") {
    const err = new Error(`Presence client may only write to layer 'visitors', got '${layerWriter.layer || layerWriter.layerName}'`);
    err.fault = "cross-layer-write-violation";
    throw err;
  }
  if (layerWriter.writerKind !== "application" || layerWriter.writerId !== "app:visitors") {
    const err = new Error("Presence client requires writerKind 'application' and writerId 'app:visitors'");
    err.fault = "cross-layer-write-violation";
    throw err;
  }
}

export function createPresenceClient({
  worldOrigin = "local://world",
  baseIdentity = "visitor-session",
  sessionMode = "live-world",
  transportMode = sessionMode === "local-preview" ? "broadcast-channel-local-preview" : "world-server-ws",
  visitorIdPolicy = DEFAULT_VISITOR_ID_POLICY,
  interpolation = DEFAULT_INTERPOLATION_CONFIG,
  interestManagement = DEFAULT_INTEREST_POLICY,
  lifecycle = DEFAULT_LIFECYCLE_CONFIG,
  transport = null,
  layerWriter = null,
  visitorsSyncAdapter = null,
} = {}) {
  if (sessionMode !== "live-world" && sessionMode !== "local-preview") {
    throw new Error(`Invalid sessionMode '${sessionMode}'`);
  }
  if (sessionMode === "live-world" && transportMode === "broadcast-channel-local-preview") {
    const err = new Error("broadcast-channel-local-preview transport is quarantined to sessionMode 'local-preview'");
    err.fault = "broadcast-channel-live-leak";
    throw err;
  }
  assertVisitorsWriterBoundary(layerWriter);

  const policyCheck = validateInterestManagement(interestManagement);
  if (!policyCheck.ok) {
    const err = new Error(`Invalid interest policy: ${policyCheck.errors.join("; ")}`);
    err.fault = policyCheck.fault;
    throw err;
  }

  let currentWorldOrigin = String(worldOrigin);
  let sessionVisitorId = visitorIdPolicy.mode === "consented-persistent"
    ? baseIdentity
    : derivePairwiseId(currentWorldOrigin, baseIdentity);

  const idCheck = validateVisitorIdPolicy(visitorIdPolicy, [sessionVisitorId]);
  if (!idCheck.ok) {
    const err = new Error(`Invalid visitorIdPolicy: ${idCheck.errors.join("; ")}`);
    err.fault = idCheck.fault;
    throw err;
  }

  const interp = createInterpolationBuffer(interpolation);
  const registry = createLifecycleRegistry(lifecycle);
  const rateLimiter = createUplinkRateLimiter({ maxPacketsPerSecond: interestManagement.uplinkMaxPacketsPerSecond });

  const visitorsMeta = new Map();
  const previousTiers = new Map();
  let lastServerRevision = -1;
  let outboundSeq = 0;
  let lastPackedPose = null;
  let lastPackedExpression = null;
  let worldRebuildCount = 0;
  let transportEventsOut = [];
  let sceneWritesLog = [];

  function sendPacket(packet) {
    transportEventsOut.push(packet);
    if (transportEventsOut.length > 256) transportEventsOut.shift();
    if (transport && typeof transport.send === "function") {
      transport.send(packet);
    }
    return packet;
  }

  function recordSceneWrite(op, entityId, now_ms, extra = {}) {
    const entry = {
      at_ms: now_ms,
      op,
      targetLayer: "visitors",
      layerRole: "application",
      sourceFormat: "application",
      writerKind: "application",
      writerId: "app:visitors",
      entityId,
      syncKind: "in-place",
      worldRebuilds: worldRebuildCount,
      ...extra,
    };
    sceneWritesLog.push(entry);
    if (sceneWritesLog.length > 512) sceneWritesLog.shift();
    return entry;
  }

  function handleJoin(msg, now_ms) {
    const vid = msg.sessionVisitorId;
    if (!vid || vid === sessionVisitorId) return { accepted: false, reason: "self-or-missing" };
    const idRes = validateVisitorIdPolicy(visitorIdPolicy, [vid]);
    if (!idRes.ok) return { accepted: false, fault: idRes.fault, errors: idRes.errors };
    registry.join(vid, now_ms, msg.payload || {});
    visitorsMeta.set(vid, {
      sessionVisitorId: vid,
      displayName: msg.payload?.displayName || vid,
      bodyKind: msg.payload?.bodyKind || "glb-body",
      sceneRepresentation: msg.payload?.sceneRepresentation || "skinned-mesh",
      avatarRecord: msg.payload?.avatarRecord || null,
    });
    return { accepted: true };
  }

  function handlePose(msg, now_ms) {
    const vid = msg.sessionVisitorId;
    if (!vid || vid === sessionVisitorId) return { accepted: false, reason: "self-or-missing" };
    const snap = msg.payload?.poseSnapshot;
    const valid = validatePoseSnapshot(snap);
    if (!valid.ok) return { accepted: false, fault: valid.fault, errors: valid.errors };

    if (!registry.isActive(vid)) {
      const touched = registry.touch(vid, now_ms, { kind: msg.kind || "pose-keyframe" });
      if (!touched.ok) {
        return { accepted: false, ignored: true, reason: touched.reason, tombstoned: touched.tombstoned };
      }
    } else {
      registry.touch(vid, now_ms, { kind: msg.kind || "pose-delta" });
    }

    const pushed = interp.pushSnapshot(vid, snap, {
      seq: msg.seq,
      serverRevision: msg.serverRevision,
      receivedAt_ms: now_ms,
    });
    if (!pushed.accepted) return pushed;

    const meta = visitorsMeta.get(vid) || {};
    meta.bodyKind = snap.bodyKind;
    meta.sceneRepresentation = snap.sceneRepresentation;
    meta.lastPosition_m = snap.root.position_m;
    meta.lastEncodedBytes = snap.quantizationApplied.encodedBytes;
    visitorsMeta.set(vid, meta);
    return { accepted: true, ...pushed };
  }

  function handleExpression(msg, now_ms) {
    const vid = msg.sessionVisitorId;
    if (!vid || vid === sessionVisitorId) return { accepted: false, reason: "self-or-missing" };
    const delta = msg.payload?.expressionDelta;
    const valid = validateExpressionDelta(delta);
    if (!valid.ok) return { accepted: false, fault: valid.fault, errors: valid.errors };
    const touched = registry.touch(vid, now_ms, { kind: "expression-delta" });
    if (!touched.ok) return { accepted: false, ignored: true, reason: touched.reason, tombstoned: touched.tombstoned };
    interp.pushExpressionDelta(vid, delta);
    return { accepted: true };
  }

  function handleLeave(msg, now_ms) {
    const vid = msg.sessionVisitorId;
    if (!vid) return { accepted: false };
    const out = registry.leave(vid, now_ms);
    interp.removeVisitor(vid);
    previousTiers.delete(vid);
    visitorsMeta.delete(vid);
    if (visitorsSyncAdapter && typeof visitorsSyncAdapter.removeVisitor === "function") {
      visitorsSyncAdapter.removeVisitor(vid, now_ms, recordSceneWrite);
    }
    return { accepted: true, departed: out.departed };
  }

  function onRemoteMessage(msg, now_ms) {
    if (!msg || typeof msg !== "object" || !isFiniteNumber(now_ms)) {
      return { accepted: false, reason: "invalid-message" };
    }
    if (typeof msg.serverRevision === "number") {
      if (msg.serverRevision < lastServerRevision && msg.kind !== "resync") {
        return { accepted: false, fault: "non-monotonic-event-order", reason: "stale-server-revision" };
      }
      lastServerRevision = msg.serverRevision;
    }
    switch (msg.kind) {
      case "hello": {
        if (msg.sessionVisitorId) sessionVisitorId = msg.sessionVisitorId;
        const peers = Array.isArray(msg.visitors) ? msg.visitors : [];
        for (const peer of peers) handleJoin({ sessionVisitorId: peer.sessionVisitorId, payload: peer }, now_ms);
        return { accepted: true, helloCount: peers.length };
      }
      case "join":
      case "visitor-joined":
        return handleJoin(msg, now_ms);
      case "heartbeat":
        if (!msg.sessionVisitorId || msg.sessionVisitorId === sessionVisitorId) return { accepted: false };
        return registry.touch(msg.sessionVisitorId, now_ms, { kind: "heartbeat" });
      case "visibility-ttl-change":
        return registry.setVisibility(msg.sessionVisitorId, msg.payload?.visibilityState, now_ms)
          ? { accepted: true }
          : { accepted: false, reason: "unknown-visitor" };
      case "pose-keyframe":
      case "pose-delta":
        return handlePose(msg, now_ms);
      case "expression-delta":
        return handleExpression(msg, now_ms);
      case "leave":
      case "reap":
      case "visitor-left":
      case "visitor-reaped":
        return handleLeave(msg, now_ms);
      default:
        return { accepted: false, reason: `unhandled-kind:${msg.kind}` };
    }
  }

  function stepNetworkIn(now_ms, localPosition_m = [0, 0, 0]) {
    if (!isFiniteNumber(now_ms)) throw new TypeError("stepNetworkIn requires finite now_ms");
    const reapedIds = registry.reapStale(now_ms);
    for (const rid of reapedIds) {
      interp.removeVisitor(rid);
      previousTiers.delete(rid);
      visitorsMeta.delete(rid);
      if (visitorsSyncAdapter && typeof visitorsSyncAdapter.removeVisitor === "function") {
        visitorsSyncAdapter.removeVisitor(rid, now_ms, recordSceneWrite);
      }
    }

    const candidates = [];
    for (const vid of registry.activeIds()) {
      const sampled = interp.sampleVisitor(vid, now_ms);
      const meta = visitorsMeta.get(vid);
      if (!sampled && !meta?.lastPosition_m) continue;
      candidates.push({
        visitorId: vid,
        position_m: sampled ? sampled.position_m : meta.lastPosition_m,
        estimatedBytesPerPacket: meta?.lastEncodedBytes ?? 180,
        sampled,
      });
    }

    const interest = evaluateCrowdInterest({
      localPosition_m,
      visitors: candidates,
      previousTiers,
      policy: interestManagement,
    });

    const networkMirrorStates = [];
    const activeTiers = {};
    for (const entry of interest.visible) {
      previousTiers.set(entry.visitorId, entry.tier);
      activeTiers[entry.visitorId] = entry.tier;
      const cand = candidates.find((c) => c.visitorId === entry.visitorId);
      if (cand?.sampled) {
        const state = {
          ...cand.sampled,
          assignedLodTier: entry.tier,
          avatarLodTarget: entry.avatarLodTarget,
          distanceToLocal_m: entry.distance_m,
          meta: visitorsMeta.get(entry.visitorId) || null,
        };
        networkMirrorStates.push(state);
        if (visitorsSyncAdapter && typeof visitorsSyncAdapter.syncVisitor === "function") {
          visitorsSyncAdapter.syncVisitor(state, now_ms, recordSceneWrite);
        }
      }
    }

    const culledIds = interest.culled.map((c) => c.visitorId);
    for (const cid of culledIds) {
      previousTiers.set(cid, "culled");
      if (visitorsSyncAdapter && typeof visitorsSyncAdapter.setCulled === "function") {
        visitorsSyncAdapter.setCulled(cid, true, now_ms, recordSceneWrite);
      }
    }

    return {
      frameStep: 2,
      at_ms: now_ms,
      networkMirrorStates,
      culledIds,
      reapedIds,
      activeTiers,
      aggregatePacketsPerSecond: interest.aggregatePacketsPerSecond,
      aggregateBytesPerSecond: interest.aggregateBytesPerSecond,
      worldRebuildCount,
    };
  }

  function stepNetworkOut(now_ms, localPoseInput, localExpressionInput = null, options = {}) {
    if (!isFiniteNumber(now_ms)) throw new TypeError("stepNetworkOut requires finite now_ms");
    if (!options.force && !rateLimiter.canSend(now_ms)) {
      return { sent: false, reason: "rate-limited", frameStep: 10 };
    }
    const poseSnapshot = packPoseSnapshot({ ...localPoseInput, capturedAt_ms: now_ms }, lastPackedPose, options);
    lastPackedPose = poseSnapshot;
    const seq = ++outboundSeq;
    rateLimiter.markSent(now_ms);

    const poseEnvelope = {
      schema: PRESENCE_SYNC_SCHEMA,
      direction: "outbound",
      kind: poseSnapshot.frameKind === "keyframe" ? "pose-keyframe" : "pose-delta",
      sessionVisitorId,
      seq,
      frameStep: 10,
      payload: { poseSnapshot },
    };
    sendPacket(poseEnvelope);

    let expressionEnvelope = null;
    if (localExpressionInput) {
      const packedExpr = packExpressionDelta(
        { ...localExpressionInput, capturedAt_ms: now_ms },
        lastPackedExpression,
        options,
      );
      if (packedExpr) {
        lastPackedExpression = packedExpr.nextState;
        expressionEnvelope = {
          schema: PRESENCE_SYNC_SCHEMA,
          direction: "outbound",
          kind: "expression-delta",
          sessionVisitorId,
          seq: ++outboundSeq,
          frameStep: 10,
          payload: { expressionDelta: packedExpr.payload },
        };
        sendPacket(expressionEnvelope);
      }
    }

    return { sent: true, frameStep: 10, poseEnvelope, expressionEnvelope };
  }

  function crossWorld(nextWorldOrigin, nextBaseIdentity = baseIdentity) {
    currentWorldOrigin = String(nextWorldOrigin);
    if (visitorIdPolicy.rotatesOnWorldCrossing) {
      sessionVisitorId = derivePairwiseId(currentWorldOrigin, nextBaseIdentity);
    }
    interp.clear();
    previousTiers.clear();
    visitorsMeta.clear();
    lastPackedPose = null;
    lastPackedExpression = null;
    lastServerRevision = -1;
    return sessionVisitorId;
  }

  return {
    get schema() { return PRESENCE_SYNC_SCHEMA; },
    get worldOrigin() { return currentWorldOrigin; },
    get sessionVisitorId() { return sessionVisitorId; },
    get sessionMode() { return sessionMode; },
    get transportMode() { return transportMode; },
    getCapabilities: (opts = {}) => buildPresenceCapabilities({ sessionMode, transportMode, ...opts }),
    onRemoteMessage,
    stepNetworkIn,
    stepNetworkOut,
    crossWorld,
    leaveSelf: (now_ms, reason = "explicit-leave") => sendPacket({
      schema: PRESENCE_SYNC_SCHEMA,
      direction: "outbound",
      kind: "leave",
      sessionVisitorId,
      seq: ++outboundSeq,
      frameStep: 10,
      payload: { reason },
      at_ms: now_ms,
    }),
    getState: (now_ms = 0) => ({
      worldOrigin: currentWorldOrigin,
      sessionVisitorId,
      sessionMode,
      transportMode,
      activeVisitorIds: registry.activeIds(),
      tombstonedVisitorIds: registry.tombstonedIds(now_ms),
      blockedResurrections: registry.blockedResurrections,
      worldRebuildCount,
      sceneWritesCount: sceneWritesLog.length,
    }),
    getSceneWrites: () => sceneWritesLog.slice(),
    getSentPackets: () => transportEventsOut.slice(),
  };
}
