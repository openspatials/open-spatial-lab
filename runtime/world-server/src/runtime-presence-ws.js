'use strict';

// Authoritative world-server `/presence` WebSocket relay service.
// Coordinates live visitor occupancy with `runtime-presence.js` tombstones,
// pairwise sessionVisitorId minting, monotonic serverRevision ordering,
// spatial LOD interest + downlink rate/byte enforcement, and WebRTC signaling.

const crypto = require('crypto');
const { PRESENCE_DEPART_TOMBSTONE_MS, PRESENCE_TTL_DEFAULT_MS, PRESENCE_MAX_PLAYERS, FARTHEST_M } = require('./runtime-presence-policy');
const {
    normalizeInterestPolicy,
    createVisitorIndex,
    evaluateSubscriberInterest,
    createSubscriberRateWindow,
} = require('./runtime-presence-interest');

const PRESENCE_SYNC_SCHEMA = 'presence-sync/1';
/** Who is near whom is worked out this often, once for the whole world, whatever the number of movements. */
const NEARNESS_INTERVAL_MS = 200;
/** A connected visitor's entry on the world's list is renewed this often. */
const LIST_RENEW_MS = 2500;
const BODY_KIND_TO_REP = Object.freeze({
    'glb-body' : 'skinned-mesh',
    'procedural-body' : 'procedural-mesh',
    'ragdoll-splat-body' : 'articulated-splat',
});
const FORBIDDEN_ID_PREFIXES = [ 'hw-', 'hardware-', 'mac-', 'device-id-', 'serial-', 'imei-' ];
const ACCOUNT_ID_PREFIXES = [ 'acct-', 'global-acct-', 'global-user-' ];

/** What one line may send: the longest message, the most joints or proxies of one body, and the messages of one second. */
const MAX_MESSAGE_CHARS = 32768, MAX_BODY_PARTS = 64, MAX_MESSAGES_PER_SECOND = 200, MAX_JOINS_PER_10_S = 10;
/** The deepest a message may be nested: deeper ones can be read and not written again. */
const MAX_DEPTH = 16;
/** What another visitor's avatar record and one call signal may take up, and the longest name of a body part. */
const MAX_RECORD_CHARS = 16384, MAX_SIGNAL_CHARS = 16384, MAX_WORD_CHARS = 40;
/** A quantized movement is far shorter than its JSON; one that is more than this many times shorter costs its length. */
const JSON_PER_BYTE = 16;
/** Of one second: the expressions, call signals and questions about who is near that are taken from one line, the
 *  expressions one subscriber gets (a part of its whole budget), and the call signals. */
const MAX_EXPRESSIONS_PER_SECOND = 20, MAX_SIGNALS_PER_SECOND = 30, MAX_ASKS_PER_SECOND = 10, EXPRESSION_SHARE = 1 / 4;
const MAX_SIGNAL_CHARS_PER_SECOND = 65536;
/** For joins and new interests, who is near whom is worked out at once, but at most this often in a second. */
const MAX_NEARNESS_PER_SECOND = 20;
/** An entry on the world's list is renewed by messages at most this often. */
const LIST_AGAIN_MS = 500;
/** A line on which nobody has joined for this long is closed. */
const IDLE_LINE_MS = 60000;
/** An id a visitor may choose: plain signs, and no name that every object has. */
const CHOSEN_ID = /^[\w.:~#/@-]{1,120}$/;

function isFiniteVec3(vec)
{
    return Array.isArray(vec) && vec.length === 3
        && vec.every((value) => Number.isFinite(value) && Math.abs(value) <= FARTHEST_M);
}

/** Whether a JSON text is nested deeper than `limit`, read without going down into it. */
function deeperThan(text, limit)
{
    let depth = 0, inText = false;
    for (let i = 0; i < text.length; i += 1)
    {
        const c = text.charCodeAt(i);
        if (inText) { if (c === 92) i += 1; else if (c === 34) inText = false; }
        else if (c === 34) inText = true;
        else if (c === 91 || c === 123) { depth += 1; if (depth > limit) return true; }
        else if (c === 93 || c === 125) depth -= 1;
    }
    return false;
}

const isObject = v => v !== null && typeof v === 'object' && !Array.isArray(v);
const isNumber = v => Number.isFinite(v) && Math.abs(v) <= 1e15;
const word = v => (typeof v === 'string' && v.length <= MAX_WORD_CHARS ? v : undefined);
/** An object's own members as [name, value], or null when it is no object or has too many or too long names. */
function parts(value, most)
{
    if (!isObject(value)) return null;
    const list = Object.entries(value);
    return list.length <= most && list.every(([ name ]) => name.length <= MAX_WORD_CHARS && !(name in {})) ? list : null;
}
const mapped = (value, clean) => Object.fromEntries(Object.entries(value).map(([ name, entry ]) => [ name, clean(entry) ]));

/** A pose that passed validateInboundPose, with the members the contract knows and no others: nothing else goes on to neighbors. */
function plainPose(s)
{
    const { root, quantizationApplied : applied } = s;
    return {
        payloadSchema : s.payloadSchema,
        frameKind : s.frameKind === 'keyframe' ? 'keyframe' : 'delta',
        capturedAt_ms : isNumber(s.capturedAt_ms) ? s.capturedAt_ms : 0,
        bodyKind : s.bodyKind,
        sceneRepresentation : s.sceneRepresentation,
        jointSubsetMode : word(s.jointSubsetMode),
        root : {
            position_m : root.position_m.slice(), velocity_mps : root.velocity_mps.slice(), yaw_rad : root.yaw_rad, turnRate_radps : root.turnRate_radps,
            grounded : root.grounded === undefined ? undefined : root.grounded === true,
            gait : word(root.gait), jumpPhase : word(root.jumpPhase), posture : word(root.posture),
        },
        ...(s.jointLocalRotations ? { jointLocalRotations : mapped(s.jointLocalRotations, q => q.slice()) } : {}),
        ...(s.proxyTransforms ? { proxyTransforms : mapped(s.proxyTransforms, p => ({ role : word(p.role), position_m : p.position_m.slice(), rotation : p.rotation.slice(), scale : p.scale.slice() })) } : {}),
        ...(applied ? { quantizationApplied : {
            positionResolution_mm : isNumber(applied.positionResolution_mm) ? applied.positionResolution_mm : undefined,
            quaternionEncoding : word(applied.quaternionEncoding), encodedBytes : applied.encodedBytes,
        } } : {}),
    };
}

/** What a movement takes of a subscriber's budget: what it says, and never less than its parts or its JSON make likely. */
function costOf(pose, chars)
{
    const count = Object.keys(pose.jointLocalRotations || {}).length * 4 + Object.keys(pose.proxyTransforms || {}).length * 16;
    return Math.ceil(Math.max((pose.quantizationApplied && pose.quantizationApplied.encodedBytes) || 180, 24 + count, chars / JSON_PER_BYTE));
}

/** An expression that passed validateInboundExpression, with the members the contract knows and no others. */
function plainExpression(d)
{
    return {
        schemaRef : d.schemaRef,
        capturedAt_ms : isNumber(d.capturedAt_ms) ? d.capturedAt_ms : 0,
        expressionWeightBits : d.expressionWeightBits === 7 ? 7 : 8,
        ...(d.presetWeights ? { presetWeights : Object.assign({}, d.presetWeights) } : {}),
        ...(d.visemeWeights ? { visemeWeights : Object.assign({}, d.visemeWeights) } : {}),
        ...(d.lookAt ? { lookAt : { yaw_deg : d.lookAt.yaw_deg, pitch_deg : d.lookAt.pitch_deg } } : {}),
        ...(d.encodedBytes !== undefined ? { encodedBytes : d.encodedBytes } : {}),
    };
}

/** What a visitor says about its avatar, when it is an object of a sensible size; else null. */
const plainRecord = record => (isObject(record) && JSON.stringify(record).length <= MAX_RECORD_CHARS ? record : null);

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
    const claimed = snapshot.quantizationApplied && snapshot.quantizationApplied.encodedBytes;
    if (claimed !== undefined && !(Number.isInteger(claimed) && claimed >= 1 && claimed <= 4096)) return 'invalid-encoded-bytes';
    for (const named of [ snapshot.jointLocalRotations, snapshot.proxyTransforms ])
    {
        if (named !== undefined && named !== null && !parts(named, MAX_BODY_PARTS)) return 'too-many-body-parts';
    }
    const root = snapshot.root;
    if (!root || !isFiniteVec3(root.position_m) || !isFiniteVec3(root.velocity_mps)
        || !isNumber(root.yaw_rad) || !isNumber(root.turnRate_radps))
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
    if (delta.encodedBytes !== undefined && !(Number.isInteger(delta.encodedBytes) && delta.encodedBytes >= 1 && delta.encodedBytes <= 512)) return 'invalid-expression-delta';
    for (const named of [ delta.presetWeights, delta.visemeWeights ]) if (named && !parts(named, MAX_BODY_PARTS)) return 'invalid-expression-delta';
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

/** The time of day when the server started, plus the time since: a clock that is set does not stop or empty a limit. */
const STARTED_MS = Date.now() - performance.now();
const clock = () => Math.round(STARTED_MS + performance.now());

/** The whole pose after `delta`: a keyframe for a subscriber that missed the poses before it. */
function wholePose(before, snapshot)
{
    const base = snapshot.frameKind === 'keyframe' || !before ? {} : before;
    // A body has a set number of parts: names that keep coming anew do not pile up.
    const joined = (old, now) => {
        const all = Object.assign({}, old, now);
        return Object.keys(all).length <= MAX_BODY_PARTS ? all : Object.assign({}, now);
    };
    const whole = Object.assign({}, snapshot, {
        frameKind : 'keyframe',
        jointLocalRotations : joined(base.jointLocalRotations, snapshot.jointLocalRotations),
    });
    if (base.proxyTransforms || snapshot.proxyTransforms) whole.proxyTransforms = joined(base.proxyTransforms, snapshot.proxyTransforms);
    const applied = snapshot.quantizationApplied;
    if (applied)
    {
        const quat = applied.quaternionEncoding === 'float32-unit' ? 16 : applied.quaternionEncoding === 'smallest-three-12bit' ? 5 : 4;
        const bytes = 24 + Object.keys(whole.jointLocalRotations).length * quat + Object.keys(whole.proxyTransforms || {}).length * (12 + quat);
        whole.quantizationApplied = Object.assign({}, applied, { encodedBytes : Math.min(4096, Math.max(16, bytes)) });
    }
    return whole;
}

function mintPairwiseVisitorId(worldId, seed)
{
    const digest = crypto.createHash('sha256')
        .update(String(worldId || 'world') + '::' + String(seed))
        .digest('hex')
        .slice(0, 12);
    return 'pw-' + digest;
}

function createPresenceWsService({ runtime, cfg, owners })
{
    const worldId = (cfg && cfg.world_id) || runtime.WORLD_ID || runtime.LOCATION_ID || 'world';
    const basePolicy = normalizeInterestPolicy(cfg && cfg.interest_management);
    const sessions = new Map();       // sessionVisitorId -> session record
    const localTombstones = new Map(); // sessionVisitorId -> expiresAt_ms
    let serverRevision = 0;
    let connSeq = 0;
    let blockedResurrections = 0;
    let sweeper = null;
    let nearnessTimer = null;
    let nearnessStale = true;
    let nearnessRuns = 0;
    let ratesMeasuredAt_ms = 0;
    const nearnessWindow = createSubscriberRateWindow();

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

    /**
     * Who is near whom, for every visitor at once: each subscriber's share of updates (`pairs`, by source) and each
     * source's list of subscribers (`watchers`). Then every subscriber gets the newest pose it has not had yet, so a
     * visitor who stops, or who has just come near, is shown where they are.
     */
    function refreshNearness(nowMs)
    {
        nearnessStale = false;
        nearnessRuns += 1;
        const joined = Array.from(sessions.values()).filter(s => s.joined);
        const elapsed = nowMs - ratesMeasuredAt_ms;
        if (elapsed >= NEARNESS_INTERVAL_MS / 2)
        {
            for (const s of joined)
            {
                s.sendsPerSecond = (s.sendsPerSecond + s.posesTaken * 1000 / elapsed) / 2;
                s.posesTaken = 0;
            }
            ratesMeasuredAt_ms = nowMs;
        }
        const visitors = joined.map(s => ({
            visitorId : s.sessionVisitorId, session : s, position_m : s.position_m,
            estimatedBytes : s.lastEncodedBytes, sendsPerSecond : Math.max(1, s.sendsPerSecond),
        }));
        const index = createVisitorIndex(visitors, basePolicy.cellSize_m);
        for (const s of joined) s.watchers = [];
        for (const sub of joined)
        {
            const policy = sub.interestPolicy;
            sub.sees = sub.rights.maySeePeople();
            const nearby = !sub.sees ? [] : index.near(sub.position_m, policy.interestRadius_m + policy.hysteresisMargin_m).filter(v => v.session !== sub);
            const { visibleMap } = evaluateSubscriberInterest({ observerPosition_m : sub.position_m, visitors : nearby, previousTiers : sub.previousTiers, policy });
            const before = sub.pairs;
            sub.pairs = new Map();
            sub.previousTiers = new Map();
            for (const [ id, info ] of visibleMap)
            {
                const pair = before.get(id) || { sentSeq : null, nextDue_ms : 0 };
                pair.sub = sub;
                pair.info = info;
                sub.pairs.set(id, pair);
                sub.previousTiers.set(id, info.assignedLodTier);
                sessions.get(id).watchers.push(pair);
            }
        }
        for (const source of joined) if (source.latest) deliverPose(source, nowMs);
    }

    /** Whether somebody joined or asked for other neighbors, and it is not too soon to look again; else the timer does it. */
    const nearnessIsDue = nowMs => nearnessStale && nearnessWindow.allow(nowMs, 0, MAX_NEARNESS_PER_SECOND, 1);

    /** Sends a visitor's newest pose to each subscriber that is due one. */
    function deliverPose(source, nowMs)
    {
        const { seq, follows, snapshot, cost } = source.latest;
        let rev = null;
        for (const pair of source.watchers)
        {
            const { sub, info } = pair;
            if (!sub.joined || pair.sentSeq === seq) continue;
            if (!info.everyUpdate && nowMs < pair.nextDue_ms) continue;
            const poseSnapshot = snapshot.frameKind === 'keyframe' || pair.sentSeq === follows ? snapshot : source.whole;
            const bytes = Math.max(cost, (poseSnapshot.quantizationApplied && poseSnapshot.quantizationApplied.encodedBytes) || 180);
            if (!sub.rateWindow.allow(nowMs, bytes, sub.interestPolicy.downlinkAggregateMaxPacketsPerSecond, sub.interestPolicy.downlinkMaxBytesPerSecond)) continue;
            const wait = 1000 / info.maxPacketsPerSecond;
            pair.nextDue_ms = Math.max(pair.nextDue_ms, nowMs - wait / 2) + wait;
            pair.sentSeq = seq;
            if (rev === null) rev = nextRevision();
            sub.sendFrame({
                schema : PRESENCE_SYNC_SCHEMA,
                direction : 'inbound',
                kind : poseSnapshot.frameKind === 'keyframe' ? 'pose-keyframe' : 'pose-delta',
                sessionVisitorId : source.sessionVisitorId,
                serverRevision : rev,
                at_ms : nowMs,
                frameStep : 2,
                assignedLodTier : info.assignedLodTier,
                distanceToLocal_m : Math.round(info.distance_m * 1000) / 1000,
                seq,
                payload : { poseSnapshot },
            });
        }
    }

    /** Takes a pose. Poses that come faster than the uplink limit wait, and only the newest of them goes on. */
    function takePose(session, seq, snapshot, nowMs, cost)
    {
        if (session.latest && seq <= session.latest.seq) return;
        session.whole = wholePose(session.whole, snapshot);
        session.latest = { seq, follows : session.latest ? session.latest.seq : null, snapshot, cost };
        if (session.heldTimer) return;
        const minInterval = 1000 / Math.min(30, session.interestPolicy.uplinkMaxPacketsPerSecond || 30);
        const wait = session.lastUplink_ms + minInterval - 2 - nowMs;
        const pass = () => {
            session.heldTimer = null;
            if (!session.joined) return;
            const at = clock();
            session.lastUplink_ms = at;
            session.posesTaken += 1;
            if (nearnessIsDue(at)) refreshNearness(at); else deliverPose(session, at);
        };
        if (wait > 0) session.heldTimer = setTimeout(pass, wait); else pass();
    }

    function broadcastEvent(sourceId, kind, payloadFactory, nowMs, extraBytes)
    {
        if (kind === 'expression-delta' && nearnessIsDue(nowMs)) refreshNearness(nowMs);
        const rev = nextRevision();
        for (const sub of sessions.values())
        {
            if (!sub.joined || (!sub.sees && sub.sessionVisitorId !== sourceId)) continue;
            let tierInfo = null;
            if (kind === 'expression-delta')
            {
                if (sub.sessionVisitorId === sourceId) continue;
                const pair = sub.pairs.get(sourceId);
                tierInfo = pair ? pair.info : null;
                if (!tierInfo || !tierInfo.expressionSyncEnabled) continue;
                // Expressions have a part of the budget, so that a visitor who sends many leaves the movements their room.
                if (!sub.expressionWindow.allow(nowMs, extraBytes || 180, sub.interestPolicy.downlinkAggregateMaxPacketsPerSecond * EXPRESSION_SHARE, sub.interestPolicy.downlinkMaxBytesPerSecond * EXPRESSION_SHARE)) continue;
                if (!sub.rateWindow.allow(nowMs, extraBytes || 180, sub.interestPolicy.downlinkAggregateMaxPacketsPerSecond, sub.interestPolicy.downlinkMaxBytesPerSecond))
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

    /**
     * The world's list of people (runtime-presence.js) holds a connected visitor for as long as the connection does. A page
     * that is on the list already under its own id (`listedAs`) keeps that one entry, and says itself when it leaves.
     */
    function listVisitor(session, nowMs)
    {
        const entry = {
            player_id : session.listedAs || session.sessionVisitorId,
            display_name : session.displayName,
            avatar_id : session.listedAs ? undefined : session.sessionVisitorId,
            // A page on the list says itself where it stands; this line only keeps its entry alive.
            position : session.listedAs ? undefined : session.position_m,
            requested_ttl_ms : Math.max(session.ttl_ms, PRESENCE_TTL_DEFAULT_MS),
        };
        const joining = session.listedAt_ms === 0 && !session.listedAs;
        session.listedAt_ms = nowMs;
        // A heartbeat puts a missing entry back, but not one whose page has said it left.
        try { if (joining) runtime.registerPresence(entry, 'ws_presence'); else runtime.heartbeatPresence(entry); } catch (e) {}
    }

    function unlistVisitor(session, reason)
    {
        if (session.listedAs) return;
        try { runtime.departPresence({ player_id : session.sessionVisitorId, reason }); } catch (e) {}
    }

    function removeVisitor(session, reason)
    {
        if (!session.joined) return;
        const vid = session.sessionVisitorId;
        const nowMs = clock();
        session.joined = false;
        session.waitForJoin();
        sessions.delete(vid);
        localTombstones.set(vid, nowMs + PRESENCE_DEPART_TOMBSTONE_MS);
        clearTimeout(session.heldTimer);
        unlistVisitor(session, reason || 'ws_leave');
        broadcastEvent(vid, 'leave', () => ({
            seq : ++session.outboundSeq,
            payload : { reason : reason || 'ws_leave' },
        }), nowMs, 64);
    }

    function sweepStale()
    {
        const nowMs = clock();
        pruneTombstones(nowMs);
        for (const session of Array.from(sessions.values()))
        {
            if (session.joined && !session.rights.mayEnter())
            {
                removeVisitor(session, 'enter_withdrawn');
                session.sendFrame({ schema : PRESENCE_SYNC_SCHEMA, kind : 'error', error : 'enter-not-granted', serverRevision : nextRevision() });
            }
            else if (session.joined && nowMs >= session.expiresAt_ms)
            {
                const vid = session.sessionVisitorId;
                session.joined = false;
                sessions.delete(vid);
                localTombstones.set(vid, nowMs + PRESENCE_DEPART_TOMBSTONE_MS);
                clearTimeout(session.heldTimer);
                unlistVisitor(session, 'ttl_expired');
                broadcastEvent(vid, 'reap', () => ({
                    seq : ++session.outboundSeq,
                    payload : { reason : 'stale_ttl_expired' },
                }), nowMs, 64);
                session.closeStream(1001, 'presence expired');
            }
            else if (session.joined && nowMs - session.listedAt_ms >= LIST_RENEW_MS) listVisitor(session, nowMs);
        }
        if (sessions.size === 0 && sweeper)
        {
            clearInterval(sweeper);
            sweeper = null;
            clearInterval(nearnessTimer);
            nearnessTimer = null;
        }
    }

    function ensureSweeper()
    {
        if (!nearnessTimer)
        {
            nearnessTimer = setInterval(() => refreshNearness(clock()), NEARNESS_INTERVAL_MS);
            if (typeof nearnessTimer.unref === 'function') nearnessTimer.unref();
        }
        if (sweeper) return;
        sweeper = setInterval(sweepStale, 1000);
        if (sweeper && typeof sweeper.unref === 'function') sweeper.unref();
    }

    /**
     * One line of a visitor. `rights` says what its holder may do now, in a world that asks for a pass: mayEnter() to join,
     * maySeePeople() to be told of anybody else. A world without passes lets everybody do both.
     */
    function attach({ sendFrame, closeStream, authResult, rights = { mayEnter : () => true, maySeePeople : () => true } })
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
            latest : null,          // the newest pose: { seq, follows, snapshot }
            whole : null,           // the same pose with every joint, for a subscriber that missed some
            heldTimer : null,
            posesTaken : 0,
            sendsPerSecond : 15,    // measured by refreshNearness; a newcomer is taken to walk
            pairs : new Map(),      // by source: what this subscriber gets from it
            watchers : [],          // the pairs of those who get this visitor's poses
            listedAs : null,
            listedAt_ms : 0,
            ttl_ms : PRESENCE_TTL_DEFAULT_MS,
            expiresAt_ms : clock() + PRESENCE_TTL_DEFAULT_MS,
            visibilityState : 'visible',
            interestPolicy : basePolicy,
            previousTiers : new Map(),
            rateWindow : createSubscriberRateWindow(),
            expressionWindow : createSubscriberRateWindow(),
            signalWindow : createSubscriberRateWindow(),
            rights,
            sees : rights.maySeePeople(),
            idleTimer : null,
            waitForJoin()
            {
                clearTimeout(session.idleTimer);
                session.idleTimer = setTimeout(() => closeStream(1001, 'nobody joined'), IDLE_LINE_MS);
                if (typeof session.idleTimer.unref === 'function') session.idleTimer.unref();
            },
            sendFrame,
            closeStream,
        };

        session.waitForJoin();

        /** Whether the page at the other end is the one that has the id `listedAs` on the world's list. */
        const isListedAs = ({ listedAs : id, listedSecret : secret }) => !!owners && typeof id === 'string' && id !== '' && id.length <= 120
            && typeof secret === 'string' && (owners.has(id) || !runtime.isPresenceListed(id)) && owners.claim(id, secret) === secret;

        function handleJoin(msg, nowMs)
        {
            const payload = isObject(msg.payload) ? msg.payload : {};
            if (!rights.mayEnter()) return sendFrame({ schema : PRESENCE_SYNC_SCHEMA, kind : 'error', error : 'enter-not-granted', serverRevision : nextRevision() });
            if (!session.joined && sessions.size >= PRESENCE_MAX_PLAYERS) return sendFrame({ schema : PRESENCE_SYNC_SCHEMA, kind : 'error', error : 'world-is-full', serverRevision : nextRevision() });
            session.sees = rights.maySeePeople();
            const requestedId = typeof msg.sessionVisitorId === 'string' ? msg.sessionVisitorId : '';
            const policy = isObject(payload.visitorIdPolicy) ? payload.visitorIdPolicy : { mode : 'pairwise-world-pseudonym', permanentCorrelationConsent : { granted : false } };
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

            // The ids of the visitors here are known to everybody, so an id in use stays with the line that has it, and a
            // line that has joined keeps its own.
            const mayChoose = consentGranted || (requestedId.startsWith('pw-') && payload.preservePairwiseId);
            const isFree = CHOSEN_ID.test(requestedId) && !(requestedId in {}) && !sessions.has(requestedId)
                && !(owners && owners.has(requestedId)) && !(typeof runtime.isPresenceListed === 'function' && runtime.isPresenceListed(requestedId));
            if (!session.joined && mayChoose && isFree) session.sessionVisitorId = requestedId;

            // Whoever comes back on their own line is back; an id asked for on another line was looked at above.
            localTombstones.delete(session.sessionVisitorId);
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
            session.avatarRecord = plainRecord(payload.avatarRecord);
            if (isFiniteVec3(payload.position_m)) session.position_m = payload.position_m.slice();
            session.ttl_ms = Math.max(1000, Math.min(60000, Number(payload.requestedTtl_ms) || PRESENCE_TTL_DEFAULT_MS));
            session.visibilityState = payload.visibilityState === 'hidden' ? 'hidden' : 'visible';
            session.expiresAt_ms = nowMs + session.ttl_ms;
            if (payload.interestManagement) session.interestPolicy = normalizeInterestPolicy(payload.interestManagement);
            if (!session.joined) Object.assign(session, { listedAs : isListedAs(payload) ? payload.listedAs : null, listedAt_ms : 0, latest : null, whole : null, lastSeq : -1, pairs : new Map(), previousTiers : new Map() });
            session.joined = true;
            clearTimeout(session.idleTimer);
            nearnessStale = true;
            sessions.set(session.sessionVisitorId, session);
            ensureSweeper();

            listVisitor(session, nowMs);

            const existing = [];
            for (const other of sessions.values())
            {
                if (session.sees && other.joined && other.sessionVisitorId !== session.sessionVisitorId)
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

        // Messages of this second and joins of these ten: what comes over the limit is not read.
        const second = createSubscriberRateWindow(), expressions = createSubscriberRateWindow(), signals = createSubscriberRateWindow(), asks = createSubscriberRateWindow();
        let joins = [];

        function onMessage(text)
        {
            if (!second.allow(clock(), 0, MAX_MESSAGES_PER_SECOND, 1)) return;
            if (text.length > MAX_MESSAGE_CHARS) return sendFrame({ schema : PRESENCE_SYNC_SCHEMA, kind : 'error', error : 'message-too-long', serverRevision : nextRevision() });
            if (deeperThan(text, MAX_DEPTH)) return sendFrame({ schema : PRESENCE_SYNC_SCHEMA, kind : 'error', error : 'message-too-deep', serverRevision : nextRevision() });
            let msg;
            try { msg = JSON.parse(text); }
            catch (e) { return; }
            if (!msg || typeof msg !== 'object') return;
            const nowMs = clock();
            const vid = msg.sessionVisitorId || session.sessionVisitorId;

            if (msg.kind === 'join')
            {
                joins = joins.filter((at) => Math.abs(nowMs - at) < 10000);
                if (joins.length >= MAX_JOINS_PER_10_S) return sendFrame({ schema : PRESENCE_SYNC_SCHEMA, kind : 'error', error : 'too-many-joins', serverRevision : nextRevision() });
                joins.push(nowMs);
                return handleJoin(msg, nowMs);
            }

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
                return removeVisitor(session, (msg.payload && word(msg.payload.reason)) || 'explicit_leave');
            }

            if (msg.kind === 'heartbeat' || msg.kind === 'visibility-ttl-change')
            {
                if (msg.kind === 'visibility-ttl-change' && msg.payload)
                {
                    session.visibilityState = msg.payload.visibilityState === 'hidden' ? 'hidden' : 'visible';
                    session.ttl_ms = Math.max(1000, Math.min(60000, Number(msg.payload.requestedTtl_ms) || (session.visibilityState === 'hidden' ? 30000 : 10000)));
                }
                session.expiresAt_ms = nowMs + session.ttl_ms;
                if (nowMs - session.listedAt_ms >= LIST_AGAIN_MS) listVisitor(session, nowMs);
                return;
            }

            if (msg.kind === 'interest-update')
            {
                if (!asks.allow(nowMs, 0, MAX_ASKS_PER_SECOND, 1)) return;
                if (msg.payload && msg.payload.interestManagement)
                {
                    session.interestPolicy = normalizeInterestPolicy(msg.payload.interestManagement);
                }
                if (msg.payload && isFiniteVec3(msg.payload.position_m))
                {
                    session.position_m = msg.payload.position_m.slice();
                }
                nearnessStale = true;
                const others = Array.from(sessions.values())
                    .filter(o => session.sees && o.joined && o.sessionVisitorId !== session.sessionVisitorId)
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
                const sent = msg.payload && msg.payload.poseSnapshot;
                const fault = validateInboundPose(sent);
                if (fault)
                {
                    return sendFrame({ schema : PRESENCE_SYNC_SCHEMA, kind : 'error', error : fault, serverRevision : nextRevision() });
                }
                const snap = plainPose(sent), cost = costOf(snap, text.length);
                session.position_m = snap.root.position_m.slice();
                session.expiresAt_ms = nowMs + session.ttl_ms;
                session.lastEncodedBytes = cost;
                const seq = Number.isInteger(msg.seq) ? msg.seq : session.lastSeq + 1;
                session.lastSeq = Math.max(session.lastSeq, seq);
                takePose(session, seq, snap, nowMs, cost);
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
                if (!expressions.allow(nowMs, 0, MAX_EXPRESSIONS_PER_SECOND, 1)) return;
                broadcastEvent(session.sessionVisitorId, 'expression-delta', () => ({
                    seq : Number.isInteger(msg.seq) ? msg.seq : ++session.outboundSeq,
                    payload : { expressionDelta : plainExpression(delta) },
                }), nowMs, Math.ceil(Math.max(delta.encodedBytes || 32, text.length / JSON_PER_BYTE)));
                return;
            }

            if (msg.kind === 'rtc-offer' || msg.kind === 'rtc-answer' || msg.kind === 'rtc-ice')
            {
                const targetId = msg.toVisitorId || (msg.payload && msg.payload.toVisitorId);
                const target = targetId ? sessions.get(targetId) : null;
                if (!target || !target.joined || !session.sees || !target.sees) return;
                if (text.length > MAX_SIGNAL_CHARS || !signals.allow(nowMs, 0, MAX_SIGNALS_PER_SECOND, 1)) return;
                if (!target.signalWindow.allow(nowMs, text.length, 2 * MAX_SIGNALS_PER_SECOND, MAX_SIGNAL_CHARS_PER_SECOND)) return;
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
            clearTimeout(session.idleTimer);
        }

        return { sessionVisitorId : assignedId, onMessage, cleanup };
    }

    return {
        attach,
        sweepStale,
        stop()
        {
            if (sweeper) { clearInterval(sweeper); sweeper = null; }
            if (nearnessTimer) { clearInterval(nearnessTimer); nearnessTimer = null; }
            for (const s of sessions.values()) { clearTimeout(s.heldTimer); clearTimeout(s.idleTimer); }
            sessions.clear();
            localTombstones.clear();
        },
        getMetrics()
        {
            return {
                activeSessions : sessions.size,
                serverRevision,
                blockedResurrections,
                nearnessRuns,
            };
        },
    };
}

module.exports = { createPresenceWsService, mintPairwiseVisitorId };
