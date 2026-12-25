// Live WebSocket + optional WebRTC DataChannel presence transport for Open Spatial Lab.
// Strict BroadcastChannel quarantine: BroadcastChannel is instantiated ONLY when
// sessionMode === "local-preview", and liveMultiMachine reports "unavailable".

import { sameOriginWebSocketUrl } from "./live-adapter-runtime-stream-controller.mjs";
import { BASE_PATH, SERVER_ORIGIN } from "./base-path.mjs";

export const PRESENCE_TRANSPORT_MODES = Object.freeze([
  "world-server-ws",
  "webrtc-datachannel",
  "broadcast-channel-local-preview",
]);

const LOCAL_PREVIEW_CHANNEL_NAME = "open-spatial-lab-live-presence-preview";

let cachedEnginePromise = null;

/**
 * The presence session mode for the host that serves this page. A lab served from a loopback host is a local preview,
 * whose other tabs in this browser may see each other through a BroadcastChannel. Any other host is a live world, which
 * opens no such channel. The host names match the engine's loopback test (uri-resolver.mjs isExplicitLoopback).
 * A page opened with `?presence=live` asks for a live world on any host, so two machines that reach one lab through a
 * tunnel can meet (livePresenceAsked).
 */
export function livePresenceAsked(search) {
  return new URLSearchParams(String(search ?? "")).get("presence") === "live";
}

export function presenceSessionModeForHost(hostname, search = "") {
  if (livePresenceAsked(search)) return "live-world";
  const host = String(hostname ?? "").trim().toLowerCase().replace(/^\[|\]$/g, "");
  const loopback = host === "localhost" || host.endsWith(".localhost") || /^127(\.\d{1,3}){3}$/.test(host) || host === "::1";
  return loopback ? "local-preview" : "live-world";
}

export async function loadPresenceEngineModules() {
  if (!cachedEnginePromise) {
    const baseHref = import.meta.resolve("#scene-manager");
    const clientFile = "../net/presence-client.mjs";
    const contractFile = "../net/presence-contract.mjs";
    const quantFile = "../net/pose-quantizer.mjs";
    const smoothFile = "../net/interpolation-buffer.mjs";
    cachedEnginePromise = Promise.all([
      import(new URL(clientFile, baseHref).href),
      import(new URL(contractFile, baseHref).href),
      import(new URL(quantFile, baseHref).href),
      import(new URL(smoothFile, baseHref).href),
    ]).then(([clientMod, contractMod, quantMod, smoothMod]) => ({
      ...clientMod,
      ...contractMod,
      ...quantMod,
      createInterpolationBuffer: smoothMod.createInterpolationBuffer,
    }));
  }
  return cachedEnginePromise;
}

export async function createLivePresenceTransport({
  sessionMode = "live-world",
  transportMode = sessionMode === "local-preview"
    ? "broadcast-channel-local-preview"
    : "world-server-ws",
  endpointKey = "a",
  wsPath = "/presence",
  urlOverride = null,
  authToken = null,
  worldOrigin = "local://world",
  baseIdentity = "visitor-session",
  bodyKind = "glb-body",
  displayName = "Visitor",
  avatarRecord = null,
  listedAs = null,
  listedSecret = null,
  visitorIdPolicy = undefined,
  interpolation = undefined,
  interestManagement = undefined,
  lifecycle = undefined,
  locationLike = typeof window !== "undefined" ? window.location : null,
  basePath = BASE_PATH,
  serverOrigin = SERVER_ORIGIN,
  createWebSocket = typeof WebSocket !== "undefined" ? (url) => new WebSocket(url) : null,
  createPeerConnection = null,
  createBroadcastChannel = null,
  layerWriter = null,
  visitorsSyncAdapter = null,
  onEvent = () => {},
  onCapabilities = () => {},
} = {}) {
  if (sessionMode !== "live-world" && sessionMode !== "local-preview") {
    throw new Error(`Invalid sessionMode '${sessionMode}'`);
  }
  if (sessionMode === "live-world" && transportMode === "broadcast-channel-local-preview") {
    const err = new Error("BroadcastChannel transport is forbidden in live-world sessions (broadcast-channel-live-leak)");
    err.fault = "broadcast-channel-live-leak";
    throw err;
  }

  const engine = await loadPresenceEngineModules();
  let socket = null;
  let previewChannel = null;
  let disposed = false;
  let connected = false;
  const rtcChannels = new Map();
  const rtcPeers = new Map();
  const pendingOutbound = [];

  const transportBoundary = {
    send(packet) {
      if (disposed) return;
      if (sessionMode === "local-preview") {
        if (previewChannel) {
          previewChannel.postMessage({
            ...packet,
            direction: "inbound",
            at_ms: packet.at_ms ?? Date.now(),
          });
        }
        return;
      }
      const isHighFreqPose = packet.kind === "pose-keyframe" || packet.kind === "pose-delta";
      if (isHighFreqPose && rtcChannels.size > 0) {
        let sentViaRtc = false;
        const json = JSON.stringify(packet);
        for (const dc of rtcChannels.values()) {
          if (dc && dc.readyState === "open") {
            dc.send(json);
            sentViaRtc = true;
          }
        }
        if (sentViaRtc) return;
      }
      const wire = JSON.stringify(packet);
      if (socket && socket.readyState === 1) {
        socket.send(wire);
      } else {
        pendingOutbound.push(wire);
        if (pendingOutbound.length > 32) pendingOutbound.shift();
      }
    },
  };

  const client = engine.createPresenceClient({
    worldOrigin,
    baseIdentity,
    sessionMode,
    transportMode,
    visitorIdPolicy,
    interpolation,
    interestManagement,
    lifecycle,
    transport: transportBoundary,
    layerWriter,
    visitorsSyncAdapter,
  });

  function currentCapabilities() {
    const webRtcEnabled = Array.from(rtcChannels.values()).some((dc) => dc && dc.readyState === "open");
    return client.getCapabilities({ webRtcEnabled });
  }

  function handleInboundEnvelope(msg, now_ms = Date.now()) {
    if (!msg || typeof msg !== "object" || disposed) return;
    if (msg.kind === "rtc-offer" || msg.kind === "rtc-answer" || msg.kind === "rtc-ice") {
      onEvent(msg);
      return;
    }
    const outcome = client.onRemoteMessage(msg, now_ms);
    onEvent({ ...msg, outcome });
  }

  function connect(joinPayload = {}) {
    if (disposed) return null;
    if (sessionMode === "local-preview") {
      // BroadcastChannel is strictly quarantined behind explicit local-preview gate.
      const factory = createBroadcastChannel ||
        (typeof BroadcastChannel !== "undefined" ? (name) => new BroadcastChannel(name) : null);
      if (factory) {
        previewChannel = factory(LOCAL_PREVIEW_CHANNEL_NAME);
        previewChannel.onmessage = (event) => handleInboundEnvelope(event?.data, Date.now());
      }
      connected = true;
      onCapabilities(currentCapabilities());
      return { url: `broadcast-channel://${LOCAL_PREVIEW_CHANNEL_NAME}`, capabilities: currentCapabilities() };
    }

    if (!createWebSocket) {
      throw new Error("createWebSocket required in live-world mode");
    }
    const wsUrl = urlOverride || sameOriginWebSocketUrl(endpointKey, wsPath, locationLike, basePath, serverOrigin);
    socket = createWebSocket(wsUrl);

    const openSocket = () => {
      if (disposed) return;
      connected = true;
      if (typeof authToken === "string" && authToken) {
        socket.send(JSON.stringify({ type: "auth", token: authToken }));
      }
      const joinMsg = {
        schema: engine.PRESENCE_SYNC_SCHEMA,
        direction: "outbound",
        kind: "join",
        sessionVisitorId: client.sessionVisitorId,
        seq: 0,
        frameStep: 10,
        payload: {
          displayName,
          bodyKind,
          sceneRepresentation: engine.BODY_KIND_TO_SCENE_REP[bodyKind],
          position_m: joinPayload.position_m || [0, 0, 0],
          requestedTtl_ms: joinPayload.requestedTtl_ms || 10000,
          visibilityState: joinPayload.visibilityState || "visible",
          visitorIdPolicy,
          interestManagement,
          ...(avatarRecord ? { avatarRecord } : {}),
          // For the world server alone: the entry this page already has on the world's list, so it is counted once.
          ...(listedAs && listedSecret ? { listedAs, listedSecret } : {}),
        },
      };
      socket.send(JSON.stringify(joinMsg));
      while (pendingOutbound.length > 0 && socket.readyState === 1) {
        socket.send(pendingOutbound.shift());
      }
      onCapabilities(currentCapabilities());
    };

    const onSocketMessage = (event) => {
      let msg = null;
      try {
        msg = typeof event.data === "string" ? JSON.parse(event.data) : JSON.parse(String(event.data));
      } catch {
        return;
      }
      handleInboundEnvelope(msg, Date.now());
    };

    if (typeof socket.addEventListener === "function") {
      socket.addEventListener("open", openSocket);
      socket.addEventListener("message", onSocketMessage);
      socket.addEventListener("close", () => { connected = false; });
    } else {
      socket.onopen = openSocket;
      socket.onmessage = onSocketMessage;
      socket.onclose = () => { connected = false; };
    }
    return { url: wsUrl, capabilities: currentCapabilities() };
  }

  function attachRtcDataChannel(remoteVisitorId, dataChannel, peerConnection = null) {
    if (sessionMode === "local-preview") {
      throw new Error("WebRTC DataChannel is disabled in local-preview mode");
    }
    if (peerConnection) rtcPeers.set(remoteVisitorId, peerConnection);
    rtcChannels.set(remoteVisitorId, dataChannel);
    const onMsg = (ev) => {
      try {
        handleInboundEnvelope(JSON.parse(ev.data), Date.now());
      } catch {
        /* ignore malformed unreliable packet */
      }
    };
    if (typeof dataChannel.addEventListener === "function") {
      dataChannel.addEventListener("message", onMsg);
      dataChannel.addEventListener("open", () => onCapabilities(currentCapabilities()));
    } else {
      dataChannel.onmessage = onMsg;
      dataChannel.onopen = () => onCapabilities(currentCapabilities());
    }
    return currentCapabilities();
  }

  function sendRtcSignal(kind, toVisitorId, payload = {}) {
    if (!socket || socket.readyState !== 1 || sessionMode !== "live-world") return false;
    socket.send(JSON.stringify({
      schema: engine.PRESENCE_SYNC_SCHEMA,
      kind,
      toVisitorId,
      sessionVisitorId: client.sessionVisitorId,
      payload,
    }));
    return true;
  }

  function sendInterestUpdate(position_m, nextPolicy = undefined) {
    if (!socket || socket.readyState !== 1 || sessionMode !== "live-world") return false;
    socket.send(JSON.stringify({
      schema: engine.PRESENCE_SYNC_SCHEMA,
      kind: "interest-update",
      sessionVisitorId: client.sessionVisitorId,
      payload: {
        position_m,
        ...(nextPolicy ? { interestManagement: nextPolicy } : {}),
      },
    }));
    return true;
  }

  function setVisibilityState(visibilityState, requestedTtl_ms = undefined) {
    if (!socket || socket.readyState !== 1 || sessionMode !== "live-world") return false;
    socket.send(JSON.stringify({
      schema: engine.PRESENCE_SYNC_SCHEMA,
      kind: "visibility-ttl-change",
      sessionVisitorId: client.sessionVisitorId,
      payload: {
        visibilityState,
        requestedTtl_ms: requestedTtl_ms ?? (visibilityState === "hidden" ? 30000 : 10000),
      },
    }));
    return true;
  }

  function dispose(reason = "transport-disposed") {
    if (disposed) return;
    disposed = true;
    try {
      if (connected) client.leaveSelf(Date.now(), reason);
    } catch {}
    if (socket) {
      try { socket.close(); } catch {}
      socket = null;
    }
    if (previewChannel) {
      try { previewChannel.onmessage = null; previewChannel.close?.(); } catch {}
      previewChannel = null;
    }
    for (const dc of rtcChannels.values()) {
      try { dc.close?.(); } catch {}
    }
    for (const pc of rtcPeers.values()) {
      try { pc.close?.(); } catch {}
    }
    rtcChannels.clear();
    rtcPeers.clear();
    connected = false;
  }

  return {
    get sessionMode() { return sessionMode; },
    get transportMode() { return transportMode; },
    get connected() { return connected; },
    client,
    connect,
    stepNetworkIn: (now_ms, localPos) => client.stepNetworkIn(now_ms, localPos),
    stepNetworkOut: (now_ms, localPose, localExpr, opts) => client.stepNetworkOut(now_ms, localPose, localExpr, opts),
    crossWorld: (nextOrigin, nextBaseId) => client.crossWorld(nextOrigin, nextBaseId),
    attachRtcDataChannel,
    sendRtcSignal,
    sendInterestUpdate,
    setVisibilityState,
    createPeerConnection,
    getCapabilities: currentCapabilities,
    getState: (now_ms) => client.getState(now_ms),
    dispose,
  };
}
