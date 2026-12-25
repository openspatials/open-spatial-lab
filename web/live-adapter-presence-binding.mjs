import { createPresenceController, PRESENCE_TIMING } from "./live-adapter-presence-controller.mjs";
import { createPeerPresenceReducer, PEER_PRESENCE_TIMING } from "./live-adapter-peer-presence-reducer.mjs";
import { createRuntimeStreamController } from "./live-adapter-runtime-stream-controller.mjs";
import { createLivePresenceTransport, PRESENCE_TRANSPORT_MODES } from "./live-adapter-presence-transport.mjs";
import { createLivePresenceChannel } from "./live-adapter-live-channel.mjs";
import { DEFAULT_AVATAR_VARIANT } from "./avatar-equipment-layer.js";
import { equipmentCatalog, resolveEquipmentItems } from "./equipment-view.js";

export { createLivePresenceTransport, PRESENCE_TRANSPORT_MODES };
export { livePresenceAsked, presenceSessionModeForHost } from "./live-adapter-presence-transport.mjs";

export function bindLivePresence({
  transport, clientMode, clientId, supported, getBase, getLocationId, getAvatar,
  getHandoffInFlight, onForcePose, onCloseEventStreams, onLog, getPeerContext,
  onEmit, onArrival, onDepartureMirror, onArrivalMirror, onEquipmentStatus,
  onExternalPresenceDeparture, getActiveEndpointKey, getDesiredEventEndpointKeys,
  isEndpointKey, onRuntimeState, onPresenceDeparture, onPresenceDepartureApplied, fallbackPollMs,
  createBroadcastChannel = null, sessionMode = "live-world", livePresence = false,
}) {
  let liveChannel = null;
  const openLiveChannel = () => (liveChannel ??= createLivePresenceChannel({
    getEndpointKey: getActiveEndpointKey, listedAs: clientId, listedSecret: () => presence.secretFor(getBase()), onLog, catalog: equipmentCatalog,
    onLeave: (playerId) => { peers.removeDepartedPlayer({ playerId }); onEmit({ broadcastVisibility: false }); },
  }));
  const presence = createPresenceController({
    transport, clientMode, playerId: clientId, clientId, supported, getBase, getLocationId,
    getAvatar, getHandoffInFlight, onForcePose, onCloseEventStreams, onLog,
  });
  const peers = createPeerPresenceReducer({
    clientMode, clientId, controlledIdentity: () => presence.controlledIdentity(),
    getContext: getPeerContext, defaultAvatarVariant: DEFAULT_AVATAR_VARIANT,
    onEmit, onArrival, onDepartureMirror, onArrivalMirror,
    onResolveEquipment: items => resolveEquipmentItems(items), onEquipmentStatus, onExternalPresenceDeparture,
    createBroadcastChannel: createBroadcastChannel ?? (livePresence && clientMode === "player" ? openLiveChannel : null), sessionMode,
  });
  const streams = createRuntimeStreamController({
    getActiveEndpointKey, getDesiredEventEndpointKeys, isEndpointKey, onRuntimeState,
    onPresenceDeparture, onPresenceDepartureApplied, onLog, fallbackPollMs,
    fallbackPeerStaleMs: PEER_PRESENCE_TIMING.stale_ms,
    fallbackServerTtlMs: PRESENCE_TIMING.requested_ttl_ms,
  });
  return { presence, peers, streams, liveChannel: () => liveChannel };
}
