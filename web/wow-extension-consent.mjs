// web/wow-extension-consent.mjs
//
// The user's consent for the tokens a world's extensions request: the Lab's own grant store, the consent dialog and
// the Extensions panel. The store and the dialog logic are kept apart from rendering; the two DOM builders at the end
// take an injected document and insert every piece of extension-supplied text (labels, file names, tokens, purposes)
// with textContent, never as markup.
//
// Grants are keyed by placement: the world file URL without query or fragment, the node id, module.integrity and
// attach (the same key the extension host gives the extension's storage, runtime/extension-host/capabilities.mjs
// placementKey). A new hash or a new attachment is a new placement, which asks again.
//
// A grant record is { placementKey, tokens, purposes, grantedAt, expiresAt, withdrawnAt }. With "Remember for this
// world" it is kept for 30 days in localStorage under GRANT_PREFIX + placementKey; otherwise it lives for this page
// session, in memory. ue.device.actuate.* is never remembered. A token is granted only when the placement key, the
// token and its purpose all match a record that is current (not expired, not withdrawn). Withdrawing writes
// withdrawnAt.

export const GRANT_PREFIX = "ue-grants:";
export const REMEMBER_MS = 30 * 24 * 60 * 60 * 1000;
export const POINTER_TOKEN = "ue.input.pointer";

const PROMPTED = new Set(["ue.input.pointer", "ue.storage.local"]);
const PROMPTED_FAMILY = /^(?:ue\.network\.fetch:https?:\/\/[^/\s]+|ue\.device\.actuate\.[a-z0-9-]+(?:\.[a-z0-9-]+)*|sensor\.[a-z0-9-]+\.[a-z0-9-]+\.[a-z0-9-]+)$/;
const NEVER_REMEMBERED = /^ue\.device\.actuate\./;

/** True for a token that needs the user's consent before any grant names it. */
export function isPromptedToken(token) {
  return typeof token === "string" && (PROMPTED.has(token) || PROMPTED_FAMILY.test(token));
}

/** The prompted tokens a declaration requests. */
export function promptedTokens(declaration) {
  const requests = declaration && Array.isArray(declaration.requests) ? declaration.requests : [];
  return requests.filter(isPromptedToken);
}

/** The purpose text a declaration gives for `token` ("" when it gives none). */
export function purposeOf(declaration, token) {
  const purposes = declaration && declaration.purposes && typeof declaration.purposes === "object" ? declaration.purposes : {};
  return typeof purposes[token] === "string" ? purposes[token] : "";
}

/** The placement key: the same form as placementKey in runtime/extension-host/capabilities.mjs. */
export function placementKeyOf({ world = "", node = "", integrity = "", attach = null } = {}) {
  return JSON.stringify([String(world).replace(/[?#].*$/s, ""), String(node), String(integrity), attach === undefined ? null : attach]);
}

const readJson = (storage, key) => {
  if (!storage) return null;
  try {
    const value = JSON.parse(storage.getItem(key) || "null");
    return value && typeof value === "object" && !Array.isArray(value) ? value : null;
  } catch {
    return null;
  }
};
const writeJson = (storage, key, value) => {
  if (!storage) return false;
  try {
    storage.setItem(key, JSON.stringify(value));
    return true;
  } catch {
    return false;
  }
};

/**
 * createGrantStore({ storage, now }) -> the grant store of one page session. `storage` has the localStorage interface
 * (remembered grants; none kept when it is null); session grants are kept in this store's memory.
 */
export function createGrantStore({ storage = null, now = () => Date.now() } = {}) {
  const session = new Map();
  const current = (record, at) => !!record && record.placementKey !== undefined && !record.withdrawnAt && (record.expiresAt === null || record.expiresAt > at);
  const records = (key) => [session.get(key), readJson(storage, GRANT_PREFIX + key)].filter(Boolean);
  const merge = (record, key, tokens, purposes, at, expiresAt) => {
    const kept = record && current(record, at) ? record : { tokens: [], purposes: {} };
    return {
      placementKey: key,
      tokens: [...new Set([...kept.tokens, ...tokens])],
      purposes: { ...kept.purposes, ...purposes },
      grantedAt: at,
      expiresAt,
      withdrawnAt: null,
    };
  };
  return {
    /** The tokens of `declaration` that a current record grants at `key`, each with its purpose unchanged. */
    granted(key, declaration, { sessionOnly = false } = {}) {
      const at = now();
      const live = (sessionOnly ? [session.get(key)] : records(key)).filter((record) => current(record, at));
      return promptedTokens(declaration).filter((token) => live.some((record) => Array.isArray(record.tokens) && record.tokens.includes(token)
        && record.purposes && record.purposes[token] === purposeOf(declaration, token)));
    },
    /** Records the user's Allow: `tokens` of `declaration` at `key`, remembered for 30 days when `remember`. */
    grant(key, declaration, tokens, { remember = false } = {}) {
      const at = now();
      const purposes = Object.fromEntries(tokens.map((token) => [token, purposeOf(declaration, token)]));
      const kept = remember ? tokens.filter((token) => !NEVER_REMEMBERED.test(token)) : [];
      const inSession = tokens.filter((token) => !kept.includes(token));
      if (kept.length) {
        const stored = readJson(storage, GRANT_PREFIX + key);
        const keptPurposes = Object.fromEntries(kept.map((token) => [token, purposes[token]]));
        if (!writeJson(storage, GRANT_PREFIX + key, merge(stored, key, kept, keptPurposes, at, at + REMEMBER_MS))) inSession.push(...kept);
      }
      if (inSession.length) {
        const sessionPurposes = Object.fromEntries(inSession.map((token) => [token, purposes[token]]));
        session.set(key, merge(session.get(key), key, inSession, sessionPurposes, at, null));
      }
      return this.granted(key, declaration);
    },
    /** Withdraws every grant at `key` at once: each record gets withdrawnAt, and the stored one is written back. */
    withdraw(key, capability) {
      const at = now();
      if (capability) {
        const held = session.get(key);
        if (held) session.set(key, { ...held, tokens: held.tokens.filter(token => token !== capability) });
        return at;
      }
      const held = session.get(key);
      if (held && !held.withdrawnAt) session.set(key, { ...held, withdrawnAt: at });
      const stored = readJson(storage, GRANT_PREFIX + key);
      if (stored && !stored.withdrawnAt) writeJson(storage, GRANT_PREFIX + key, { ...stored, withdrawnAt: at });
      else if (!stored && held) writeJson(storage, GRANT_PREFIX + key, { ...held, withdrawnAt: at });
      return at;
    },
    // Forget also covers grants which have not yet migrated on first selection.
    forgetWorld(worldUrl) {
      const prefix = JSON.stringify([String(worldUrl).replace(/[?#].*$/s, "")]).slice(0, -1) + ",";
      for (const key of session.keys()) if (key.startsWith(prefix)) session.delete(key);
      if (!storage) return true;
      try {
        const keys = typeof storage.keys === "function" ? [...storage.keys()]
          : Array.from({ length: storage.length }, (_, i) => storage.key(i));
        for (const key of keys) {
          if (!key?.startsWith(GRANT_PREFIX + prefix)) continue;
          storage.removeItem(key);
          if (storage.getItem(key) != null) return false;
        }
        return true;
      } catch { return false; }
    },
    /** The records at `key`: { session, stored }. */
    records: (key) => ({ session: session.get(key) || null, stored: readJson(storage, GRANT_PREFIX + key) }),
  };
}

export function isActuatorCapability(capability) {
  return typeof capability === "string" && NEVER_REMEMBERED.test(capability);
}

/**
 * Turn a capability token into plain English with zero addresses, origins, or raw token syntax.
 */
export function describeCapability(capability, { isWidget = false } = {}) {
  const cap = String(capability || "");
  if (cap.startsWith("ue.code.maker") || cap === "maker-code") return isWidget ? "Load this interactive widget's code from its maker" : "Load code from its maker";
  if (cap.startsWith("ue.network.fetch:")) return isWidget ? "Fetch live data through the host for this interactive widget" : "Fetch live data";
  if (cap === "ue.storage.local") return isWidget ? "Save this interactive widget's data locally through the host" : "Save data on this device";
  if (cap === "ue.input.pointer") return "React to clicks on its object";
  if (isActuatorCapability(cap)) return "Use a device action (asked every time)";
  if (cap.startsWith("sensor.")) return "Read sensor data";
  return "Use a requested feature";
}

// ---- Rendering (DOM, injected document; text only through textContent) ----

const STYLE = {
  surface: "background:var(--osl-glass-bg, rgba(14,18,28,0.96));color:var(--ink, #f4f6fb);border:1px solid var(--line, rgba(255,255,255,0.18));"
    + "border-radius:10px;box-shadow:0 12px 40px rgba(0,0,0,0.45);font:13px/1.45 system-ui,-apple-system,'Segoe UI',sans-serif;",
  dim: "color:var(--ink-dim, #aab3c5);",
  mono: "font:12px/1.4 ui-monospace,Menlo,monospace;overflow-wrap:anywhere;",
  button: "border:1px solid var(--line, rgba(255,255,255,0.25));border-radius:6px;padding:6px 12px;font:inherit;cursor:pointer;"
    + "background:rgba(255,255,255,0.06);color:inherit;",
  primary: "border:1px solid #7ee0a8;border-radius:6px;padding:6px 12px;font:inherit;cursor:pointer;background:#1f5c3d;color:#ffffff;",
};

function el(doc, tag, { style = "", text = null, attrs = {} } = {}, children = []) {
  const node = doc.createElement(tag);
  if (style) node.setAttribute("style", style);
  for (const [name, value] of Object.entries(attrs)) node.setAttribute(name, String(value));
  if (text !== null) node.textContent = String(text);
  for (const child of children) if (child) node.append(child);
  return node;
}

// Strip addresses before truncating or displaying untrusted text, including bare hosts and IP literals.
const ADDRESS = /(?:[a-z][a-z\d+.-]*:)?\/\/\S+|\[[a-f\d:]+\](?::\d+)?|(?<![\p{L}\p{M}\p{N}-])(?:localhost|(?:\d{1,3}\.){3}\d{1,3}|(?:[\p{L}\p{M}\p{N}-]+[.。．｡])+\p{L}[\p{L}\p{M}\p{N}-]*)(?::\d+)?(?:[/?#]\S*)?/giu;
// Match compressed and full IPv6 literals, without consuming clock times.
const IPV6 = /(?<![a-f\d:])(?:(?:[a-f\d]{1,4}:){7}[a-f\d]{1,4}|(?:[a-f\d]{1,4}:){6}(?:\d{1,3}\.){3}\d{1,3}|(?:[a-f\d]{1,4}:)*[a-f\d]{0,4}::[a-f\d:.]*)(?:%[\w.-]+)?/gi;
export function sanitizePromptLabel(value, fallback = "This extension") {
  return String(value || "").replace(IPV6, "").replace(ADDRESS, "").replace(/\s+/g, " ").trim() || fallback;
}

/** The module's file name from its URL (a data: URL shows as "inline module"). */
export function moduleFileName(url) {
  const text = String(url || "");
  if (/^data:/i.test(text)) return "inline module";
  try {
    const path = new URL(text, "http://local.invalid/").pathname;
    return decodeURIComponent(path.split("/").pop() || text);
  } catch {
    return text.split(/[/?#]/).filter(Boolean).pop() || text;
  }
}
const hashPrefix = (integrity) => `${String(integrity || "").slice(0, 19)}…`;
// The glance list (web/wow-extension-glance.mjs) is drawn with the same look and the same text-only element builder.
export { STYLE as PANEL_STYLE, el as panelElement };

/**
 * buildConsentDialog(doc, request) -> { element, result } where request is { extension (label#index), label,
 * moduleUrl, integrity, tokens, purposes, carrier? } (carrier { subject, fingerprint } for an extension from a signed
 * carrier manifest; the fingerprint is the adapter's keyFingerprint of the signer's key, the first 16 hexadecimal
 * characters of the SHA-256 of its SPKI DER bytes in groups of four) and result resolves { allowed: [...tokens], remember } when the user
 * answers. Deny, the close button and Escape all answer with nothing allowed.
 */
export function buildConsentDialog(doc, { extension, label, moduleUrl, integrity, tokens, purposes = {}, carrier = null, isWidget = false }) {
  let answer;
  const result = new Promise((resolve) => { answer = resolve; });
  const element = el(doc, "section", {
    style: `position:fixed;z-index:60;top:72px;left:50%;transform:translateX(-50%);width:min(520px,calc(100vw - 32px));padding:16px 18px;${STYLE.surface}`,
    attrs: {
      role: "dialog", "aria-modal": "true",
      "aria-label": isWidget ? "Interactive widget permission" : "Extension permission",
      "data-testid": "ue-consent-dialog", "data-ue-extension": extension,
      ...(isWidget ? { "data-ue-widget": "true" } : {}),
    },
  });
  const close = el(doc, "button", { style: `position:absolute;top:8px;right:8px;${STYLE.button}padding:2px 8px;`, text: "×", attrs: { type: "button", "aria-label": "Close (deny)", "data-ue-action": "close" } });
  const heading = el(doc, "h2", { style: "margin:0 0 6px;font-size:15px;", text: isWidget ? "An interactive widget in this world asks for host-proxied permission" : "An extension in this world asks for permission" });
  const where = el(doc, "div", { style: STYLE.dim }, [
    el(doc, "div", {}, [doc.createTextNode("World node: "), el(doc, "strong", { text: sanitizePromptLabel(label), attrs: { "data-ue-field": "label" } })]),
    el(doc, "div", {}, [doc.createTextNode("Module: "), el(doc, "span", { style: STYLE.mono, text: sanitizePromptLabel(moduleFileName(moduleUrl), "Extension module"), attrs: { "data-ue-field": "module" } }),
      doc.createTextNode(" "), el(doc, "span", { style: STYLE.mono, text: hashPrefix(integrity), attrs: { "data-ue-field": "hash" } })]),
    isWidget ? el(doc, "div", { style: "margin-top:4px;font-size:12px;", text: "Interactive widget (offline isolated frame; allowed storage or origin requests go only through the host).", attrs: { "data-ue-widget-note": "true" } }) : null,
    carrier ? el(doc, "div", {}, [doc.createTextNode("Signed by: "), el(doc, "span", { style: STYLE.mono, text: sanitizePromptLabel(carrier.subject, "Verified signer"), attrs: { "data-ue-field": "carrier-subject" } }),
      doc.createTextNode(" key "), el(doc, "span", { style: STYLE.mono, text: carrier.fingerprint, attrs: { "data-ue-field": "carrier-key" } })]) : null,
  ]);
  const widgetHint = (token) => {
    if (!isWidget) return "";
    if (token === "ue.storage.local") return "Host-managed local storage for this widget (isolated per placement, 256 KiB max).";
    if (token.startsWith("ue.network.fetch:")) return "Host-proxied fetch to one allowed origin (widget frame stays offline).";
    return "";
  };
  const list = el(doc, "ul", { style: "list-style:none;margin:12px 0;padding:0;display:grid;gap:8px;" });
  for (const token of tokens) {
    const choice = el(doc, "input", { attrs: { type: "checkbox", "data-ue-token-choice": token } });
    choice.checked = true;
    const purpose = typeof purposes[token] === "string" && purposes[token] ? purposes[token] : "";
    const hint = widgetHint(token);
    const row = el(doc, "li", { attrs: { "data-ue-token": token } }, [
      el(doc, "label", { style: "display:grid;grid-template-columns:auto 1fr;gap:4px 8px;align-items:start;cursor:pointer;" }, [
        choice,
        el(doc, "span", { style: STYLE.mono, text: describeCapability(token), attrs: { class: "ue-consent-token" } }),
        el(doc, "span", {}),
        el(doc, "span", { style: purpose ? "" : STYLE.dim, text: sanitizePromptLabel(purpose, "No purpose given."), attrs: { class: "ue-consent-purpose" } }),
        ...(hint ? [el(doc, "span", {}), el(doc, "span", { style: `font-size:12px;${STYLE.dim}`, text: hint, attrs: { "data-ue-widget-token-hint": token } })] : []),
      ]),
    ]);
    list.append(row);
  }
  const remember = el(doc, "input", { attrs: { type: "checkbox", "data-ue-remember": "" } });
  const actuate = tokens.some((token) => NEVER_REMEMBERED.test(token));
  const rememberRow = el(doc, "label", { style: `display:flex;gap:8px;align-items:center;${STYLE.dim}` }, [
    remember, doc.createTextNode(actuate ? "Remember for this world (30 days; device actions are never remembered)" : "Remember for this world (30 days)"),
  ]);
  const deny = el(doc, "button", { style: STYLE.button, text: "Deny", attrs: { type: "button", "data-ue-action": "deny" } });
  const allow = el(doc, "button", { style: STYLE.primary, text: "Allow selected", attrs: { type: "button", "data-ue-action": "allow" } });
  const actions = el(doc, "div", { style: "display:flex;gap:8px;justify-content:flex-end;margin-top:12px;" }, [deny, allow]);
  element.append(close, heading, where, list, rememberRow, actions);

  const finish = (allowed) => {
    if (!answer) return;
    const done = answer;
    answer = null;
    element.removeEventListener("keydown", onKey);
    element.remove();
    done({ allowed, remember: allowed.length ? remember.checked : false });
  };
  const onKey = (event) => { if (event.key === "Escape") finish([]); };
  element.addEventListener("keydown", onKey);
  close.addEventListener("click", () => finish([]));
  deny.addEventListener("click", () => finish([]));
  allow.addEventListener("click", () => finish([...list.querySelectorAll("input[data-ue-token-choice]")].filter((box) => box.checked).map((box) => box.getAttribute("data-ue-token-choice"))));
  return { element, result, dismiss: () => finish([]) };
}

/**
 * createConsentQueue(doc, { buildDialog }?) -> { ask(request) -> Promise<answer>, clear() }. Shows one dialog at a
 * time, in the order asked. When `buildDialog(doc, request, onDecision)` is given (QD-4 first-use prompt card), each
 * dialog resolves via `onDecision` and removes itself cleanly on `clear()`.
 */
export function createConsentQueue(doc, { buildDialog = null } = {}) {
  const waiting = [];
  let open = null;
  const next = () => {
    if (open || !waiting.length) return;
    const item = waiting.shift();
    let settled = false;
    const done = (answer) => {
      if (settled) return;
      settled = true;
      open = null;
      item.resolve(answer);
      next();
    };
    const dialog = typeof buildDialog === "function"
      ? buildDialog(doc, item.request, done)
      : (() => {
          const built = buildConsentDialog(doc, item.request);
          built.result.then(done);
          return built;
        })();
    open = dialog;
    (doc.body || doc.documentElement).append(dialog.element);
    const focus = dialog.element.querySelector('[data-qd-allow="true"]') || dialog.element.querySelector('[data-ue-action="allow"]');
    if (focus && typeof focus.focus === "function") focus.focus();
  };
  return {
    ask(request) {
      return new Promise((resolve) => {
        waiting.push({ request, resolve });
        next();
      });
    },
    clear() {
      const fallback = typeof buildDialog === "function"
        ? { allowed: false, persist: false, decision: "ask", preset: "30d", cleared: true }
        : { allowed: [], remember: false, cleared: true };
      for (const item of waiting.splice(0)) item.resolve(fallback);
      if (open && typeof open.dismiss === "function") open.dismiss();
    },
  };
}

/**
 * renderExtensionsPanel({ document, mounted, onClose, focus }) -> { element, refresh(), close(), focus(key) }: the
 * Extensions panel of one mount pass. Each extension is listed with its state (not started, starting, running, refused,
 * failed, ended), who signed it (for a carrier extension), its granted tokens, where its code came from once it is
 * started ("code from this place" or "code from its maker"), a "slow" line with the count of its calls over the event
 * budget (when it has any), the reasons its panel documents were refused (when any were) and a Withdraw button, which
 * calls mounted.withdraw(record) and takes effect at once. `focus` (an extension's "label#index", as the panel's
 * question mark gives it) marks that extension's row and scrolls it into view.
 */
export function renderExtensionsPanel({ document: doc, mounted, onClose = null, focus = null }) {
  const element = el(doc, "section", {
    style: `position:fixed;z-index:59;top:72px;right:16px;width:min(440px,calc(100vw - 32px));max-height:calc(100vh - 96px);overflow:auto;padding:14px 16px;${STYLE.surface}`,
    attrs: { role: "dialog", "aria-modal": "false", "aria-label": "Extensions", "data-testid": "ue-extensions-panel" },
  });
  const closeButton = el(doc, "button", { style: `position:absolute;top:8px;right:8px;${STYLE.button}padding:2px 8px;`, text: "×", attrs: { type: "button", "aria-label": "Close the Extensions panel" } });
  const heading = el(doc, "h2", { style: "margin:0 0 10px;font-size:15px;", text: "Extensions" });
  const list = el(doc, "ul", { style: "list-style:none;margin:0;padding:0;display:grid;gap:10px;" });
  element.append(closeButton, heading, list);
  let unsubscribe = null;
  let focused = focus;

  function refresh() {
    list.replaceChildren();
    const records = mounted && Array.isArray(mounted.records) ? mounted.records : [];
    if (!records.length) list.append(el(doc, "li", { style: STYLE.dim, text: "This world carries no extensions." }));
    for (const record of records) {
      const state = mounted.stateOf(record);
      const prompted = mounted.promptedGrant(record);
      const tokens = record.grant || [];
      const key = record.liveKey ?? `${record.label}#${record.index}`;
      const rowStyle = `border-top:1px solid var(--line, rgba(255,255,255,0.12));padding-top:8px;${key === focused ? "outline:2px solid #7ee0a8;outline-offset:4px;border-radius:4px;" : ""}`;
      const row = el(doc, "li", { style: rowStyle, attrs: { "data-ue-extension": key, ...(key === focused ? { "data-ue-focused": "" } : {}) } }, [
        el(doc, "div", { style: "display:flex;gap:8px;align-items:baseline;justify-content:space-between;" }, [
          el(doc, "strong", { text: sanitizePromptLabel(record.label) }),
          el(doc, "span", { style: `${STYLE.mono}${state === "running" ? "color:#7ee0a8;" : "color:#ffb48a;"}`, text: state, attrs: { "data-ue-state": "" } }),
        ]),
        el(doc, "div", { style: `${STYLE.mono}${STYLE.dim}`, text: sanitizePromptLabel(moduleFileName(record.module_url || record.declaration?.module?.url), "Extension module") }),
        el(doc, "div", { style: STYLE.mono, text: tokens.length ? tokens.map(describeCapability).join(", ") : "no tokens granted", attrs: { class: "ue-extension-tokens" } }),
      ]);
      // Who signed a carrier extension: the carrier subject, as plain text.
      if (record.carrier && record.carrier.subject) {
        row.append(el(doc, "div", { style: `${STYLE.mono}${STYLE.dim}`, text: `signed by ${sanitizePromptLabel(record.carrier.subject, "Verified signer")} ${record.carrier.fingerprint || ""}`, attrs: { "data-ue-signed-by": "" } }));
      }
      // Where a started extension's code came from: the place's store, or its maker's address. Plain text, no address.
      if (record.codeSource === "place" || record.codeSource === "maker") {
        row.append(el(doc, "div", { style: `${STYLE.mono}${STYLE.dim}`, text: record.codeSource === "place" ? "code from this place" : "code from its maker", attrs: { "data-ue-code-source": record.codeSource } }));
      }
      // A carrier the place's withdrawn list does not name (or a world with no list) runs; the user is told, as plain text.
      if (record.carrier && record.carrier.revocationStatus === "unchecked") {
        row.append(el(doc, "div", { style: `${STYLE.mono}${STYLE.dim}`, text: "status not checked", attrs: { "data-ue-revocation": "unchecked" } }));
      }
      // An extension with calls over its event budget runs on; the user is told how many, as plain text.
      if (record.extension && record.extension.overruns > 0) {
        const overruns = record.extension.overruns;
        row.append(el(doc, "div", { style: `${STYLE.mono}color:#ffb48a;`, text: `slow: ${overruns} ${overruns === 1 ? "call" : "calls"} over the time budget`, attrs: { "data-ue-slow": String(overruns) } }));
      }
      // The panel documents the host refused, each with its reason, as plain text.
      const panelLog = mounted.panels && typeof mounted.panels.logOf === "function" ? mounted.panels.logOf(key) : [];
      for (const line of panelLog) row.append(el(doc, "div", { style: `${STYLE.mono}color:#ffb48a;`, text: sanitizePromptLabel(line, "Panel refused"), attrs: { "data-ue-panel-log": "" } }));
      // Only answers already given can be reconsidered. Review opens the original question.
      for (const token of record.refusedItems || []) {
        const purpose = sanitizePromptLabel(purposeOf(record.validation.effective, token), "");
        const review = el(doc, "button", {
          style: `${STYLE.button}margin:6px 6px 0 0;`,
          text: `Review — ${describeCapability(token)}${purpose ? " — " + purpose : ""}`,
          attrs: { type: "button", "data-qd-panel-change": `${key}::${token}` },
        });
        review.addEventListener("click", () => { void mounted.allowForVisit(record, token); });
        row.append(review);
      }
      const withdraw = el(doc, "button", { style: `${STYLE.button}margin-top:6px;`, text: "Withdraw", attrs: { type: "button", "data-ue-withdraw": key } });
      if (!prompted.length && !record.codeActive) {
        withdraw.disabled = true;
        withdraw.setAttribute("style", `${STYLE.button}margin-top:6px;opacity:0.45;cursor:default;`);
        withdraw.title = "No permission the user gave to withdraw";
      }
      withdraw.addEventListener("click", () => {
        mounted.withdraw(record);
        refresh();
      });
      row.append(withdraw);
      list.append(row);
      if (key === focused && typeof row.scrollIntoView === "function") row.scrollIntoView({ block: "nearest" });
    }
  }
  function close() {
    if (unsubscribe) unsubscribe();
    unsubscribe = null;
    element.remove();
    if (typeof onClose === "function") onClose();
  }
  closeButton.addEventListener("click", close);
  if (mounted && typeof mounted.subscribe === "function") unsubscribe = mounted.subscribe(refresh);
  refresh();
  return {
    element, refresh, close,
    focus(key) {
      focused = key;
      refresh();
    },
  };
}

export default { GRANT_PREFIX, REMEMBER_MS, createGrantStore, createConsentQueue, buildConsentDialog, renderExtensionsPanel, placementKeyOf, isPromptedToken };
