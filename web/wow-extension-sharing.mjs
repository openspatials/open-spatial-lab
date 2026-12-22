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
 * - Zero site URLs/origins/public-key tokens in main prompt text; `?` detail `showsAddress: false` by default
 * - "Who knows" count accuracy ("Private" / "1 knows" / "<N> know"), instant withdraw + forget
 */

import { panelElement as el, placementKeyOf, isPromptedToken, sanitizePromptLabel, describeCapability, isActuatorCapability } from "./wow-extension-consent.mjs";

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
  "Withdrawing stops future requests and cuts requests in flight; it cannot recall what was already sent.";
export const MAKER_FETCH_NOTICE =
  "This extension isn't hosted by this world. Opening it tells the maker.";
export const WIDGET_STORAGE_NOTICE =
  "This interactive widget has no direct browser storage. The host stores its data isolated to this placement (up to 256 KiB).";
export const WIDGET_FETCH_NOTICE =
  "This interactive widget stays offline in an isolated frame. Only the host sends requests to the allowed origin on its behalf.";

export { sanitizePromptLabel, isActuatorCapability, describeCapability };

const FOCUS_CSS =
  '[data-qd-prompt-card="true"] button:focus,[data-qd-prompt-card="true"] select:focus,' +
  '[data-qd-who-knows-panel="true"] button:focus,[data-qd-who-knows-panel="true"] select:focus,' +
  '[data-testid="ue-who-knows-count"]:focus{outline:2px solid #ffd166 !important;outline-offset:2px !important;}';

function isPlainObject(v) {
  return Boolean(v) && typeof v === "object" && !Array.isArray(v);
}

/**
 * Install high-contrast focus ring styles once per real HTML document (QD-3A2 keyboard floor).
 */
export function ensureQdFocusStyles(doc) {
  if (!doc || !doc.head || typeof doc.querySelector !== "function") return;
  if (doc.querySelector('[data-qd-focus-styles="true"]')) return;
  const style = el(doc, "style", { text: FOCUS_CSS, attrs: { "data-qd-focus-styles": "true" } });
  doc.head.append(style);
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

export function formatWhoKnowsBadge(activeCount) {
  const n = Number.isInteger(activeCount) && activeCount > 0 ? activeCount : 0;
  if (n === 0) return "Private";
  if (n === 1) return "1 knows";
  return `${n} know`;
}

function formatShortTime(ts) {
  if (!Number.isFinite(ts)) return "";
  try {
    return new Date(ts).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
  } catch {
    return new Date(ts).toISOString().slice(11, 16);
  }
}

function formatShortDate(ts) {
  if (!Number.isFinite(ts)) return "";
  try {
    return new Date(ts).toLocaleDateString([], { year: "numeric", month: "short", day: "numeric" });
  } catch {
    return new Date(ts).toISOString().slice(0, 10);
  }
}

/**
 * Build a stable placement descriptor string (reuses consent-store `[world, node, integrity, attach]` shape).
 */
export function makeQdPlacementKey({ world = "", subject = "", carrierKeySpkiB64 = "", integrity = "", uiIntegrity = "", attach = null, node = "" } = {}) {
  const principal = subject || node || carrierKeySpkiB64 || "inline";
  return JSON.stringify({
    world: normalizeWorldUrl(world),
    node: String(node),
    subject: principal,
    key: carrierKeySpkiB64 || "",
    integrity: uiIntegrity ? `${integrity || ""}+${uiIntegrity}` : (integrity || ""),
    attach: attach || null,
  });
}

function unversionedPlacementKey(placementKey) {
  try {
    const parsed = JSON.parse(placementKey);
    return JSON.stringify([parsed.world || "", parsed.node || "", parsed.subject || "", parsed.key || "", parsed.attach || null]);
  } catch {
    return placementKey;
  }
}

function defaultMemoryStorage() {
  const map = new Map();
  return {
    getItem: (k) => (map.has(k) ? map.get(k) : null),
    setItem: (k, v) => { map.set(String(k), String(v)); },
    removeItem: (k) => { map.delete(k); },
    keys: () => [...map.keys()],
  };
}

/**
 * Holder-local per-world sharing persistence store (`qd-engage-consent/1`).
 */
export function createSharingStore({ storage: store = defaultMemoryStorage(), now = () => Date.now() } = {}) {
  const storageKeyOf = (worldUrl) => `${SHARING_STORAGE_PREFIX}${normalizeWorldUrl(worldUrl)}`;

  const failed = { ok: false, reasonCode: "um:reason:consent:storage", detail: "Choice not saved. Earlier choices may still apply on reload." };
  // Keep restrictive changes in force this visit even if device storage is unavailable.
  const pending = new Map();
  function readWorldMap(worldUrl) {
    const local = pending.get(storageKeyOf(worldUrl));
    if (local) return { ...local };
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
    const key = storageKeyOf(worldUrl);
    const value = JSON.stringify(map);
    try {
      store.setItem(key, value);
      if (store.getItem(key) !== value) return false;
      pending.delete(key);
      return true;
    } catch { return false; }
  }

  function saveRestriction(worldUrl, map, previous, itemKey) {
    if (writeWorldMap(worldUrl, map)) return true;
    // A smaller write or removing the only old share can still work when quota is full.
    if (previous?.decision === "share") {
      const remaining = { ...map };
      delete remaining[itemKey];
      if (Object.keys(remaining).length) writeWorldMap(worldUrl, remaining);
      else try { store.removeItem(storageKeyOf(worldUrl)); } catch {}
    }
    pending.set(storageKeyOf(worldUrl), map);
    return false;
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
    purpose,
    decision = "ask",
    preset = "30d",
    extensionLabel = "",
    now: nowOverride,
    expiresAt: expiresAtOverride,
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
    const previous = map[rKey];
    if (decision === "ask") {
      delete map[rKey];
      if (!saveRestriction(worldUrl, map, previous, rKey)) return failed;
      return { ok: true, decision: "ask", record: null };
    }

    const ttlMs = SHARE_PRESETS_MS[preset] ?? SHARE_PRESETS_MS["30d"];
    const expiresAt = Number.isFinite(expiresAtOverride) ? expiresAtOverride : at + ttlMs;
    const record = {
      schema: QD_ENGAGE_CONSENT_SCHEMA,
      worldUrl: normalizeWorldUrl(worldUrl),
      placementKey,
      familyKey,
      integrity: currentIntegrity,
      extensionLabel: sanitizePromptLabel(extensionLabel),
      capability,
      ...(purpose !== undefined ? { purpose: String(purpose || "") } : {}),
      decision,
      grantedAt: at,
      ...(decision === "share" ? { preset: SHARE_PRESETS_MS[preset] ? preset : "30d", expiresAt } : {}),
    };
    map[rKey] = record;
    const saved = decision === "deny" ? saveRestriction(worldUrl, map, previous, rKey) : writeWorldMap(worldUrl, map);
    if (!saved) return failed;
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
      if (stored?.decision === "share" && (stored.purpose === undefined || stored.purpose === purpose)) autoShare.push({ capability, purpose, record: stored });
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
    const rows = Object.values(map);
    return pending.has(storageKeyOf(worldUrl)) ? rows.map(row => ({ ...row, unconfirmed: true })) : rows;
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

  function withdrawPlacement(worldUrl, placementKey, capability = null) {
    const map = readWorldMap(worldUrl);
    let removed = 0;
    for (const [k, rec] of Object.entries(map)) {
      if (rec?.placementKey === placementKey && (!capability || rec.capability === capability) && rec.decision === "share") {
        delete map[k];
        removed += 1;
      }
    }
    if (removed && !writeWorldMap(worldUrl, map)) {
      if (!Object.keys(map).length) try { store.removeItem(storageKeyOf(worldUrl)); } catch {}
      pending.set(storageKeyOf(worldUrl), map);
      return { ...failed, removed: 0, disclaimer: WITHDRAW_RECALL_NOTICE };
    }
    return { ok: true, removed, disclaimer: WITHDRAW_RECALL_NOTICE };
  }

  function forgetWorld(worldUrl) {
    const key = storageKeyOf(worldUrl);
    if (!store) {
      pending.delete(key);
      return { ok: true, forgotten: true, worldUrl: normalizeWorldUrl(worldUrl) };
    }
    try {
      store.removeItem(key);
      if (store.getItem(key) == null) {
        pending.delete(key);
        return { ok: true, forgotten: true, worldUrl: normalizeWorldUrl(worldUrl) };
      }
    } catch {}
    pending.set(key, {});
    return { ...failed, forgotten: false, worldUrl: normalizeWorldUrl(worldUrl) };
  }

  /**
   * Migrate valid legacy `ue-grants:` entries into `qd-sharing-v1:` while stripping any actuator grants
   * and preserving each remembered grant's present end date (QD-4 Decision 12).
   */
  function migrateLegacyGrants({
    legacyStorage,
    worldUrl,
    placementKey,
    legacyPlacementKey = "",
    subject = "",
    extensionLabel = "",
    now: nowOverride,
  }) {
    if (!legacyStorage || typeof legacyStorage.getItem !== "function") return 0;
    const at = Number.isFinite(nowOverride) ? nowOverride : now();
    // Only the standalone legacy-map API uses the subject fallback. Mounts supply an exact key.
    const key = legacyPlacementKey || placementKeyOf({ world: normalizeWorldUrl(worldUrl), node: subject, integrity: "", attach: null });
    const legacyKey = `ue-grants:${key}`;
    let migrated = 0;
    try {
      const parsed = JSON.parse(legacyStorage.getItem(legacyKey) || "null");
      if (!isPlainObject(parsed)) return 0;
      const existing = readWorldMap(worldUrl);
      const tokens = Array.isArray(parsed.tokens) ? parsed.tokens : Object.keys(parsed);
      if (Array.isArray(parsed.tokens) && parsed.placementKey !== key) return 0;
      for (const cap of new Set(tokens)) {
        if (!isPromptedToken(cap) || isActuatorCapability(cap) || existing[recordKeyOf(placementKey, cap)]) continue;
        const rec = Array.isArray(parsed.tokens) ? parsed : parsed[cap];
        if (!rec || rec.withdrawnAt != null || !Number.isFinite(rec.expiresAt) || at >= rec.expiresAt) continue;
        const purpose = rec === parsed ? rec.purposes?.[cap] : rec.purpose ?? "";
        if (typeof purpose !== "string") continue;
        const res = setDecision({
          worldUrl, placementKey, capability: cap, purpose, decision: "share",
          extensionLabel: extensionLabel || subject, now: at, expiresAt: rec.expiresAt,
        });
        if (!res.ok) return migrated;
        migrated += 1;
      }
      // Retire even an entirely superseded row so changing Never to Ask cannot revive it.
      legacyStorage.removeItem?.(legacyKey);
    } catch { /* Legacy storage is optional. Never fall back to reading it as a grant. */ }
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
 * Accessible plain-text QD-4 sharing prompt card.
 * One sentence on the main card, two short buttons ("Not now", "Allow"), and `?` opening the detail screen.
 * Section 9 requires address-free text even when a caller requests a destination line.
 */
export function buildQdPromptCard(doc, {
  extension = "",
  extensionLabel,
  capability = "",
  purpose = "",
  items = [],
  promptMode = "first-use",
  makerNotice = false,
  isWidget = false,
  carrierSubject = "",
  signerFingerprint = "",
  onDecision,
} = {}) {
  ensureQdFocusStyles(doc);
  const cleanLabel = sanitizePromptLabel(extensionLabel);
  const normalizedItems = items.length ? items : (capability ? [{ capability, purpose }] : []);
  const primaryCap = String(capability || (normalizedItems[0] && (normalizedItems[0].capability || normalizedItems[0])) || "");
  const purposeText = sanitizePromptLabel(purpose || (normalizedItems[0] && normalizedItems[0].purpose) || "", "");
  const questionText = isWidget
    ? (promptMode === "reprompt-code-changed"
      ? `${cleanLabel} widget updated and asks before running here.`
      : (promptMode === "asks-for-more"
        ? `${cleanLabel} widget asks for one more host permission here.`
        : (primaryCap === "ue.storage.local"
          ? `${cleanLabel} widget asks to save local data through the host.`
          : (primaryCap.startsWith("ue.network.fetch:")
            ? `${cleanLabel} widget asks the host to fetch live data from one origin.`
            : `${cleanLabel} widget will know someone is here.`))))
    : (promptMode === "reprompt-code-changed"
      ? `${cleanLabel} updated and asks before running here.`
      : (promptMode === "asks-for-more"
        ? `${cleanLabel} asks to know one more thing here.`
        : `${cleanLabel} will know someone is here.`));

  const root = el(doc, "div", {
    style: "position:fixed;inset:0;background:rgba(9,13,20,0.72);display:flex;align-items:center;justify-content:center;padding:16px;z-index:10000;font:14px/1.45 system-ui,-apple-system,'Segoe UI',sans-serif;",
    attrs: {
      role: "dialog",
      "aria-modal": "true",
      "aria-label": questionText,
      tabindex: "-1",
      "data-qd-prompt-card": "true",
      ...(isWidget ? { "data-qd-widget": "true" } : {}),
      ...(extension ? { "data-ue-extension": extension } : {}),
      ...(primaryCap ? { "data-qd-capability": primaryCap } : {}),
    },
  });

  const card = el(doc, "div", {
    style: "background:#111722;color:#f3f6fc;border:1px solid rgba(255,255,255,0.18);border-radius:12px;max-width:440px;width:100%;padding:18px 20px;box-shadow:0 16px 40px rgba(0,0,0,0.52);",
  });

  const heading = el(doc, "h3", {
    style: "margin:0 0 12px 0;font-size:15px;line-height:1.4;font-weight:600;color:#f8fafc;",
    text: questionText,
    attrs: { "data-qd-question": "true" },
  });
  card.append(heading);
  if (signerFingerprint) card.append(el(doc, "div", { text: `Signer key: ${signerFingerprint}` }));
  if (makerNotice) {
    card.append(el(doc, "p", {
      style: "margin:0 0 12px 0;padding:9px 11px;border-radius:8px;background:rgba(255,209,102,0.12);border:1px solid rgba(255,209,102,0.36);font-size:12.5px;line-height:1.45;color:#fde68a;",
      text: MAKER_FETCH_NOTICE,
      attrs: { "data-qd-maker-notice": "true" },
    }));
  }

  const hasOnlyActuators = normalizedItems.length > 0 && normalizedItems.every((i) => isActuatorCapability(i.capability || i));
  let selectedPreset = "30d";
  const showAddr = false;

  const detailBox = el(doc, "div", {
    style: "margin:10px 0 14px 0;padding:12px 14px;border-radius:8px;background:#182130;border:1px solid rgba(255,255,255,0.12);font-size:12.5px;line-height:1.5;color:#d6dfec;",
    attrs: { "data-qd-detail-screen": "true", "data-shows-address": showAddr ? "true" : "false" },
  });
  detailBox.hidden = true;

  if (primaryCap) {
    detailBox.append(el(doc, "div", {
      style: "margin:0 0 6px 0;font-weight:600;color:#f8fafc;",
      text: describeCapability(primaryCap, { isWidget }),
      attrs: { "data-qd-item-summary": "true" },
    }));
  }
  if (isWidget && (primaryCap === "ue.storage.local" || primaryCap.startsWith("ue.network.fetch:"))) {
    detailBox.append(el(doc, "div", {
      style: "margin:6px 0;font-size:12px;color:#cbd5e1;",
      text: primaryCap === "ue.storage.local" ? WIDGET_STORAGE_NOTICE : WIDGET_FETCH_NOTICE,
      attrs: { "data-qd-widget-note": "true" },
    }));
  }
  if (purposeText) detailBox.append(el(doc, "div", { style: "margin:6px 0;color:#e2e8f0;", text: purposeText, attrs: { "data-qd-purpose": "true" } }));
  if (carrierSubject && signerFingerprint) {
    detailBox.append(el(doc, "div", {
      style: "margin:6px 0;font-size:12px;color:#cbd5e1;overflow-wrap:anywhere;",
      attrs: { "data-qd-signed-by": "true" },
    }, [
      doc.createTextNode("Signed by: "),
      el(doc, "span", { style: "font-family:ui-monospace,Menlo,monospace;", text: sanitizePromptLabel(carrierSubject, "Verified signer") }),
      doc.createTextNode(" key "),
      el(doc, "span", { style: "font-family:ui-monospace,Menlo,monospace;", text: signerFingerprint }),
    ]));
  } else if (signerFingerprint) {
    detailBox.append(el(doc, "div", {
      style: "margin:6px 0;font-size:12px;color:#cbd5e1;font-family:ui-monospace,Menlo,monospace;",
      text: `Signer key: ${signerFingerprint}`,
    }));
  }
  detailBox.append(el(doc, "div", {
    style: "margin:10px 0 4px 0;font-weight:600;color:#f1f5f9;",
    text: "What the maker learns if you allow",
  }));
  detailBox.append(el(doc, "ul", { style: "margin:0 0 8px 18px;padding:0;color:#cbd5e1;" }, [
    el(doc, "li", { style: "margin-bottom:2px;", text: "Someone is using this extension in this world, and when." }),
    el(doc, "li", { style: "margin-bottom:2px;", text: "Your network address (no relay is built yet)." }),
    el(doc, "li", { text: "What you click or type inside this extension, and its stored data here." }),
  ]));

  detailBox.append(el(doc, "div", {
    style: "margin:8px 0 4px 0;font-weight:600;color:#f1f5f9;",
    text: "What the maker does not learn",
  }));
  detailBox.append(el(doc, "ul", { style: "margin:0 0 12px 18px;padding:0;color:#cbd5e1;" }, [
    el(doc, "li", { style: "margin-bottom:2px;", text: "Your name, account, cookies, or any lasting identifier." }),
    el(doc, "li", { style: "margin-bottom:2px;", text: "What else you looked at, where you are standing, or your avatar." }),
    el(doc, "li", { text: "Anything from another extension." }),
  ]));

  let settled = false;
  let onDocKey = null;
  const finish = (outcome) => {
    if (settled) return;
    settled = true;
    if (onDocKey && typeof doc.removeEventListener === "function") {
      doc.removeEventListener("keydown", onDocKey, true);
    }
    root.remove();
    if (typeof onDecision === "function") onDecision(outcome);
  };

  const lastingRow = el(doc, "div", {
    style: "display:flex;flex-wrap:wrap;align-items:center;justify-content:space-between;gap:8px;padding-top:10px;border-top:1px solid rgba(255,255,255,0.12);",
  });
  if (!hasOnlyActuators) {
    const alwaysGroup = el(doc, "div", { style: "display:flex;align-items:center;gap:6px;flex-wrap:wrap;" });
    const select = el(doc, "select", {
      style: "background:#111722;color:#f3f6fc;border:1px solid rgba(255,255,255,0.24);border-radius:6px;padding:5px 8px;font-size:12px;",
      attrs: { "aria-label": "Always until", "data-qd-preset-select": "true" },
    });
    for (const [val, labelText] of [["1d", "1 day"], ["30d", "30 days"], ["1y", "1 year"]]) {
      const opt = el(doc, "option", { text: labelText, attrs: { value: val, ...(val === "30d" ? { selected: "" } : {}) } });
      opt.value = val;
      select.append(opt);
    }
    select.value = "30d";
    select.addEventListener("change", () => { selectedPreset = select.value || "30d"; });
    const alwaysBtn = el(doc, "button", {
      style: "background:#1c5a3c;color:#ffffff;border:1px solid #68d39b;border-radius:6px;padding:5px 11px;font-size:12px;font-weight:600;cursor:pointer;",
      text: "Always",
      attrs: { type: "button", "data-qd-always": "true" },
    });
    alwaysBtn.addEventListener("click", () => finish({
      allowed: true,
      persist: true,
      preset: selectedPreset,
      decision: "share",
    }));
    alwaysGroup.append(alwaysBtn, select);
    lastingRow.append(alwaysGroup);
  } else {
    lastingRow.append(el(doc, "span", {
      style: "font-size:12px;color:#aeb9cc;",
      text: "Device actions are asked every time.",
    }));
  }

  const neverBtn = el(doc, "button", {
    style: "background:transparent;color:#fca5a5;border:1px solid rgba(252,165,165,0.42);border-radius:6px;padding:5px 10px;font-size:12px;cursor:pointer;",
    text: "Never in this world",
    attrs: { type: "button", "data-qd-never": "true" },
  });
  neverBtn.addEventListener("click", () => finish({
    allowed: false,
    persist: true,
    preset: "30d",
    decision: "deny",
  }));
  lastingRow.append(neverBtn);
  detailBox.append(lastingRow);
  card.append(detailBox);

  const detailBtn = el(doc, "button", {
    style: "background:rgba(255,255,255,0.06);color:#cbd5e1;border:1px solid rgba(255,255,255,0.22);border-radius:6px;padding:6px 11px;font-size:13px;font-weight:600;cursor:pointer;",
    text: "?",
    attrs: { type: "button", "aria-label": "Details", "aria-expanded": "false", "data-qd-detail-toggle": "true" },
  });
  detailBtn.addEventListener("click", () => {
    const nextOpen = detailBox.hidden;
    detailBox.hidden = !nextOpen;
    detailBtn.setAttribute("aria-expanded", nextOpen ? "true" : "false");
    (nextOpen ? detailBox.querySelector?.("[data-qd-always]") || neverBtn : detailBtn).focus?.();
  });

  const denyBtn = el(doc, "button", {
    style: "background:rgba(255,255,255,0.07);color:#f3f6fc;border:1px solid rgba(255,255,255,0.22);border-radius:6px;padding:6px 13px;font-size:13px;cursor:pointer;",
    text: "Not now",
    attrs: { type: "button", "data-qd-not-now": "true" },
  });
  const allowBtn = el(doc, "button", {
    style: "background:#1f5c3d;color:#ffffff;border:1px solid #7ee0a8;border-radius:6px;padding:6px 15px;font-size:13px;font-weight:600;cursor:pointer;",
    text: "Allow",
    attrs: { type: "button", "data-qd-allow": "true" },
  });

  allowBtn.addEventListener("click", () => finish({
    allowed: true,
    persist: false,
    preset: "30d",
    decision: "ask",
  }));
  denyBtn.addEventListener("click", () => finish({
    allowed: false,
    persist: false,
    preset: "30d",
    decision: "ask",
  }));

  const onEscape = (ev) => {
    if (ev && ev.key === "Escape") {
      if (typeof ev.preventDefault === "function") ev.preventDefault();
      if (typeof ev.stopPropagation === "function") ev.stopPropagation();
      finish({ allowed: false, persist: false, preset: "30d", decision: "ask" });
    }
  };
  root.addEventListener("keydown", onEscape);
  onDocKey = onEscape;
  if (typeof doc.addEventListener === "function") {
    doc.addEventListener("keydown", onDocKey, true);
  }

  const actions = el(doc, "div", { style: "display:flex;justify-content:space-between;align-items:center;gap:8px;margin-top:4px;" });
  const rightBtns = el(doc, "div", { style: "display:flex;gap:8px;" }, [denyBtn, allowBtn]);
  actions.append(detailBtn, rightBtns);
  card.append(actions);
  root.append(card);

  return {
    element: root,
    questionText,
    buttons: [...DEFAULT_PROMPT_BUTTONS],
    dismiss: () => finish({ allowed: false, persist: false, preset: "30d", decision: "ask", cleared: true }),
    detailScreen: {
      showsAddress: showAddr,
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
 * Render the "Who knows" page: told makers in this visit (with what, since when, until when, Withdraw),
 * saved choices set to Always or Never (with controls to change each), recall notice, and Forget.
 */
export function buildWhoKnowsPanel(doc, {
  worldUrl = "",
  sharingStore = null,
  toldCount = null,
  activeRecords = [],
  savedChoices = null,
  onWithdrawAll = null,
  onWithdrawOne = null,
  onChangeChoice = null,
  onForgetWorld = null,
  onClose = null,
} = {}) {
  ensureQdFocusStyles(doc);
  const storedList = Array.isArray(savedChoices)
    ? savedChoices
    : (sharingStore ? sharingStore.listWorldGrants(worldUrl) : []);
  const activeCount = Number.isInteger(toldCount)
    ? toldCount
    : activeRecords.length;

  const badgeText = formatWhoKnowsBadge(activeCount);
  const panel = el(doc, "section", {
    style: "position:fixed;z-index:61;left:min(352px,max(16px,calc(100vw - 456px)));bottom:96px;background:#111722;color:#f3f6fc;border:1px solid rgba(255,255,255,0.18);border-radius:12px;padding:16px 18px;font:13px/1.45 system-ui,-apple-system,'Segoe UI',sans-serif;width:min(440px,calc(100vw - 32px));max-height:calc(100vh - 180px);overflow:auto;box-shadow:0 16px 40px rgba(0,0,0,0.5);",
    attrs: {
      role: "dialog",
      "aria-modal": "false",
      "aria-label": "Who knows",
      "data-testid": "ue-who-knows-panel",
      "data-qd-who-knows-panel": "true",
    },
  });

  const header = el(doc, "div", { style: "display:flex;justify-content:space-between;align-items:center;gap:8px;margin-bottom:10px;" });
  header.append(el(doc, "strong", {
    style: "font-size:15px;color:#f8fafc;",
    text: `Who knows: ${badgeText}`,
    attrs: { "data-qd-who-knows-badge": "true" },
  }));
  if (onClose) {
    const closeBtn = el(doc, "button", {
      style: "background:rgba(255,255,255,0.06);color:#f3f6fc;border:1px solid rgba(255,255,255,0.22);border-radius:6px;padding:3px 10px;font-size:12px;cursor:pointer;",
      text: "Close",
      attrs: { type: "button", "aria-label": "Close Who knows", "data-qd-who-knows-close": "true" },
    });
    closeBtn.addEventListener("click", () => onClose());
    header.append(closeBtn);
  }
  panel.append(header);

  const list = el(doc, "ul", { style: "list-style:none;margin:0 0 12px 0;padding:0;display:flex;flex-direction:column;gap:8px;" });
  if (!activeRecords.length) {
    list.append(el(doc, "li", {
      style: "padding:10px 12px;background:#182130;border-radius:8px;color:#aab6c8;font-size:12.5px;",
      text: "No maker has been told during this visit.",
    }));
  }
  for (const rec of activeRecords) {
    const rowKey = String(rec.key || rec.id || rec.placementKey || "");
    const caps = Array.isArray(rec.capabilities) && rec.capabilities.length
      ? rec.capabilities.map(describeCapability).join(", ")
      : "Live access";
    const sincePart = Number.isFinite(rec.since) ? `Since ${formatShortTime(rec.since)}` : "This visit";
    const untilPart = Number.isFinite(rec.until)
      ? `${rec.canWithdraw === false ? "ended" : "until"} ${formatShortDate(rec.until)} at ${formatShortTime(rec.until)}`
      : "for this visit";
    const row = el(doc, "li", {
      style: "display:flex;justify-content:space-between;align-items:center;gap:10px;padding:10px 12px;background:#182130;border:1px solid rgba(255,255,255,0.1);border-radius:8px;font-size:12.5px;",
      attrs: { "data-qd-told-extension": rowKey },
    });
    const meta = el(doc, "div", { style: "display:grid;gap:2px;min-width:0;" }, [
      el(doc, "strong", { style: "color:#f8fafc;", text: sanitizePromptLabel(rec.label || rec.extensionLabel || rec.id) }),
      el(doc, "span", { style: "color:#cbd5e1;font-size:12px;", text: caps }),
      el(doc, "span", { style: "color:#94a3b8;font-size:11.5px;", text: `${sincePart}, ${untilPart}` }),
    ]);
    const canWithdraw = rec.canWithdraw !== false;
    const stopBtn = el(doc, "button", {
      style: canWithdraw
        ? "background:#8c2334;color:#ffffff;border:1px solid rgba(255,180,190,0.35);border-radius:6px;padding:5px 10px;font-size:12px;font-weight:600;cursor:pointer;flex:none;"
        : "background:#222a36;color:#94a3b8;border:1px solid rgba(255,255,255,0.12);border-radius:6px;padding:5px 10px;font-size:12px;cursor:default;opacity:0.6;flex:none;",
      text: canWithdraw ? "Withdraw" : rec.expired ? "Expired" : "Withdrawn",
      attrs: {
        type: "button",
        ...(rowKey ? { "data-ue-withdraw": rowKey } : {}),
        "data-qd-withdraw-one": rowKey,
      },
    });
    if (!canWithdraw) stopBtn.disabled = true;
    stopBtn.addEventListener("click", () => { if (canWithdraw && onWithdrawOne) onWithdrawOne(rec); });
    row.append(meta, stopBtn);
    list.append(row);
  }
  panel.append(list);

  if (storedList.length) {
    panel.append(el(doc, "div", {
      style: "margin:8px 0 6px 0;font-size:12px;font-weight:600;color:#cbd5e1;",
      text: storedList.some(row => row.unconfirmed) ? "Choices for this world — save failed" : "Saved choices for this world",
    }));
    const savedUl = el(doc, "ul", { style: "list-style:none;margin:0 0 12px 0;padding:0;display:flex;flex-direction:column;gap:6px;" });
    for (const rec of storedList) {
      const stateLabel = rec.unconfirmed ? (rec.decision === "deny" ? "Blocked this visit" : "Save unconfirmed") : rec.decision === "share"
        ? `Always, until ${formatShortDate(rec.expiresAt)}`
        : "Never in this world";
      const row = el(doc, "li", {
        style: "display:flex;justify-content:space-between;align-items:center;gap:8px;padding:8px 10px;background:#182130;border:1px solid rgba(255,255,255,0.08);border-radius:8px;font-size:12px;",
        attrs: { "data-qd-saved-choice": `${rec.placementKey}::${rec.capability}` },
      });
      const info = el(doc, "div", { style: "display:grid;gap:2px;min-width:0;" }, [
        el(doc, "strong", { style: "color:#f1f5f9;", text: sanitizePromptLabel(rec.extensionLabel || "This extension") }),
        el(doc, "span", { style: "color:#94a3b8;", text: `${describeCapability(rec.capability)} — ${stateLabel}` }),
      ]);
      const sel = el(doc, "select", {
        style: "background:#111722;color:#f3f6fc;border:1px solid rgba(255,255,255,0.24);border-radius:6px;padding:4px 7px;font-size:11.5px;flex:none;",
        attrs: { "aria-label": `Change choice for ${sanitizePromptLabel(rec.extensionLabel)}`, "data-qd-choice-select": "true" },
      });
      const choices = isActuatorCapability(rec.capability)
        ? [["ask", "Ask every time"], ["deny", "Never in this world"]]
        : [["ask", "Ask every time"], ["share", "Always (30 days)"], ["deny", "Never in this world"]];
      for (const [val, labelText] of choices) {
        const opt = el(doc, "option", { text: labelText, attrs: { value: val, ...(val === rec.decision ? { selected: "" } : {}) } });
        opt.value = val;
        sel.append(opt);
      }
      sel.value = rec.decision;
      sel.addEventListener("change", () => {
        const nextDecision = sel.value;
        if (typeof onChangeChoice === "function") {
          if (onChangeChoice(rec, nextDecision, rec.preset || "30d")?.ok === false) sel.value = rec.decision;
        } else if (sharingStore) {
          sharingStore.setDecision({
            worldUrl,
            placementKey: rec.placementKey,
            capability: rec.capability,
            purpose: rec.purpose || "",
            decision: nextDecision,
            preset: rec.preset || "30d",
            extensionLabel: rec.extensionLabel || "",
          });
        }
      });
      row.append(info, sel);
      savedUl.append(row);
    }
    panel.append(savedUl);
  }

  panel.append(el(doc, "p", {
    style: "margin:0 0 12px 0;font-size:12px;color:#aeb9cc;",
    text: WITHDRAW_RECALL_NOTICE,
    attrs: { "data-qd-recall-notice": "true" },
  }));

  const footer = el(doc, "div", { style: "display:flex;gap:8px;justify-content:flex-end;" });
  const forgetBtn = el(doc, "button", {
    style: "background:rgba(255,255,255,0.06);color:#f3f6fc;border:1px solid rgba(255,255,255,0.22);border-radius:6px;padding:5px 11px;font-size:12px;cursor:pointer;",
    text: "Forget",
    attrs: { type: "button", "data-qd-forget-world": "true" },
  });
  forgetBtn.addEventListener("click", () => {
    if (onForgetWorld) onForgetWorld();
    else if (sharingStore) sharingStore.forgetWorld(worldUrl);
  });

  if (onWithdrawAll && activeRecords.some((r) => r.canWithdraw !== false)) {
    const withdrawAllBtn = el(doc, "button", {
      style: "background:#8c2334;color:#ffffff;border:1px solid rgba(255,180,190,0.35);border-radius:6px;padding:5px 11px;font-size:12px;font-weight:600;cursor:pointer;",
      text: "Withdraw all",
      attrs: { type: "button", "data-qd-withdraw-all": "true" },
    });
    withdrawAllBtn.addEventListener("click", () => onWithdrawAll());
    footer.append(forgetBtn, withdrawAllBtn);
  } else {
    footer.append(forgetBtn);
  }
  panel.append(footer);

  if (onClose) {
    panel.addEventListener("keydown", (ev) => {
      if (ev && ev.key === "Escape") {
        if (typeof ev.preventDefault === "function") ev.preventDefault();
        if (typeof ev.stopPropagation === "function") ev.stopPropagation();
        onClose();
      }
    });
  }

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
  WIDGET_STORAGE_NOTICE,
  WIDGET_FETCH_NOTICE,
  ensureQdFocusStyles,
  normalizeWorldUrl,
  sanitizePromptLabel,
  isActuatorCapability,
  describeCapability,
  formatWhoKnowsBadge,
  makeQdPlacementKey,
  createSharingStore,
  buildQdPromptCard,
  buildWhoKnowsPanel,
};
