'use strict';

// Server-side spatial presence interest management, LOD hysteresis rings,
// and aggregate downlink rate/byte budget enforcement per connected subscriber.

const LOD_TIER_ORDER = [ 'high', 'mid', 'low', 'impostor' ];

const DEFAULT_SERVER_INTEREST_POLICY = Object.freeze({
    mode : 'radius-rings',
    interestRadius_m : 45,
    hysteresisMargin_m : 3,
    cellSize_m : 15,
    maxVisibleVisitors : 24,
    uplinkMaxPacketsPerSecond : 20,
    downlinkAggregateMaxPacketsPerSecond : 120,
    downlinkMaxBytesPerSecond : 65536,
    lodTiers : [
        { tier : 'high', minDistance_m : 0, maxDistance_m : 12, maxPacketsPerSecond : 20, jointSubsetMode : 'full-humanoid-15', expressionSyncEnabled : true, avatarLodTarget : 'high' },
        { tier : 'mid', minDistance_m : 12, maxDistance_m : 26, maxPacketsPerSecond : 10, jointSubsetMode : 'upper-body-ik', expressionSyncEnabled : true, avatarLodTarget : 'mid' },
        { tier : 'low', minDistance_m : 26, maxDistance_m : 45, maxPacketsPerSecond : 4, jointSubsetMode : 'root-locomotion-only', expressionSyncEnabled : false, avatarLodTarget : 'low' },
    ],
});

function isFiniteVec3(vec)
{
    return Array.isArray(vec) && vec.length === 3
        && Number.isFinite(vec[0]) && Number.isFinite(vec[1]) && Number.isFinite(vec[2]);
}

function normalizeInterestPolicy(raw)
{
    const base = DEFAULT_SERVER_INTEREST_POLICY;
    if (!raw || typeof raw !== 'object') return base;
    const mode = [ 'radius-rings', 'spatial-grid-cells', 'world-bounded-small' ].includes(raw.mode) ? raw.mode : base.mode;
    const radius = Number.isFinite(raw.interestRadius_m) && raw.interestRadius_m > 0 && raw.interestRadius_m <= 2000
        ? raw.interestRadius_m : base.interestRadius_m;
    const hysteresis = Number.isFinite(raw.hysteresisMargin_m) && raw.hysteresisMargin_m >= 0 && raw.hysteresisMargin_m <= 100
        ? raw.hysteresisMargin_m : base.hysteresisMargin_m;
    const cellSize_m = Number.isFinite(raw.cellSize_m) && raw.cellSize_m > 0 && raw.cellSize_m <= 500
        ? raw.cellSize_m : base.cellSize_m;
    const maxVisibleVisitors = Number.isInteger(raw.maxVisibleVisitors) && raw.maxVisibleVisitors >= 1 && raw.maxVisibleVisitors <= 256
        ? raw.maxVisibleVisitors : base.maxVisibleVisitors;
    const uplinkMax = Number.isFinite(raw.uplinkMaxPacketsPerSecond) && raw.uplinkMaxPacketsPerSecond > 0 && raw.uplinkMaxPacketsPerSecond <= 30
        ? raw.uplinkMaxPacketsPerSecond : base.uplinkMaxPacketsPerSecond;
    const downlinkPps = Number.isFinite(raw.downlinkAggregateMaxPacketsPerSecond) && raw.downlinkAggregateMaxPacketsPerSecond > 0 && raw.downlinkAggregateMaxPacketsPerSecond <= 240
        ? raw.downlinkAggregateMaxPacketsPerSecond : base.downlinkAggregateMaxPacketsPerSecond;
    const downlinkBps = Number.isInteger(raw.downlinkMaxBytesPerSecond) && raw.downlinkMaxBytesPerSecond >= 1024 && raw.downlinkMaxBytesPerSecond <= 524288
        ? raw.downlinkMaxBytesPerSecond : base.downlinkMaxBytesPerSecond;

    let lodTiers = base.lodTiers;
    if (Array.isArray(raw.lodTiers) && raw.lodTiers.length >= 1 && raw.lodTiers.length <= 4)
    {
        let valid = true;
        let lastRank = -1;
        let lastMax = 0;
        for (const r of raw.lodTiers)
        {
            const rank = LOD_TIER_ORDER.indexOf(r && r.tier);
            if (!r || rank <= lastRank || !Number.isFinite(r.minDistance_m) || !Number.isFinite(r.maxDistance_m)
                || r.minDistance_m < 0 || r.maxDistance_m <= r.minDistance_m || r.minDistance_m < lastMax
                || !Number.isFinite(r.maxPacketsPerSecond) || r.maxPacketsPerSecond <= 0 || r.maxPacketsPerSecond > 30)
            {
                valid = false;
                break;
            }
            lastRank = rank;
            lastMax = r.maxDistance_m;
        }
        if (valid) lodTiers = raw.lodTiers.map(r => Object.assign({}, r));
    }

    return {
        mode,
        interestRadius_m : radius,
        hysteresisMargin_m : hysteresis,
        cellSize_m,
        maxVisibleVisitors,
        uplinkMaxPacketsPerSecond : uplinkMax,
        downlinkAggregateMaxPacketsPerSecond : downlinkPps,
        downlinkMaxBytesPerSecond : downlinkBps,
        lodTiers,
    };
}

function assignLodTier(distance_m, prevTier, policy)
{
    if (!Number.isFinite(distance_m) || distance_m < 0) return 'culled';
    const margin = policy.hysteresisMargin_m || 0;
    const cutoff = prevTier && prevTier !== 'culled'
        ? policy.interestRadius_m + margin
        : policy.interestRadius_m;
    if (distance_m > cutoff) return 'culled';

    const tiers = policy.lodTiers || [];
    if (prevTier && prevTier !== 'culled')
    {
        const prevRule = tiers.find(t => t.tier === prevTier);
        if (prevRule)
        {
            const lo = Math.max(0, prevRule.minDistance_m - margin);
            const hi = prevRule.maxDistance_m + margin;
            if (distance_m >= lo && distance_m <= hi) return prevTier;
        }
    }
    for (const rule of tiers)
    {
        if (distance_m <= rule.maxDistance_m) return rule.tier;
    }
    return tiers[tiers.length - 1] ? tiers[tiers.length - 1].tier : 'culled';
}

function gridDistanceEligible(a, b, policy)
{
    if (policy.mode !== 'spatial-grid-cells') return true;
    const cell = policy.cellSize_m || 15;
    const radiusCells = Math.ceil((policy.interestRadius_m + policy.hysteresisMargin_m) / cell);
    const dx = Math.abs(Math.floor(a[0] / cell) - Math.floor(b[0] / cell));
    const dz = Math.abs(Math.floor(a[2] / cell) - Math.floor(b[2] / cell));
    return Math.max(dx, dz) <= radiusCells;
}

/**
 * The visitors of one moment, sorted once into square cells, so that each visitor is compared only with those in the
 * cells around it.
 */
function createVisitorIndex(visitors, cell)
{
    const cells = new Map();
    const at = value => Math.floor(value / cell);
    for (const v of visitors)
    {
        const key = at(v.position_m[0]) + ',' + at(v.position_m[2]);
        const list = cells.get(key);
        if (list) list.push(v); else cells.set(key, [ v ]);
    }
    return {
        near(position, radius)
        {
            const found = [];
            const x0 = at(position[0] - radius), x1 = at(position[0] + radius);
            const z0 = at(position[2] - radius), z1 = at(position[2] + radius);
            // A wide radius over few visitors: reading every cell in use is less work than every cell in reach.
            if ((x1 - x0 + 1) * (z1 - z0 + 1) > cells.size) { for (const list of cells.values()) for (const v of list) found.push(v); return found; }
            // Counted, not compared: past 2^53 a cell number plus one is the same number, and a compared loop never ends.
            for (let i = 0; i <= x1 - x0; i += 1) for (let j = 0; j <= z1 - z0; j += 1)
            {
                const list = cells.get((x0 + i) + ',' + (z0 + j));
                if (list) for (const v of list) found.push(v);
            }
            return found;
        },
    };
}

/**
 * Shares one subscriber's updates among the visitors near it, nearest first. Every visitor first gets a steady rate
 * (STEADY_PPS, or its ring's limit when that is lower) out of STEADY_SHARE of the budget; what is left raises the nearest
 * ones to their ring's limit. A visitor needs no more than it sends (`sendsPerSecond`). Without this split the nearest
 * six or eight took the whole budget and everybody else stood still.
 */
const STEADY_PPS = 6;
const STEADY_SHARE = 2 / 3;

function shareDownlink(entries, policy)
{
    let packets = policy.downlinkAggregateMaxPacketsPerSecond, bytes = policy.downlinkMaxBytesPerSecond;
    const steadyPackets = packets * (1 - STEADY_SHARE), steadyBytes = bytes * (1 - STEADY_SHARE);
    const grant = (entry, wanted, keepPackets, keepBytes) => {
        const more = Math.max(0, Math.min(wanted - entry.granted, packets - keepPackets, (bytes - keepBytes) / Math.max(1, entry.estimatedBytes)));
        entry.granted += more; packets -= more; bytes -= more * entry.estimatedBytes;
    };
    for (const entry of entries)
    {
        entry.wanted = Math.min(entry.rule ? entry.rule.maxPacketsPerSecond : 5, entry.sendsPerSecond);
        grant(entry, Math.min(STEADY_PPS, entry.wanted), steadyPackets, steadyBytes);
    }
    for (const entry of entries) grant(entry, entry.wanted, 0, 0);
}

function evaluateSubscriberInterest({ observerPosition_m, visitors, previousTiers, policy })
{
    const obsPos = isFiniteVec3(observerPosition_m) ? observerPosition_m : [ 0, 0, 0 ];
    const pol = normalizeInterestPolicy(policy);
    const ranked = [];

    for (const v of visitors)
    {
        const vPos = isFiniteVec3(v.position_m) ? v.position_m : [ 0, 0, 0 ];
        const dist = Math.hypot(vPos[0] - obsPos[0], vPos[1] - obsPos[1], vPos[2] - obsPos[2]);
        const prev = previousTiers instanceof Map ? previousTiers.get(v.visitorId) : (previousTiers && previousTiers[v.visitorId]);
        const tier = gridDistanceEligible(obsPos, vPos, pol) ? assignLodTier(dist, prev || null, pol) : 'culled';
        ranked.push({
            visitorId : v.visitorId,
            distance_m : dist,
            tier,
            rule : pol.lodTiers.find(r => r.tier === tier) || null,
            estimatedBytes : v.estimatedBytes || 180,
            sendsPerSecond : Number.isFinite(v.sendsPerSecond) ? v.sendsPerSecond : Infinity,
            granted : 0,
        });
    }
    ranked.sort((x, y) => x.distance_m - y.distance_m);

    const visibleMap = new Map();
    const culledIds = [];
    let visibleCount = 0;
    let aggregatePacketsPerSecond = 0;
    let aggregateBytesPerSecond = 0;

    shareDownlink(ranked.filter(entry => entry.tier !== 'culled').slice(0, pol.maxVisibleVisitors), pol);
    for (const entry of ranked)
    {
        if (entry.tier === 'culled' || visibleCount >= pol.maxVisibleVisitors)
        {
            culledIds.push(entry.visitorId);
            continue;
        }
        const grantedRate = entry.granted;
        if (grantedRate < 0.5)
        {
            culledIds.push(entry.visitorId);
            continue;
        }
        visibleCount += 1;
        aggregatePacketsPerSecond += grantedRate;
        aggregateBytesPerSecond += Math.round(grantedRate * entry.estimatedBytes);
        visibleMap.set(entry.visitorId, {
            visitorId : entry.visitorId,
            distance_m : entry.distance_m,
            assignedLodTier : entry.tier,
            maxPacketsPerSecond : grantedRate,
            everyUpdate : grantedRate >= entry.sendsPerSecond - 1e-6,
            expressionSyncEnabled : Boolean(entry.rule && entry.rule.expressionSyncEnabled),
            jointSubsetMode : entry.rule ? entry.rule.jointSubsetMode : 'root-plus-head-hands',
        });
    }
    return { visibleMap, culledIds, aggregatePacketsPerSecond, aggregateBytesPerSecond, policy : pol };
}

function createSubscriberRateWindow()
{
    const history = [];
    let totalBytes = 0;

    function prune(nowMs)
    {
        while (history.length > 0 && nowMs - history[0].at_ms > 1000)
        {
            const dropped = history.shift();
            totalBytes -= dropped.bytes;
        }
        if (totalBytes < 0) totalBytes = 0;
    }

    return {
        allow(nowMs, bytes, maxPps, maxBps)
        {
            prune(nowMs);
            if (history.length >= maxPps || totalBytes + bytes > maxBps) return false;
            history.push({ at_ms : nowMs, bytes });
            totalBytes += bytes;
            return true;
        },
        snapshot(nowMs)
        {
            prune(nowMs);
            return { packetsPerSecond : history.length, bytesPerSecond : totalBytes };
        },
    };
}

module.exports = {
    DEFAULT_SERVER_INTEREST_POLICY,
    normalizeInterestPolicy,
    assignLodTier,
    createVisitorIndex,
    evaluateSubscriberInterest,
    createSubscriberRateWindow,
};
