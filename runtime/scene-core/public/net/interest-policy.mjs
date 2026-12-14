// Pure spatial interest management (monotonic LOD rings + hysteresis + crowd/byte caps)
// and presence lifecycle registry (depart tombstones + TTL reap).
// Zero renderer, DOM, network, clock, or mutable module state.

import {
  DEFAULT_INTEREST_POLICY,
  DEFAULT_LIFECYCLE_CONFIG,
  LOD_TIER_ORDER,
  isFiniteNumber,
  isFiniteVec3,
} from "./presence-contract.mjs";

export function validateInterestManagement(policy) {
  const errors = [];
  if (!policy || typeof policy !== "object") {
    return { ok: false, fault: "unbounded-crowd-rate-or-radius", errors: ["interestManagement must be object"] };
  }
  if (!["radius-rings", "spatial-grid-cells", "world-bounded-small"].includes(policy.mode)) {
    errors.push(`invalid interest mode '${policy.mode}'`);
  }
  if (!isFiniteNumber(policy.interestRadius_m) || policy.interestRadius_m <= 0 || policy.interestRadius_m > 2000) {
    errors.push("interestRadius_m must be in (0, 2000]");
  }
  if (!isFiniteNumber(policy.hysteresisMargin_m) || policy.hysteresisMargin_m < 0 || policy.hysteresisMargin_m > 100 || (isFiniteNumber(policy.interestRadius_m) && policy.hysteresisMargin_m >= policy.interestRadius_m)) {
    errors.push("hysteresisMargin_m must be in [0, 100] and < interestRadius_m");
  }
  if (!Number.isInteger(policy.maxVisibleVisitors) || policy.maxVisibleVisitors < 1 || policy.maxVisibleVisitors > 256) {
    errors.push("maxVisibleVisitors must be integer in [1, 256]");
  }
  if (!isFiniteNumber(policy.uplinkMaxPacketsPerSecond) || policy.uplinkMaxPacketsPerSecond <= 0 || policy.uplinkMaxPacketsPerSecond > 30) {
    errors.push("uplinkMaxPacketsPerSecond must be in (0, 30]");
  }
  if (!isFiniteNumber(policy.downlinkAggregateMaxPacketsPerSecond) || policy.downlinkAggregateMaxPacketsPerSecond <= 0 || policy.downlinkAggregateMaxPacketsPerSecond > 240) {
    errors.push("downlinkAggregateMaxPacketsPerSecond must be in (0, 240]");
  }
  if (!Number.isInteger(policy.downlinkMaxBytesPerSecond) || policy.downlinkMaxBytesPerSecond < 1024 || policy.downlinkMaxBytesPerSecond > 524288) {
    errors.push("downlinkMaxBytesPerSecond must be integer in [1024, 524288]");
  }
  if (!Array.isArray(policy.lodTiers) || policy.lodTiers.length === 0 || policy.lodTiers.length > 4) {
    errors.push("lodTiers must contain 1..4 rules");
  } else {
    let lastRank = -1;
    let lastMax = 0;
    let prevPps = isFiniteNumber(policy.uplinkMaxPacketsPerSecond) ? policy.uplinkMaxPacketsPerSecond : 30;
    for (const rule of policy.lodTiers) {
      const rank = LOD_TIER_ORDER.indexOf(rule.tier);
      if (rank === -1 || rank <= lastRank) {
        errors.push(`lodTiers tier order must strictly ascend (got '${rule.tier}')`);
      }
      if (!isFiniteNumber(rule.minDistance_m) || !isFiniteNumber(rule.maxDistance_m) || rule.maxDistance_m <= rule.minDistance_m) {
        errors.push(`lodTiers rule '${rule.tier}' has invalid min/max distance`);
      }
      if (Math.abs((rule.minDistance_m ?? -1) - lastMax) > 1e-6) {
        errors.push(`lodTiers rule '${rule.tier}' minDistance_m must equal previous maxDistance_m`);
      }
      if (!isFiniteNumber(rule.maxPacketsPerSecond) || rule.maxPacketsPerSecond <= 0 || rule.maxPacketsPerSecond > prevPps + 1e-6) {
        errors.push(`lodTiers rule '${rule.tier}' maxPacketsPerSecond must be non-increasing and <= uplink`);
      }
      lastRank = rank;
      lastMax = rule.maxDistance_m;
      prevPps = rule.maxPacketsPerSecond;
    }
    if (isFiniteNumber(policy.interestRadius_m) && Math.abs(lastMax - policy.interestRadius_m) > 1e-6) {
      errors.push("lodTiers final maxDistance_m must equal interestRadius_m");
    }
  }
  return {
    ok: errors.length === 0,
    fault: errors.length ? "unbounded-crowd-rate-or-radius" : null,
    errors,
  };
}

export function selectLodTier(distance_m, prevTier = null, policy = DEFAULT_INTEREST_POLICY) {
  if (!isFiniteNumber(distance_m) || distance_m < 0) return "culled";
  const margin = policy.hysteresisMargin_m ?? 0;
  const maxRadius = prevTier && prevTier !== "culled"
    ? policy.interestRadius_m + margin
    : policy.interestRadius_m;
  if (distance_m > maxRadius) return "culled";

  const rules = policy.lodTiers || [];
  if (prevTier && prevTier !== "culled") {
    const prevRule = rules.find((r) => r.tier === prevTier);
    if (prevRule) {
      const lowBound = Math.max(0, prevRule.minDistance_m - margin);
      const highBound = prevRule.maxDistance_m + margin;
      if (distance_m >= lowBound && distance_m <= highBound) {
        return prevTier;
      }
    }
  }
  for (const rule of rules) {
    if (distance_m <= rule.maxDistance_m) return rule.tier;
  }
  return rules[rules.length - 1]?.tier || "culled";
}

export function evaluateCrowdInterest({
  localPosition_m = [0, 0, 0],
  visitors = [],
  previousTiers = new Map(),
  policy = DEFAULT_INTEREST_POLICY,
} = {}) {
  const localPos = isFiniteVec3(localPosition_m) ? localPosition_m : [0, 0, 0];
  const ranked = visitors.map((v) => {
    const pos = isFiniteVec3(v.position_m) ? v.position_m : [0, 0, 0];
    const dist = Math.hypot(pos[0] - localPos[0], pos[1] - localPos[1], pos[2] - localPos[2]);
    const prevTier = previousTiers instanceof Map ? previousTiers.get(v.visitorId) : previousTiers?.[v.visitorId];
    const tier = selectLodTier(dist, prevTier ?? null, policy);
    const rule = policy.lodTiers.find((r) => r.tier === tier) || null;
    return {
      visitorId: v.visitorId,
      distance_m: dist,
      tier,
      rule,
      estimatedBytesPerPacket: v.estimatedBytesPerPacket ?? 180,
    };
  });

  ranked.sort((a, b) => a.distance_m - b.distance_m);

  const visible = [];
  const culled = [];
  let visibleCount = 0;
  let aggregatePacketsPerSecond = 0;
  let aggregateBytesPerSecond = 0;

  for (const entry of ranked) {
    if (entry.tier === "culled" || visibleCount >= policy.maxVisibleVisitors) {
      culled.push({ visitorId: entry.visitorId, distance_m: entry.distance_m, tier: "culled" });
      continue;
    }
    const desiredRate = entry.rule?.maxPacketsPerSecond ?? 5;
    const remPackets = Math.max(0, policy.downlinkAggregateMaxPacketsPerSecond - aggregatePacketsPerSecond);
    const remBytes = Math.max(0, policy.downlinkMaxBytesPerSecond - aggregateBytesPerSecond);
    const maxByBytes = remBytes / Math.max(1, entry.estimatedBytesPerPacket);
    const grantedRate = Math.min(desiredRate, remPackets, maxByBytes);

    if (grantedRate < 0.5) {
      culled.push({ visitorId: entry.visitorId, distance_m: entry.distance_m, tier: "culled" });
      continue;
    }
    visibleCount += 1;
    aggregatePacketsPerSecond += grantedRate;
    aggregateBytesPerSecond += Math.round(grantedRate * entry.estimatedBytesPerPacket);
    visible.push({
      visitorId: entry.visitorId,
      distance_m: entry.distance_m,
      tier: entry.tier,
      grantedPacketsPerSecond: grantedRate,
      jointSubsetMode: entry.rule?.jointSubsetMode ?? "root-plus-head-hands",
      expressionSyncEnabled: Boolean(entry.rule?.expressionSyncEnabled),
      avatarLodTarget: entry.rule?.avatarLodTarget ?? entry.tier,
    });
  }

  return {
    visible,
    culled,
    aggregatePacketsPerSecond,
    aggregateBytesPerSecond,
  };
}

export function createLifecycleRegistry(config = {}) {
  const cfg = { ...DEFAULT_LIFECYCLE_CONFIG, ...config };
  const active = new Map();
  const tombstones = new Map();
  let blockedResurrections = 0;

  function pruneTombstones(now_ms) {
    for (const [id, expiresAt] of tombstones) {
      if (expiresAt <= now_ms) tombstones.delete(id);
    }
  }

  function join(visitorId, now_ms, meta = {}) {
    pruneTombstones(now_ms);
    if (meta.allowTombstoneOverride) tombstones.delete(visitorId);
    const visibilityState = meta.visibilityState === "hidden" ? "hidden" : "visible";
    const defaultTtl = visibilityState === "hidden" ? cfg.hiddenTabTtl_ms : cfg.visibleTabTtl_ms;
    const ttl_ms = Math.max(1000, Math.min(60000, meta.requestedTtl_ms ?? defaultTtl));
    active.set(visitorId, {
      visitorId,
      joinedAt_ms: active.get(visitorId)?.joinedAt_ms ?? now_ms,
      lastSeen_ms: now_ms,
      ttl_ms,
      expiresAt_ms: now_ms + ttl_ms,
      visibilityState,
      epoch: (active.get(visitorId)?.epoch ?? 0) + (meta.newEpoch ? 1 : 0),
    });
    return active.get(visitorId);
  }

  function touch(visitorId, now_ms, { kind = "heartbeat", explicitRejoin = false } = {}) {
    pruneTombstones(now_ms);
    const tombExpires = tombstones.get(visitorId) ?? 0;
    if (!explicitRejoin && tombExpires > now_ms && !active.has(visitorId)) {
      blockedResurrections += 1;
      return { ok: false, tombstoned: true, reason: "departed_recently", kind };
    }
    const entry = active.get(visitorId);
    if (!entry) {
      return { ok: false, tombstoned: false, reason: "not_registered", kind };
    }
    entry.lastSeen_ms = now_ms;
    entry.expiresAt_ms = now_ms + entry.ttl_ms;
    return { ok: true, entry };
  }

  function setVisibility(visitorId, visibilityState, now_ms) {
    const entry = active.get(visitorId);
    if (!entry) return null;
    entry.visibilityState = visibilityState === "hidden" ? "hidden" : "visible";
    entry.ttl_ms = entry.visibilityState === "hidden" ? cfg.hiddenTabTtl_ms : cfg.visibleTabTtl_ms;
    entry.lastSeen_ms = now_ms;
    entry.expiresAt_ms = now_ms + entry.ttl_ms;
    return entry;
  }

  function leave(visitorId, now_ms) {
    pruneTombstones(now_ms);
    const existed = active.delete(visitorId);
    tombstones.set(visitorId, now_ms + cfg.departTombstone_ms);
    return { departed: existed, tombstoneUntil_ms: now_ms + cfg.departTombstone_ms };
  }

  function reapStale(now_ms) {
    pruneTombstones(now_ms);
    const reaped = [];
    for (const [id, entry] of active) {
      if (now_ms >= entry.expiresAt_ms || (now_ms - entry.lastSeen_ms >= cfg.staleReap_ms && entry.visibilityState === "visible")) {
        active.delete(id);
        tombstones.set(id, now_ms + cfg.departTombstone_ms);
        reaped.push(id);
      }
    }
    return reaped;
  }

  return {
    config: cfg,
    join,
    touch,
    setVisibility,
    leave,
    reapStale,
    isActive: (id) => active.has(id),
    isTombstoned: (id, now_ms) => (tombstones.get(id) ?? 0) > now_ms,
    activeIds: () => Array.from(active.keys()),
    tombstonedIds: (now_ms) => {
      pruneTombstones(now_ms);
      return Array.from(tombstones.keys());
    },
    get blockedResurrections() { return blockedResurrections; },
  };
}
