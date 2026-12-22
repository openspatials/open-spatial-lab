'use strict';

// Authoritative world-server `/presence` WebSocket relay service.
// Coordinates live visitor occupancy with `runtime-presence.js` tombstones,
// pairwise sessionVisitorId minting, monotonic serverRevision ordering,
// spatial LOD interest + downlink rate/byte enforcement, and WebRTC signaling.

const crypto = require('crypto');
const { PRESENCE_DEPART_TOMBSTONE_MS, PRESENCE_TTL_DEFAULT_MS } = require('./runtime-presence-policy');
const {
    normalizeInterestPolicy,
    evaluateSubscriberInterest,
    createSubscriberRateWindow,
} = require('./runtime-presence-interest');

const PRESENCE_SYNC_SCHEMA = 'presence-sync/1';
const BODY_KIND_TO_REP = Object.freeze({
    'glb-body' : 'skinned-mesh',
    'procedural-body' : 'procedural-mesh',
    'ragdoll-splat-body' : 'articulated-splat',
});
const FORBIDDEN_ID_PREFIXES = [ 'hw-', 'hardware-', 'mac-', 'device-id-', 'serial-', 'imei-' ];
const ACCOUNT_ID_PREFIXES = [ 'acct-', 'global-acct-', 'global-user-' ];

function isFiniteVec3(vec)
{
    return Array.isArray(vec) && vec.length === 3
        && Number.isFinite(vec[0]) && Number.isFinite(vec[1]) && Number.isFinite(vec[2]);
}

function isUnitQuat(q, tolerance = 1e-2)
{
    if (!Array.isArray(q) || q.length !== 4) return false;
    if (!Number.isFinite(q[0]) || !Number.isFinite(q[1]) || !Number.isFinite(q[2]) || !Number.isFinite(q[3])) return false;
    const len = Math.hypot(q[0], q[1], q[2], q[3]);
    return len > 1e-6 && Math.abs(len - 1) <= tolerance;
}

function validateInboundPose(snapshot)
{
    if (!snapshot || typeof snapshot !== 'object') return 'poseSnapshot required';
    if (snapshot.payloadSchema !== 'avatar-pose-snapshot/1') return 'invalid payloadSchema';
    const expectedRep = BODY_KIND_TO_REP[snapshot.bodyKind];
    if (!expectedRep || snapshot.sceneRepresentation !== expectedRep) return 'representation-mismatch';
    const root = snapshot.root;
    if (!root || !isFiniteVec3(root.position_m) || !isFiniteVec3(root.velocity_mps)
        || !Number.isFinite(root.yaw_rad) || !Number.isFinite(root.turnRate_radps))
    {
        return 'non-finite-pose-quaternion';
    }
    if (snapshot.jointLocalRotations && typeof snapshot.jointLocalRotations === 'object')
    {
        for (const q of Object.values(snapshot.jointLocalRotations))
        {
            if (!isUnitQuat(q)) return 'non-finite-pose-quaternion';
        }
    }
    if (snapshot.proxyTransforms && typeof snapshot.proxyTransforms === 'object')
    {
        for (const p of Object.values(snapshot.proxyTransforms))
        {
            if (!p || !isFiniteVec3(p.position_m) || !isUnitQuat(p.rotation) || !isFiniteVec3(p.scale))
            {
                return 'non-finite-pose-quaternion';
            }
        }
    }
    return null;
}

function validateInboundExpression(delta)
{
    if (!delta || typeof delta !== 'object') return 'expressionDelta required';
    if (delta.schemaRef !== 'avatar-expression/1') return 'invalid schemaRef';
    if (delta.presetWeights)
    {
        for (const val of Object.values(delta.presetWeights))
        {
            if (!Number.isFinite(val) || val < 0 || val > 1) return 'invalid-expression-delta';
        }
    }
    if (delta.visemeWeights)
    {
        for (const val of Object.values(delta.visemeWeights))
        {
            if (!Number.isFinite(val) || val < 0 || val > 1) return 'invalid-expression-delta';
        }
    }
    if (delta.lookAt)
    {
        if (!Number.isFinite(delta.lookAt.yaw_deg) || delta.lookAt.yaw_deg < -90 || delta.lookAt.yaw_deg > 90
            || !Number.isFinite(delta.lookAt.pitch_deg) || delta.lookAt.pitch_deg < -60 || delta.lookAt.pitch_deg > 60)
        {
            return 'invalid-expression-delta';
        }
    }
    return null;
}

function mintPairwiseVisitorId(worldId, seed)
{
    const digest = crypto.createHash('sha256')
        .update(String(worldId || 'world') + '::' + String(seed))
        .digest('hex')
        .slice(0, 12);
    return 'pw-' + digest;
}

function createPresenceWsService({ runtime, cfg })
{
    const worldId = (cfg && cfg.world_id) || runtime.WORLD_ID || runtime.LOCATION_ID || 'world';
    const basePolicy = normalizeInterestPolicy(cfg && cfg.interest_management);
    const sessions = new Map();       // sessionVisitorId -> session record
    const localTombstones = new Map(); // sessionVisitorId -> expiresAt_ms
    let serverRevision = 0;
    let connSeq = 0;
    let blockedResurrections = 0;
    let sweeper = null;

    function pruneTombstones(nowMs)
    {
        for (const [ id, until ] of localTombstones)
        {
            if (until <= nowMs) localTombstones.delete(id);
        }
    }

    function isTombstoned(visitorId, nowMs)
    {
        pruneTombstones(nowMs);
        if ((localTombstones.get(visitorId) || 0) > nowMs) return true;
        if (typeof runtime.isPresenceTombstoned === 'function' && runtime.isPresenceTombstoned(visitorId)) return true;
        return false;
    }

    function nextRevision()
    {
        serverRevision += 1;
        return serverRevision;
    }

    function broadcastEvent(sourceId, kind, payloadFactory, nowMs, extraBytes)
    {
        const rev = nextRevision();
        const visitorList = [];
        for (const s of sessions.values())
        {
            if (s.joined)
            {
                visitorList.push({
                    visitorId : s.sessionVisitorId,
                    position_m : s.position_m,
                    estimatedBytes : extraBytes || s.lastEncodedBytes || 180,
                });
            }
        }

        for (const sub of sessions.values())
        {
            if (!sub.joined) continue;
            if (sourceId && sub.sessionVisitorId === sourceId && (kind === 'pose-keyframe' || kind === 'pose-delta' || kind === 'expression-delta'))
            {
                continue;
            }
            let tierInfo = null;
            if (sourceId && sourceId !== sub.sessionVisitorId && (kind === 'pose-keyframe' || kind === 'pose-delta' || kind === 'expression-delta'))
            {
                const others = visitorList.filter(v => v.visitorId !== sub.sessionVisitorId);
                const interest = evaluateSubscriberInterest({
                    observerPosition_m : sub.position_m,
                    visitors : others,
                    previousTiers : sub.previousTiers,
                    policy : sub.interestPolicy,
                });
                for (const cid of interest.culledIds) sub.previousTiers.set(cid, 'culled');
                for (const [ vid, info ] of interest.visibleMap) sub.previousTiers.set(vid, info.assignedLodTier);
                tierInfo = interest.visibleMap.get(sourceId) || null;
                if (!tierInfo) continue; // culled for this subscriber
                if (kind === 'expression-delta' && !tierInfo.expressionSyncEnabled) continue;
                const pktBytes = extraBytes || 180;
                if (!sub.rateWindow.allow(nowMs, pktBytes, sub.interestPolicy.downlinkAggregateMaxPacketsPerSecond, sub.interestPolicy.downlinkMaxBytesPerSecond))
                {
                    continue;
                }
            }

            const msg = Object.assign({
                schema : PRESENCE_SYNC_SCHEMA,
                direction : 'inbound',
                kind,
                sessionVisitorId : sourceId,
                serverRevision : rev,
                at_ms : nowMs,
                frameStep : 2,
            }, tierInfo ? {
                assignedLodTier : tierInfo.assignedLodTier,
                distanceToLocal_m : Math.round(tierInfo.distance_m * 1000) / 1000,
            } : {}, payloadFactory(sub, rev));

            sub.sendFrame(msg);
        }
    }

    function removeVisitor(session, reason)
    {
        if (!session.joined) return;
        const vid = session.sessionVisitorId;
        const nowMs = Date.now();
        session.joined = false;
        sessions.delete(vid);
        localTombstones.set(vid, nowMs + PRESENCE_DEPART_TOMBSTONE_MS);
        try { runtime.departPresence({ player_id : vid, reason : reason || 'ws_leave' }); } catch (e) {}
        broadcastEvent(vid, 'leave', () => ({
            seq : ++session.outboundSeq,
            payload : { reason : reason || 'ws_leave' },
        }), nowMs, 64);
    }

    function sweepStale()
    {
        const nowMs = Date.now();
        pruneTombstones(nowMs);
        for (const session of Array.from(sessions.values()))
        {
            if (session.joined && nowMs >= session.expiresAt_ms)
            {
                const vid = session.sessionVisitorId;
                session.joined = false;
                sessions.delete(vid);
                localTombstones.set(vid, nowMs + PRESENCE_DEPART_TOMBSTONE_MS);
                try { runtime.departPresence({ player_id : vid, reason : 'ttl_expired' }); } catch (e) {}
                broadcastEvent(vid, 'reap', () => ({
                    seq : ++session.outboundSeq,
                    payload : { reason : 'stale_ttl_expired' },
                }), nowMs, 64);
                session.closeStream(1001, 'presence expired');
            }
        }
        if (sessions.size === 0 && sweeper)
        {
            clearInterval(sweeper);
            sweeper = null;
        }
    }

    function ensureSweeper()
    {
        if (sweeper) return;
        sweeper = setInterval(sweepStale, 1000);
        if (sweeper && typeof sweeper.unref === 'function') sweeper.unref();
    }

    function attach({ sendFrame, closeStream, authResult })
    {
        const cid = ++connSeq;
        const distinctSubject = authResult && authResult.subject && authResult.subject !== 'event-auth'
            ? authResult.subject
            : null;
        const baseSeed = distinctSubject
            ? `${distinctSubject}-${cid}`
            : ('conn-' + cid + '-' + crypto.randomBytes(6).toString('hex'));
        let assignedId = mintPairwiseVisitorId(worldId, baseSeed);
        if (sessions.has(assignedId)) assignedId = mintPairwiseVisitorId(worldId, baseSeed + '-' + cid);
        const session = {
            connId : cid,
            sessionVisitorId : assignedId,
            joined : false,
            displayName : 'visitor-' + cid,
            bodyKind : 'glb-body',
            sceneRepresentation : 'skinned-mesh',
            avatarRecord : null,
            position_m : [ 0, 0, 0 ],
            lastSeq : -1,
            outboundSeq : 0,
            lastEncodedBytes : 180,
            lastUplink_ms : -Infinity,
            ttl_ms : PRESENCE_TTL_DEFAULT_MS,
            expiresAt_ms : Date.now() + PRESENCE_TTL_DEFAULT_MS,
            visibilityState : 'visible',
            interestPolicy : basePolicy,
            previousTiers : new Map(),
            rateWindow : createSubscriberRateWindow(),
            sendFrame,
            closeStream,
        };

        function handleJoin(msg, nowMs)
        {
            const payload = msg.payload || {};
            const requestedId = typeof msg.sessionVisitorId === 'string' ? msg.sessionVisitorId : '';
            const policy = payload.visitorIdPolicy || { mode : 'pairwise-world-pseudonym', permanentCorrelationConsent : { granted : false } };
            const lowerReq = requestedId.toLowerCase();
            if (FORBIDDEN_ID_PREFIXES.some(p => lowerReq.startsWith(p)))
            {
                return sendFrame({ schema : PRESENCE_SYNC_SCHEMA, kind : 'error', error : 'unconsented-permanent-id-correlation', serverRevision : nextRevision() });
            }
            const consentGranted = policy.permanentCorrelationConsent && policy.permanentCorrelationConsent.granted === true;
            if ((policy.mode === 'consented-persistent' && !consentGranted) || (!consentGranted && ACCOUNT_ID_PREFIXES.some(p => lowerReq.startsWith(p))))
            {
                return sendFrame({ schema : PRESENCE_SYNC_SCHEMA, kind : 'error', error : 'unconsented-permanent-id-correlation', serverRevision : nextRevision() });
            }

            if (payload.rejoin !== true && requestedId && isTombstoned(requestedId, nowMs))
            {
                blockedResurrections += 1;
                if (typeof runtime.recordPresenceResurrectionBlocked === 'function') runtime.recordPresenceResurrectionBlocked();
                return sendFrame({
                    schema : PRESENCE_SYNC_SCHEMA,
                    kind : 'tombstone-rejected',
                    sessionVisitorId : requestedId,
                    reason : 'departed_recently',
                    serverRevision : nextRevision(),
                });
            }

            if (requestedId && consentGranted) session.sessionVisitorId = requestedId;
            else if (requestedId && requestedId.startsWith('pw-') && payload.preservePairwiseId) session.sessionVisitorId = requestedId;

            if (payload.rejoin === true) localTombstones.delete(session.sessionVisitorId);
            if (payload.bodyKind && !BODY_KIND_TO_REP[payload.bodyKind])
            {
                return sendFrame({ schema : PRESENCE_SYNC_SCHEMA, kind : 'error', error : 'representation-mismatch', serverRevision : nextRevision() });
            }

            session.bodyKind = payload.bodyKind || 'glb-body';
            session.sceneRepresentation = payload.sceneRepresentation || BODY_KIND_TO_REP[session.bodyKind];
            if (session.sceneRepresentation !== BODY_KIND_TO_REP[session.bodyKind])
            {
                return sendFrame({ schema : PRESENCE_SYNC_SCHEMA, kind : 'error', error : 'representation-mismatch', serverRevision : nextRevision() });
            }
            session.displayName = typeof payload.displayName === 'string' ? payload.displayName.slice(0, 80) : session.displayName;
            session.avatarRecord = payload.avatarRecord || null;
            if (isFiniteVec3(payload.position_m)) session.position_m = payload.position_m.slice();
            session.ttl_ms = Math.max(1000, Math.min(60000, Number(payload.requestedTtl_ms) || PRESENCE_TTL_DEFAULT_MS));
            session.visibilityState = payload.visibilityState === 'hidden' ? 'hidden' : 'visible';
            session.expiresAt_ms = nowMs + session.ttl_ms;
            if (payload.interestManagement) session.interestPolicy = normalizeInterestPolicy(payload.interestManagement);
            session.joined = true;
            sessions.set(session.sessionVisitorId, session);
            ensureSweeper();

            try
            {
                runtime.registerPresence({
                    player_id : session.sessionVisitorId,
                    display_name : session.displayName,
                    avatar_id : session.sessionVisitorId,
                    position : session.position_m,
                    ttl_ms : session.ttl_ms,
                }, 'ws_presence');
            }
            catch (e) {}

            const existing = [];
            for (const other of sessions.values())
            {
                if (other.joined && other.sessionVisitorId !== session.sessionVisitorId)
                {
                    existing.push({
                        sessionVisitorId : other.sessionVisitorId,
                        displayName : other.displayName,
                        bodyKind : other.bodyKind,
                        sceneRepresentation : other.sceneRepresentation,
                        position_m : other.position_m,
                        avatarRecord : other.avatarRecord,
                    });
                }
            }
            sendFrame({
                schema : PRESENCE_SYNC_SCHEMA,
                direction : 'inbound',
                kind : 'hello',
                sessionVisitorId : session.sessionVisitorId,
                serverRevision : nextRevision(),
                visitors : existing,
                interestManagement : session.interestPolicy,
                at_ms : nowMs,
            });
            broadcastEvent(session.sessionVisitorId, 'join', () => ({
                seq : ++session.outboundSeq,
                payload : {
                    displayName : session.displayName,
                    bodyKind : session.bodyKind,
                    sceneRepresentation : session.sceneRepresentation,
                    avatarRecord : session.avatarRecord,
                },
            }), nowMs, 128);
        }

        function onMessage(text)
        {
            let msg;
            try { msg = JSON.parse(text); }
            catch (e) { return; }
            if (!msg || typeof msg !== 'object') return;
            const nowMs = Date.now();
            const vid = msg.sessionVisitorId || session.sessionVisitorId;

            if (msg.kind === 'join') return handleJoin(msg, nowMs);

            // Reject heartbeat/pose for departed tombstoned visitors (no ghost resurrection).
            if (!session.joined || (vid !== session.sessionVisitorId && isTombstoned(vid, nowMs)) || isTombstoned(session.sessionVisitorId, nowMs))
            {
                if (isTombstoned(vid, nowMs) || isTombstoned(session.sessionVisitorId, nowMs))
                {
                    blockedResurrections += 1;
                    if (typeof runtime.recordPresenceResurrectionBlocked === 'function') runtime.recordPresenceResurrectionBlocked();
                    return sendFrame({
                        schema : PRESENCE_SYNC_SCHEMA,
                        kind : 'tombstone-rejected',
                        sessionVisitorId : vid,
                        reason : 'departed_recently',
                        serverRevision : nextRevision(),
                    });
                }
                return sendFrame({ schema : PRESENCE_SYNC_SCHEMA, kind : 'error', error : 'not_joined', serverRevision : nextRevision() });
            }

            if (msg.kind === 'leave')
            {
                return removeVisitor(session, (msg.payload && msg.payload.reason) || 'explicit_leave');
            }

            if (msg.kind === 'heartbeat' || msg.kind === 'visibility-ttl-change')
            {
                if (msg.kind === 'visibility-ttl-change' && msg.payload)
                {
                    session.visibilityState = msg.payload.visibilityState === 'hidden' ? 'hidden' : 'visible';
                    session.ttl_ms = Math.max(1000, Math.min(60000, Number(msg.payload.requestedTtl_ms) || (session.visibilityState === 'hidden' ? 30000 : 10000)));
                }
                session.expiresAt_ms = nowMs + session.ttl_ms;
                try { runtime.heartbeatPresence({ player_id : session.sessionVisitorId, position : session.position_m }); } catch (e) {}
                return;
            }

            if (msg.kind === 'interest-update')
            {
                if (msg.payload && msg.payload.interestManagement)
                {
                    session.interestPolicy = normalizeInterestPolicy(msg.payload.interestManagement);
                }
                if (msg.payload && isFiniteVec3(msg.payload.position_m))
                {
                    session.position_m = msg.payload.position_m.slice();
                }
                const others = Array.from(sessions.values())
                    .filter(o => o.joined && o.sessionVisitorId !== session.sessionVisitorId)
                    .map(o => ({ visitorId : o.sessionVisitorId, position_m : o.position_m, estimatedBytes : o.lastEncodedBytes }));
                const interest = evaluateSubscriberInterest({
                    observerPosition_m : session.position_m,
                    visitors : others,
                    previousTiers : session.previousTiers,
                    policy : session.interestPolicy,
                });
                const activeTiers = {};
                for (const [ k, v ] of interest.visibleMap) activeTiers[k] = v.assignedLodTier;
                return sendFrame({
                    schema : PRESENCE_SYNC_SCHEMA,
                    kind : 'interest-update',
                    sessionVisitorId : session.sessionVisitorId,
                    serverRevision : nextRevision(),
                    payload : {
                        interestRadius_m : session.interestPolicy.interestRadius_m,
                        culledIds : interest.culledIds,
                        activeTiers,
                        aggregatePacketsPerSecond : interest.aggregatePacketsPerSecond,
                        aggregateBytesPerSecond : interest.aggregateBytesPerSecond,
                    },
                });
            }

            if (msg.kind === 'pose-keyframe' || msg.kind === 'pose-delta' || msg.kind === 'pose')
            {
                const snap = msg.payload && msg.payload.poseSnapshot;
                const fault = validateInboundPose(snap);
                if (fault)
                {
                    return sendFrame({ schema : PRESENCE_SYNC_SCHEMA, kind : 'error', error : fault, serverRevision : nextRevision() });
                }
                const minInterval = 1000 / Math.min(30, session.interestPolicy.uplinkMaxPacketsPerSecond || 30);
                if (nowMs - session.lastUplink_ms < minInterval - 2)
                {
                    return; // enforce <= 30 Hz uplink cap server-side
                }
                session.lastUplink_ms = nowMs;
                session.position_m = snap.root.position_m.slice();
                session.expiresAt_ms = nowMs + session.ttl_ms;
                session.lastEncodedBytes = (snap.quantizationApplied && snap.quantizationApplied.encodedBytes) || 180;
                const seq = Number.isInteger(msg.seq) ? msg.seq : ++session.lastSeq;
                session.lastSeq = Math.max(session.lastSeq, seq);
                const outKind = snap.frameKind === 'keyframe' ? 'pose-keyframe' : 'pose-delta';
                broadcastEvent(session.sessionVisitorId, outKind, () => ({
                    seq,
                    payload : { poseSnapshot : snap },
                }), nowMs, session.lastEncodedBytes);
                return;
            }

            if (msg.kind === 'expression-delta')
            {
                const delta = msg.payload && msg.payload.expressionDelta;
                const fault = validateInboundExpression(delta);
                if (fault)
                {
                    return sendFrame({ schema : PRESENCE_SYNC_SCHEMA, kind : 'error', error : fault, serverRevision : nextRevision() });
                }
                session.expiresAt_ms = nowMs + session.ttl_ms;
                broadcastEvent(session.sessionVisitorId, 'expression-delta', () => ({
                    seq : Number.isInteger(msg.seq) ? msg.seq : ++session.outboundSeq,
                    payload : { expressionDelta : delta },
                }), nowMs, delta.encodedBytes || 32);
                return;
            }

            if (msg.kind === 'rtc-offer' || msg.kind === 'rtc-answer' || msg.kind === 'rtc-ice')
            {
                const targetId = msg.toVisitorId || (msg.payload && msg.payload.toVisitorId);
                const target = targetId ? sessions.get(targetId) : null;
                if (!target || !target.joined) return;
                target.sendFrame({
                    schema : PRESENCE_SYNC_SCHEMA,
                    kind : msg.kind,
                    fromVisitorId : session.sessionVisitorId,
                    toVisitorId : target.sessionVisitorId,
                    serverRevision : nextRevision(),
                    payload : msg.payload || {},
                });
            }
        }

        function cleanup()
        {
            if (session.joined) removeVisitor(session, 'socket_closed');
        }

        return { sessionVisitorId : assignedId, onMessage, cleanup };
    }

    return {
        attach,
        sweepStale,
        stop()
        {
            if (sweeper) { clearInterval(sweeper); sweeper = null; }
            sessions.clear();
            localTombstones.clear();
        },
        getMetrics()
        {
            return {
                activeSessions : sessions.size,
                serverRevision,
                blockedResurrections,
            };
        },
    };
}

module.exports = { createPresenceWsService, mintPairwiseVisitorId };
