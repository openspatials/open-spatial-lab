/**
 * web/wow-extension-sharing.mjs
 *
 * QD-4 (`qd-engage-consent/1`) holder-local per-world sharing store and
 * accessible plain-text prompt / "Who knows" control-surface builders.
 *
 * Strictly client-local (world origin + path normalized, query/hash stripped).
 * Enforces:
 * - Three sharing states: `share` (with `1d` | `30d` | `1y` expiry), `deny`, `ask`
 * - `ue.device.actuate.*` permanent `ask`-only floor (`share` persistence refused)
 * - Capability addition delta ("asks-for-more") under unchanged SRI; full re-prompt on SRI change
 * - Zero site URLs/origins/public-key tokens in main prompt text; `?` detail `showsAddress: false`
 * - "Who knows" count accuracy ("Private" / "1 knows" / "<N> know"), instant withdraw + forget
 */

import { panelElement as el, placementKeyOf, isPromptedToken } from "./wow-extension-consent.mjs";

export const QD_ENGAGE_CONSENT_SCHEMA = "qd-engage-consent/1";
export const SHARING_STORAGE_PREFIX = "qd-sharing-v1:";
export const SHARE_PRESETS_MS = Object.freeze({
  "1d": 24 * 60 * 60 * 1000,
  "30d": 30 * 24 * 60 * 60 * 1000,
  "1y": 365 * 24 * 60 * 60 * 1000,
});
export const SHARING_DECISIONS = Object.freeze(["share", "deny", "ask"]);
export const DEFAULT_PROMPT_BUTTONS = Object.freeze(["Allow", "Not now"]);
export const WITHDRAW_RECALL_NOTICE =
  "Extensions that received data before you stopped them may still hold copies.";
export const MAKER_FETCH_NOTICE =
  "This extension isn't hosted by this world. Opening it tells the maker.";

const RE_ACTUATOR = /^ue\.device\.actuate(?:\.|$)/;
const RE_URL_TOKEN = /https?:\/\/\S+/gi;

function isPlainObject(v) {
  return Boolean(v) && typeof v === "object" && !Array.isArray(v);
}

/**
 * Strip query and hash from a world URL so sharing records isolate per canonical world page.
 */
export function normalizeWorldUrl(worldUrl) {
  try {
    const u = new URL(String(worldUrl || ""));
    u.search = "";
    u.hash = "";
    return u.href;
  } catch {
    return String(worldUrl || "").split("#")[0].split("?")[0];
  }
}

/**
 * Strip any accidental URL or address substring from human-facing prompt labels.
 */
export function sanitizePromptLabel(label) {
  const cleaned = String(label || "This extension").replace(RE_URL_TOKEN, "").replace(/\s+/g, " ").trim();
  return cleaned || "This extension";
}

export function isActuatorCapability(capability) {
  return typeof capability === "string" && RE_ACTUATOR.test(capability);
}

export function formatWhoKnowsBadge(activeCount) {
  const n = Number.isInteger(activeCount) && activeCount > 0 ? activeCount : 0;
  if (n === 0) return "Private";
  if (n === 1) return "1 knows";
  return `${n} know`;
}

/**
 * Build a stable placement descriptor string (reuses consent-store `[world, node, integrity, attach]` shape).
 */
export function makeQdPlacementKey({ world = "", subject = "", carrierKeySpkiB64 = "", integrity = "", attach = null, node = "" } = {}) {
  const principal = subject || node || carrierKeySpkiB64 || "inline";
  return JSON.stringify({
    world: normalizeWorldUrl(world),
    subject: principal,
    key: carrierKeySpkiB64 || "",
    integrity: integrity || "",
    attach: attach || null,
  });
}

function unversionedPlacementKey(placementKey) {
  try {
    const parsed = JSON.parse(placementKey);
    return JSON.stringify([parsed.world || "", parsed.subject || "", parsed.key || "", parsed.attach || null]);
  } catch {
    return placementKey;
  }
}

function defaultMemoryStorage() {
  const map = new Map();
  return {
    getItem: (k) => (map.has(k) ? map.get(k) : null),
    setItem: (k, v) => { map.set(k, String(v)); },
    removeItem: (k) => { map.delete(k); },
    keys: () => [...map.keys()],
  };
}

/**
 * Holder-local per-world sharing persistence store (`qd-engage-consent/1`).
 */
export function createSharingStore({ storage = null, now = () => Date.now() } = {}) {
  const store = storage || defaultMemoryStorage();
  const storageKeyOf = (worldUrl) => `${SHARING_STORAGE_PREFIX}${normalizeWorldUrl(worldUrl)}`;

  function readWorldMap(worldUrl) {
    try {
      const raw = store.getItem(storageKeyOf(worldUrl));
      if (!raw) return {};
      const parsed = JSON.parse(raw);
      return isPlainObject(parsed) ? parsed : {};
    } catch {
      return {};
    }
  }

  function writeWorldMap(worldUrl, map) {
    try {
      store.setItem(storageKeyOf(worldUrl), JSON.stringify(map));
    } catch {
      // Storage failure stays local and leaves existing grants conservatively unset.
    }
  }

  function recordKeyOf(placementKey, capability) {
    return `${placementKey}::${capability}`;
  }

  function pruneExpired(map, at) {
    let changed = false;
    for (const [k, rec] of Object.entries(map)) {
      if (!isPlainObject(rec)) {
        delete map[k];
        changed = true;
        continue;
      }
      if (rec.decision === "share" && (!Number.isFinite(rec.expiresAt) || at >= rec.expiresAt)) {
        delete map[k];
        changed = true;
      }
    }
    return changed;
  }

  function setDecision({
    worldUrl,
    placementKey,
    capability,
    purpose = "",
    decision = "ask",
    preset = "30d",
    extensionLabel = "",
    now: nowOverride,
  }) {
    const at = Number.isFinite(nowOverride) ? nowOverride : now();
    if (!SHARING_DECISIONS.includes(decision)) {
      return { ok: false, reasonCode: "um:reason:consent:invalid-decision", detail: `invalid sharing decision ${String(decision)}` };
    }
    if (isActuatorCapability(capability) && decision === "share") {
      return {
        ok: false,
        reasonCode: "um:reason:consent:actuate-always-forbidden",
        detail: `${capability} cannot be persisted as share/always; actuator requests MUST remain "ask"`,
      };
    }

    const map = readWorldMap(worldUrl);
    pruneExpired(map, at);

    // If module SRI changed for the same (world, subject, key, attach), clear stale SRI entries for that subject.
    let currentIntegrity = "";
    try {
      currentIntegrity = JSON.parse(placementKey).integrity || "";
    } catch {}
    const familyKey = unversionedPlacementKey(placementKey);
    for (const [existingKey, existingRec] of Object.entries(map)) {
      if (existingRec?.familyKey === familyKey && existingRec?.integrity !== currentIntegrity) {
        delete map[existingKey];
      }
    }

    const rKey = recordKeyOf(placementKey, capability);
    if (decision === "ask") {
      delete map[rKey];
      writeWorldMap(worldUrl, map);
      return { ok: true, decision: "ask", record: null };
    }

    const ttlMs = SHARE_PRESETS_MS[preset] ?? SHARE_PRESETS_MS["30d"];
    const record = {
      schema: QD_ENGAGE_CONSENT_SCHEMA,
      worldUrl: normalizeWorldUrl(worldUrl),
      placementKey,
      familyKey,
      integrity: currentIntegrity,
      extensionLabel: sanitizePromptLabel(extensionLabel),
      capability,
      purpose: String(purpose || ""),
      decision,
      grantedAt: at,
      ...(decision === "share" ? { preset: SHARE_PRESETS_MS[preset] ? preset : "30d", expiresAt: at + ttlMs } : {}),
    };
    map[rKey] = record;
    writeWorldMap(worldUrl, map);
    return { ok: true, decision, record };
  }

  function getDecision({ worldUrl, placementKey, capability, now: nowOverride }) {
    const at = Number.isFinite(nowOverride) ? nowOverride : now();
    const map = readWorldMap(worldUrl);
    const pruned = pruneExpired(map, at);
    if (pruned) writeWorldMap(worldUrl, map);
    const rec = map[recordKeyOf(placementKey, capability)];
    if (!rec) return { decision: "ask", record: null };
    if (isActuatorCapability(capability) && rec.decision === "share") {
      return { decision: "ask", record: null };
    }
    return { decision: rec.decision, record: rec };
  }

  /**
   * Evaluate which capabilities are pre-shared, denied, or need prompt (including "asks-for-more" delta).
   */
  function planEngagePrompt({ worldUrl, placementKey, requestedItems = [], now: nowOverride }) {
    const at = Number.isFinite(nowOverride) ? nowOverride : now();
    const map = readWorldMap(worldUrl);
    if (pruneExpired(map, at)) writeWorldMap(worldUrl, map);

    const familyKey = unversionedPlacementKey(placementKey);
    let currentIntegrity = "";
    try {
      currentIntegrity = JSON.parse(placementKey).integrity || "";
    } catch {}

    let sriChanged = false;
    let existingPriorCount = 0;
    for (const rec of Object.values(map)) {
      if (rec?.familyKey === familyKey) {
        if (rec.integrity !== currentIntegrity) sriChanged = true;
        else existingPriorCount += 1;
      }
    }

    const autoShare = [];
    const denied = [];
    const needPrompt = [];

    for (const item of requestedItems) {
      const capability = item?.capability || item;
      const purpose = item?.purpose || "";
      if (!isPromptedToken(capability)) continue;
      if (isActuatorCapability(capability)) {
        const stored = map[recordKeyOf(placementKey, capability)];
        if (stored?.decision === "deny" && !sriChanged) denied.push({ capability, purpose });
        else needPrompt.push({ capability, purpose, askOnly: true });
        continue;
      }
      const stored = !sriChanged ? map[recordKeyOf(placementKey, capability)] : null;
      if (stored?.decision === "share") autoShare.push({ capability, purpose, record: stored });
      else if (stored?.decision === "deny") denied.push({ capability, purpose });
      else needPrompt.push({ capability, purpose, askOnly: false });
    }

    const promptMode = sriChanged ? "reprompt-code-changed" : (existingPriorCount > 0 && needPrompt.length > 0 ? "asks-for-more" : "first-use");
    return {
      promptMode,
      sriChanged,
      autoShare,
      denied,
      needPrompt,
    };
  }

  function listWorldGrants(worldUrl, nowOverride) {
    const at = Number.isFinite(nowOverride) ? nowOverride : now();
    const map = readWorldMap(worldUrl);
    if (pruneExpired(map, at)) writeWorldMap(worldUrl, map);
    return Object.values(map);
  }

  function countWhoKnows(worldUrl, { activePlacementKeys = [], now: nowOverride } = {}) {
    const at = Number.isFinite(nowOverride) ? nowOverride : now();
    const grants = listWorldGrants(worldUrl, at).filter((g) => g.decision === "share");
    const subjects = new Set(grants.map((g) => g.placementKey));
    for (const pk of activePlacementKeys) {
      if (pk) subjects.add(pk);
    }
    return subjects.size;
  }

  function withdrawPlacement(worldUrl, placementKey) {
    const map = readWorldMap(worldUrl);
    let removed = 0;
    for (const [k, rec] of Object.entries(map)) {
      if (rec?.placementKey === placementKey) {
        delete map[k];
        removed += 1;
      }
    }
    writeWorldMap(worldUrl, map);
    return { removed, disclaimer: WITHDRAW_RECALL_NOTICE };
  }

  function forgetWorld(worldUrl) {
    try {
      store.removeItem(storageKeyOf(worldUrl));
    } catch {}
    return { forgotten: true, worldUrl: normalizeWorldUrl(worldUrl) };
  }

  /**
   * Migrate valid legacy `ue-grants:` entries into `qd-sharing-v1:` while stripping any actuator grants.
   */
  function migrateLegacyGrants({ legacyStorage, worldUrl, placementKey, subject = "", now: nowOverride }) {
    if (!legacyStorage || typeof legacyStorage.getItem !== "function") return 0;
    const at = Number.isFinite(nowOverride) ? nowOverride : now();
    const legacyKey = `ue-grants:${placementKeyOf({ world: normalizeWorldUrl(worldUrl), node: subject, integrity: "", attach: null })}`;
    let migrated = 0;
    try {
      const raw = legacyStorage.getItem(legacyKey);
      if (!raw) return 0;
      const parsed = JSON.parse(raw);
      for (const [cap, rec] of Object.entries(parsed || {})) {
        if (isActuatorCapability(cap)) continue;
        if (!rec || !Number.isFinite(rec.expiresAt) || at >= rec.expiresAt) continue;
        const res = setDecision({
          worldUrl,
          placementKey,
          capability: cap,
          decision: "share",
          preset: "30d",
          now: at,
        });
        if (res.ok) migrated += 1;
      }
    } catch {}
    return migrated;
  }

  return {
    setDecision,
    getDecision,
    planEngagePrompt,
    listWorldGrants,
    countWhoKnows,
    withdrawPlacement,
    forgetWorld,
    migrateLegacyGrants,
  };
}

/**
 * Accessible plain-text QD-4 sharing prompt card. Zero URLs in main question or `?` detail screen.
 */
export function buildQdPromptCard(doc, {
  extensionLabel,
  items = [],
  promptMode = "first-use",
  makerNotice = false,
  signerFingerprint = "",
  onDecision,
} = {}) {
  const cleanLabel = sanitizePromptLabel(extensionLabel);
  const questionText = promptMode === "reprompt-code-changed"
    ? `${cleanLabel} updated and asks before running here.`
    : (promptMode === "asks-for-more"
      ? `${cleanLabel} asks to know one more thing here.`
      : `${cleanLabel} will know someone is here.`);

  const root = el(doc, "div", {
    role: "dialog",
    ariaModal: "true",
    tabIndex: -1,
    style: "position:fixed;inset:0;background:rgba(15,18,24,0.68);display:flex;align-items:center;justify-content:center;padding:16px;z-index:10000;font-family:system-ui,-apple-system,sans-serif;",
    attrs: { "data-qd-prompt-card": "true" },
  });

  const card = el(doc, "div", {
    style: "background:#141820;color:#f3f5f8;border:1px solid #354154;border-radius:10px;max-width:440px;width:100%;padding:16px 18px;box-shadow:0 12px 32px rgba(0,0,0,0.45);",
  });

  const heading = el(doc, "h3", {
    style: "margin:0 0 8px 0;font-size:15px;font-weight:600;",
    text: questionText,
    attrs: { "data-qd-question": "true" },
  });
  card.append(heading);

  if (makerNotice) {
    card.append(el(doc, "p", {
      style: "margin:6px 0;padding:8px;border-radius:6px;background:rgba(255,193,7,0.14);border:1px solid rgba(255,193,7,0.45);font-size:12px;",
      text: MAKER_FETCH_NOTICE,
      attrs: { "data-qd-maker-notice": "true" },
    }));
  }

  const list = el(doc, "ul", { style: "margin:8px 0 12px 18px;padding:0;font-size:12.5px;color:#d6dde8;" });
  for (const item of items) {
    const cap = item.capability || item;
    const purpose = item.purpose ? `: ${sanitizePromptLabel(item.purpose)}` : "";
    const li = el(doc, "li", {
      style: "margin-bottom:4px;",
      text: `${cap}${purpose}${isActuatorCapability(cap) ? " (asked every time)" : ""}`,
    });
    list.append(li);
  }
  card.append(list);

  const hasOnlyActuators = items.length > 0 && items.every((i) => isActuatorCapability(i.capability || i));
  let selectedPreset = "once";
  if (!hasOnlyActuators) {
    const durationRow = el(doc, "label", {
      style: "display:flex;align-items:center;gap:8px;font-size:12px;margin-bottom:10px;color:#cbd5e1;",
    }, [doc.createTextNode("Remember choice:")]);
    const select = el(doc, "select", {
      style: "background:#1e2633;color:#f3f5f8;border:1px solid #3c4a5f;border-radius:6px;padding:4px 8px;font-size:12px;",
      attrs: { "data-qd-preset-select": "true" },
    });
    for (const [val, labelText] of [["once", "Just this time"], ["1d", "For 1 day"], ["30d", "For 30 days"], ["1y", "For 1 year"]]) {
      select.append(el(doc, "option", { value: val, text: labelText }));
    }
    select.addEventListener("change", () => { selectedPreset = select.value; });
    durationRow.append(select);
    card.append(durationRow);
  }

  const detailBox = el(doc, "div", {
    hidden: true,
    style: "margin:8px 0 12px 0;padding:10px;border-radius:6px;background:#1a202c;border:1px solid #2e3848;font-size:12px;color:#cbd5e1;",
    attrs: { "data-qd-detail-screen": "true", "data-shows-address": "false" },
  });
  detailBox.append(el(doc, "div", { text: `Signed by key: ${signerFingerprint || "place-local"}` }));
  detailBox.append(el(doc, "div", { text: `Address shared with host before Allow: none` }));

  const detailBtn = el(doc, "button", {
    type: "button",
    style: "background:transparent;color:#9cc2ff;border:1px solid #3c4a5f;border-radius:6px;padding:4px 10px;font-size:12px;cursor:pointer;outline-offset:2px;",
    text: "?",
    attrs: { "aria-label": "Details", "aria-expanded": "false", "data-qd-detail-toggle": "true" },
  });
  detailBtn.addEventListener("click", () => {
    const nextOpen = detailBox.hidden;
    detailBox.hidden = !nextOpen;
    detailBtn.setAttribute("aria-expanded", nextOpen ? "true" : "false");
  });

  const denyBtn = el(doc, "button", {
    type: "button",
    style: "background:#222a36;color:#f3f5f8;border:1px solid #3c4a5f;border-radius:6px;padding:6px 12px;font-size:13px;cursor:pointer;outline-offset:2px;",
    text: "Not now",
    attrs: { "data-qd-not-now": "true" },
  });
  const allowBtn = el(doc, "button", {
    type: "button",
    style: "background:#2a65d8;color:#ffffff;border:1px solid #4d86f2;border-radius:6px;padding:6px 14px;font-size:13px;font-weight:600;cursor:pointer;outline-offset:2px;",
    text: "Allow",
    attrs: { "data-qd-allow": "true" },
  });

  const decide = (allow) => {
    root.remove();
    if (typeof onDecision === "function") {
      onDecision({
        allowed: allow,
        persist: allow && !hasOnlyActuators && selectedPreset !== "once",
        preset: selectedPreset === "once" ? "30d" : selectedPreset,
        decision: allow ? (selectedPreset === "once" ? "ask" : "share") : "ask",
      });
    }
  };
  allowBtn.addEventListener("click", () => decide(true));
  denyBtn.addEventListener("click", () => decide(false));
  root.addEventListener("keydown", (ev) => {
    if (ev.key === "Escape") {
      ev.preventDefault();
      decide(false);
    }
  });

  card.append(detailBox);
  const actions = el(doc, "div", { style: "display:flex;justify-content:space-between;align-items:center;gap:8px;margin-top:8px;" });
  const rightBtns = el(doc, "div", { style: "display:flex;gap:8px;" }, [denyBtn, allowBtn]);
  actions.append(detailBtn, rightBtns);
  card.append(actions);
  root.append(card);

  return {
    element: root,
    questionText,
    buttons: [...DEFAULT_PROMPT_BUTTONS],
    detailScreen: {
      showsAddress: false,
      signerFingerprint: signerFingerprint || "place-local",
    },
    keyboard: {
      tabReachable: true,
      visibleFocus: true,
      escapeAction: "not-now",
    },
  };
}

/**
 * Render the "Who knows" audit & instant withdrawal / forget-world control panel.
 */
export function buildWhoKnowsPanel(doc, {
  worldUrl,
  sharingStore,
  activeRecords = [],
  onWithdrawAll,
  onWithdrawOne,
  onForgetWorld,
  onClose,
} = {}) {
  const activeCount = sharingStore
    ? sharingStore.countWhoKnows(worldUrl, { activePlacementKeys: activeRecords.map((r) => r.placementKey).filter(Boolean) })
    : activeRecords.length;

  const badgeText = formatWhoKnowsBadge(activeCount);
  const panel = el(doc, "section", {
    style: "background:#141820;color:#f3f5f8;border:1px solid #354154;border-radius:10px;padding:14px 16px;font-family:system-ui,-apple-system,sans-serif;max-width:460px;",
    attrs: { "data-qd-who-knows-panel": "true" },
  });

  const header = el(doc, "div", { style: "display:flex;justify-content:space-between;align-items:center;margin-bottom:8px;" });
  header.append(el(doc, "strong", { text: `Who knows: ${badgeText}`, attrs: { "data-qd-who-knows-badge": "true" } }));
  if (onClose) {
    const closeBtn = el(doc, "button", { type: "button", text: "Close", style: "background:#222a36;color:#f3f5f8;border:1px solid #3c4a5f;border-radius:6px;padding:3px 9px;font-size:12px;cursor:pointer;" });
    closeBtn.addEventListener("click", () => onClose());
    header.append(closeBtn);
  }
  panel.append(header);

  const list = el(doc, "ul", { style: "list-style:none;margin:0 0 10px 0;padding:0;display:flex;flex-direction:column;gap:6px;" });
  for (const rec of activeRecords) {
    const row = el(doc, "li", { style: "display:flex;justify-content:space-between;align-items:center;padding:6px 8px;background:#1a202c;border-radius:6px;font-size:12.5px;" });
    row.append(el(doc, "span", { text: sanitizePromptLabel(rec.label || rec.extensionLabel || rec.id) }));
    const stopBtn = el(doc, "button", {
      type: "button",
      text: "Withdraw",
      style: "background:#7c2430;color:#fff;border:0;border-radius:5px;padding:3px 8px;font-size:11.5px;cursor:pointer;",
      attrs: { "data-qd-withdraw-one": String(rec.id || rec.placementKey || "") },
    });
    stopBtn.addEventListener("click", () => { if (onWithdrawOne) onWithdrawOne(rec); });
    row.append(stopBtn);
    list.append(row);
  }
  panel.append(list);

  panel.append(el(doc, "p", { style: "margin:0 0 10px 0;font-size:11.5px;color:#aeb9cc;", text: WITHDRAW_RECALL_NOTICE }));

  const footer = el(doc, "div", { style: "display:flex;gap:8px;justify-content:flex-end;" });
  const forgetBtn = el(doc, "button", {
    type: "button",
    text: "Forget this world",
    style: "background:#222a36;color:#f3f5f8;border:1px solid #3c4a5f;border-radius:6px;padding:5px 10px;font-size:12px;cursor:pointer;",
    attrs: { "data-qd-forget-world": "true" },
  });
  forgetBtn.addEventListener("click", () => {
    if (sharingStore) sharingStore.forgetWorld(worldUrl);
    if (onForgetWorld) onForgetWorld();
  });

  const withdrawAllBtn = el(doc, "button", {
    type: "button",
    text: "Stop all extensions",
    style: "background:#9b2535;color:#fff;border:0;border-radius:6px;padding:5px 11px;font-size:12px;font-weight:600;cursor:pointer;",
    attrs: { "data-qd-withdraw-all": "true" },
  });
  withdrawAllBtn.addEventListener("click", () => { if (onWithdrawAll) onWithdrawAll(); });

  footer.append(forgetBtn, withdrawAllBtn);
  panel.append(footer);
  return { element: panel, badgeText, activeCount };
}

export default {
  QD_ENGAGE_CONSENT_SCHEMA,
  SHARING_STORAGE_PREFIX,
  SHARE_PRESETS_MS,
  SHARING_DECISIONS,
  DEFAULT_PROMPT_BUTTONS,
  WITHDRAW_RECALL_NOTICE,
  MAKER_FETCH_NOTICE,
  normalizeWorldUrl,
  sanitizePromptLabel,
  isActuatorCapability,
  formatWhoKnowsBadge,
  makeQdPlacementKey,
  createSharingStore,
  buildQdPromptCard,
  buildWhoKnowsPanel,
};
