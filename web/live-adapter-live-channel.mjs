// Player presence between machines: the peer reducer's channel, carried over the world server's /presence stream
// (live-adapter-presence-transport.mjs) in place of the same-browser BroadcastChannel. The reducer posts and hears the
// same `player-pose` messages either way, so what it does with a peer is the same.
// Opt-in: a page opens it only with `?presence=live` (presenceSessionModeForHost); without it nothing is sent.
// Other visitors get the id the world server makes for this connection, never this page's own player id.
import { createLivePresenceTransport, loadPresenceEngineModules } from "./live-adapter-presence-transport.mjs";
import { createPeerSmoother } from "./live-adapter-peer-smoothing.mjs";

export const LIVE_CHANNEL_TIMING = Object.freeze({ retry_ms: [500, 1000, 2000, 3000], trailing_ms: 55 });
/** The code a world closes a line with when it does not let its holder in (RFC 6455: policy violation). */
const REFUSED = 1008;
const GAITS = ["idle", "walk", "jog", "run", "jump"];
const JUMP_PHASES = ["crouch", "push", "air", "land"];

/** A `player-pose` message as the presence contract's pose: the root and how it moves, no joints. */
export function poseFromMessage(message) {
  const locomotion = message.locomotion || {}, yaw = Number(message.rotation_y) || 0;
  const speed = locomotion.moving ? Number(locomotion.speed_mps) || 0 : 0;
  return {
    bodyKind: "glb-body", jointSubsetMode: "root-locomotion-only",
    root: {
      position_m: message.position, velocity_mps: [Math.sin(yaw) * speed, 0, Math.cos(yaw) * speed], yaw_rad: yaw, turnRate_radps: 0,
      grounded: locomotion.grounded !== false,
      gait: GAITS.includes(locomotion.movement_mode) ? locomotion.movement_mode : locomotion.moving ? "walk" : "idle",
      jumpPhase: JUMP_PHASES.includes(locomotion.motion?.phase) ? locomotion.motion.phase : "none",
    },
  };
}

/** The `player-pose` message the reducer hears for another visitor. */
export function messageFromPose({ visitorId, seq, at, locationId, root, record = null, displayName = null }) {
  const moving = root.gait !== "idle" && root.gait !== "none";
  return {
    type: "player-pose", client_id: visitorId, player_id: visitorId, seq, at, location_id: locationId, world_id: null,
    avatar_id: visitorId, continuity_id: visitorId, display_name: displayName, position: root.position_m, rotation_y: root.yaw_rad,
    locomotion: {
      moving, movement_mode: root.gait, run_mode: root.gait === "run", speed_mps: Math.hypot(...root.velocity_mps),
      movement_direction: moving ? "forward" : "none", grounded: root.grounded !== false, jump_height_m: 0, portal_transition_phase: "none",
    },
    transition_visual: null, avatar_variant: record?.avatar_variant || null, equippedItems: Array.isArray(record?.equippedItems) ? record.equippedItems : [],
  };
}

/**
 * A channel with the BroadcastChannel face the reducer uses: postMessage, onmessage, close.
 * It joins with the first pose, joins again after a lost connection, and changes stream when the player changes world.
 */
export function createLivePresenceChannel({
  getEndpointKey, listedAs = null, listedSecret = () => null, onLeave = () => {}, onLog = () => {}, nowMs = () => Date.now(),
  createWebSocket = (url) => new WebSocket(url), createTransport = createLivePresenceTransport,
  urlFor = () => null, locationLike = globalThis.window?.location ?? null,
  setTimeoutFn = (...args) => setTimeout(...args), clearTimeoutFn = (handle) => clearTimeout(handle),
  baseIdentity = globalThis.crypto.randomUUID(), catalog = () => [],
}) {
  /** What another visitor wears, from this page's own catalog: their record only names items, and never an address to load. */
  function ownRecord(record) {
    const known = new Map(catalog().map((item) => [item.itemId, item])), named = Array.isArray(record?.equippedItems) ? record.equippedItems.map((item) => item?.itemId) : [];
    return {
      avatar_variant: typeof record?.avatar_variant === "string" ? record.avatar_variant : null,
      equippedItems: [...new Set(named)].filter((id) => known.has(id)).map((id) => known.get(id)),
    };
  }
  let refusedBy = null;
  let smoother = null;
  let closed = false, link = null, latest = null, retry = null, trailing = null, failures = 0, opening = 0;
  const peers = new Map();
  const debug = { joins: 0, drops: 0, sent: 0, heard: 0, connected: false, last_error: null };
  const channel = { onmessage: null };
  const hear = (data) => { if (!closed) channel.onmessage?.({ data }); };
  const forget = (id) => { peers.delete(id); smoother?.remove(id); onLeave(id); };

  function drop() {
    const old = link;
    link = null; opening += 1; debug.connected = false;
    if (trailing) { clearTimeoutFn(trailing); trailing = null; }
    if (retry) { clearTimeoutFn(retry); retry = null; }
    old?.transport?.dispose("left");
    for (const id of [...peers.keys()]) forget(id);
  }

  function lost(mine, code = null) {
    if (closed || link !== mine) return;
    drop();
    debug.drops += 1;
    if (code === REFUSED) {
      // This world asks for a pass this page does not have: asking again would never end.
      refusedBy = mine.key;
      onLog("live presence: this world does not let the page in without a pass");
      return;
    }
    const wait = LIVE_CHANNEL_TIMING.retry_ms[Math.min(failures, LIVE_CHANNEL_TIMING.retry_ms.length - 1)];
    failures += 1;
    onLog(`live presence: connection lost; trying again in ${wait} ms`);
    retry = setTimeoutFn(() => { retry = null; void open(); }, wait);
  }

  function heard(mine, message) {
    if (closed || link !== mine) return;
    const id = message.sessionVisitorId;
    if (message.kind === "hello") {
      failures = 0; debug.joins += 1; debug.connected = true;
      for (const peer of message.visitors ?? []) {
        const record = ownRecord(peer.avatarRecord);
        peers.set(peer.sessionVisitorId, { record, displayName: peer.displayName });
        hear(messageFromPose({ visitorId: peer.sessionVisitorId, seq: 0, at: nowMs(), locationId: mine.locationId, record, displayName: peer.displayName,
          root: { position_m: peer.position_m, yaw_rad: 0, velocity_mps: [0, 0, 0], gait: "idle" } }));
      }
      if (latest) send(latest, true);
    } else if (message.kind === "join" && message.outcome?.accepted) {
      peers.set(id, { record: ownRecord(message.payload?.avatarRecord), displayName: message.payload?.displayName ?? null });
      // The newcomer has been told where we were, not which way we face.
      hear({ type: "player-pose-request", client_id: id });
    } else if ((message.kind === "pose-keyframe" || message.kind === "pose-delta") && message.outcome?.accepted) {
      debug.heard += 1;
      const snapshot = message.payload.poseSnapshot;
      smoother?.push(id, snapshot, message.seq, nowMs());
      hear(messageFromPose({ visitorId: id, seq: message.seq, at: snapshot.capturedAt_ms, locationId: mine.locationId, root: snapshot.root, ...(peers.get(id) ?? {}) }));
    } else if (message.kind === "leave" || message.kind === "reap") forget(id);
    else if (message.kind === "tombstone-rejected" || message.kind === "error") debug.last_error = message.error ?? message.reason;
  }

  async function open() {
    if (closed || link || !latest || refusedBy === getEndpointKey()) return;
    const attempt = ++opening, mine = { key: getEndpointKey(), locationId: latest.location_id, transport: null };
    link = mine;
    try {
      smoother ??= createPeerSmoother(await loadPresenceEngineModules());
      const transport = await createTransport({
        sessionMode: "live-world", endpointKey: mine.key, urlOverride: urlFor(mine.key), baseIdentity: `${baseIdentity}-${attempt}`, worldOrigin: mine.locationId, listedAs, listedSecret: listedSecret(),
        displayName: latest.display_name || "Visitor", avatarRecord: { avatar_variant: latest.avatar_variant ?? null, equippedItems: latest.equippedItems ?? [] },
        ...(locationLike ? { locationLike } : {}),
        createWebSocket: (url) => { const socket = createWebSocket(url); socket.addEventListener("close", (event) => lost(mine, event?.code)); return socket; },
        onEvent: (message) => heard(mine, message),
      });
      if (closed || link !== mine) { transport.dispose("superseded"); return; }
      mine.transport = transport;
      transport.connect({ position_m: latest.position });
    } catch (error) {
      debug.last_error = String(error?.message ?? error);
      lost(mine);
    }
  }

  function send(message, force = false) {
    if (!link?.transport || !debug.connected) return;
    const out = link.transport.stepNetworkOut(nowMs(), poseFromMessage(message), null, { force });
    if (out.sent) { debug.sent += 1; if (trailing) { clearTimeoutFn(trailing); trailing = null; } return; }
    // Held back by the send rate: the newest pose goes out a moment later, so a stop is never left unsent.
    if (!trailing) trailing = setTimeoutFn(() => { trailing = null; send(latest); }, LIVE_CHANNEL_TIMING.trailing_ms);
  }

  channel.postMessage = (message) => {
    if (closed || message?.type !== "player-pose") return;
    latest = message;
    if (link && link.key !== getEndpointKey()) drop();
    if (!link && !retry) { void open(); return; }
    send(message);
  };
  channel.close = () => { if (closed) return; drop(); closed = true; };
  /** Where a visitor is drawn in this frame, between the updates; null for one who has sent nothing yet. */
  channel.placeOf = (id) => smoother?.placeOf(id, nowMs()) ?? null;
  channel.debug = () => ({ ...debug, peers: peers.size });
  return channel;
}
