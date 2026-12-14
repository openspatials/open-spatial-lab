// web/wow-extension-panel.mjs
//
// Extension panels on the page: the card (320 x 200) and the full panel (640 x 480) an extension describes in the safe
// HTML and CSS subset (web/wow-extension-panel-profile.mjs) through ui.panel-set, drawn in the Interface, inside a host
// frame. The glance stays as it is (web/wow-extension-glance.mjs); it is signed data, not a document.
//
// Two parts:
//   - createPanelBoard(): the panels of a page, PURE of the DOM. Each started extension is one entry, with the
//     attachment that owns it. A panel-set from the extension (the host's `panel` hook) is filtered at once; a refused
//     document is not kept and its reason is logged on the entry (the Extensions panel shows it). One panel shows at a
//     time: the card of the extension the visitor selected, or, after a click inside that card, its full panel. A full
//     document sent before any click is kept and not shown. Events from the panel's controls go to the owning
//     attachment only, as Notify { type: "panel", attachment, size, id, event: "click" | "change", value? }.
//   - renderPanelHost(): the host frame around the panel, outside the document's reach: the extension's label, a back
//     control (full to card), for a Declare widget an open control (card to full, DW-07), a question mark (the Extensions panel at that extension) and a close control. The
//     panel itself is built from the filter's description inside a frame with no scripts (sandbox="allow-same-origin",
//     no allow-scripts) whose content policy loads nothing but data: images and inline styles. Text is set as text and
//     styles property by property through the style object. The host listens for clicks from outside the frame: the
//     frame takes no pointer input, and the host finds the control under a click and acts for it (a button or an
//     input of type button sends click; a checkbox toggles and a range takes the value under the click, each sending
//     change; the one text field takes focus and sends change once it loses it). The keyboard and assistive tools
//     reach the same controls through the host's proxies (renderPanelHost). The host lays the panel out by the size
//     rule of the profile and scrolls it. No hover, focus, scroll or time-in-view event reaches the extension.
// The card on a surface in the world (web/wow-extension-world-panel.mjs) reads the same board (cardOf), builds the same
// filtered description with buildPanel and finds the control under a point with the same hit test (controlAt).
import { filterPanelDocument } from "./wow-extension-panel-filter.mjs";
import { PANEL_FRAME_POLICY, PANEL_MAX_HEIGHTS, PANEL_MIN_SCALE, PANEL_RML_SIZE, PANEL_SIZES } from "./wow-extension-panel-profile.mjs";
import { GLANCE_OPENS_EVENT } from "./wow-extension-glance.mjs";
import { isRml, rmlToPanelDocument } from "./wow-extension-rml.mjs";
import { panelElement as el } from "./wow-extension-consent.mjs";
import { declareFramesOf } from "./wow-extension-declare.mjs";
import { ensureRubberCanvasStyles } from "./wow-extension-rubber-canvas.mjs";

/** How many log lines an entry keeps. */
const KEPT_LOG = 20;

/** The filter of one page: RML is turned into a panel document first, then every document is filtered. An RML
 * document's parts say so (`rml: true`): the host shows it at PANEL_RML_SIZE. */
export function createPanelFilter(win) {
  return (text) => {
    if (!isRml(text)) return filterPanelDocument(text, win);
    const result = filterPanelDocument(rmlToPanelDocument(text), win);
    return result.ok ? { ...result, parts: { ...result.parts, rml: true } } : result;
  };
}

/**
 * createPanelBoard({ filter }) -> the panels of one page. `filter(text)` -> { ok, parts | reason } (createPanelFilter);
 * without one every document is refused.
 *   add(key, { label, extension, attachment })   an extension that may send panels; again to set its extension
 *   receive(key, event)                          the host's panel hook: { kind: "panel-set", size, document } or
 *                                                { kind: "panel-close", size }
 *   select(key)  the visitor selected this extension   click(key)  a click inside its card   back(key)   dismiss()
 *   current() -> { key, label, size, parts, hasFull } | null    send(key, { size, id, event, value }) -> true when delivered
 *   logOf(key) -> [line]    remove(key)    clear()    subscribe(listener) -> unsubscribe
 */
export function createPanelBoard({ filter = null } = {}) {
  const entries = new Map();
  const listeners = new Set();
  let selected = null;
  const changed = () => { for (const listener of [...listeners]) { try { listener(); } catch {} } };
  const entryOf = (key) => {
    if (!entries.has(key)) entries.set(key, { key, label: String(key), extension: null, attachment: null, panels: {}, refused: {}, sets: 0, log: [], view: "card", unlocked: false });
    return entries.get(key);
  };
  const note = (entry, line) => {
    entry.log.push(line);
    if (entry.log.length > KEPT_LOG) entry.log.shift();
  };

  return {
    add(key, { label, extension = null, attachment = null } = {}) {
      const entry = entryOf(key);
      if (label !== undefined) entry.label = String(label);
      entry.extension = extension;
      entry.attachment = attachment;
      changed();
    },
    receive(key, event) {
      if (!event || !Object.hasOwn(PANEL_SIZES, event.size)) return;
      const entry = entryOf(key);
      if (event.kind === "panel-close") {
        delete entry.panels[event.size];
        delete entry.refused[event.size];
        if (event.size === "full") entry.view = "card";
      } else if (event.kind === "panel-set" && event.declare) {
        // A Declare widget (web/wow-extension-declare.mjs): no document to filter; it runs in its own sandboxed frame.
        entry.sets += 1;
        entry.panels[event.size] = { parts: { declare: event.declare } };
        delete entry.refused[event.size];
      } else if (event.kind === "panel-set") {
        const result = typeof filter === "function" ? filter(event.document) : { ok: false, reason: "this page has no panel filter" };
        entry.sets += 1;
        if (result.ok) {
          entry.panels[event.size] = { parts: result.parts };
          delete entry.refused[event.size];
          if (event.size === "full" && entry.unlocked) entry.view = "full";
        } else {
          delete entry.panels[event.size];
          entry.refused[event.size] = result.reason;
          note(entry, `${event.size} panel refused: ${result.reason}`);
        }
      } else return;
      changed();
    },
    select(key) {
      selected = key;
      entryOf(key);
      changed();
    },
    click(key) {
      const entry = entries.get(key);
      if (!entry || entry.view === "full") return;
      entry.unlocked = true;
      if (entry.panels.full) entry.view = "full";
      changed();
    },
    back(key) {
      const entry = entries.get(key);
      if (!entry) return;
      entry.view = "card";
      entry.unlocked = false;
      changed();
    },
    dismiss() {
      selected = null;
      changed();
    },
    current() {
      const entry = selected === null ? null : entries.get(selected);
      if (!entry) return null;
      const size = entry.view === "full" && entry.panels.full ? "full" : entry.panels.card ? "card" : null;
      return size ? { key: entry.key, label: entry.label, size, parts: entry.panels[size].parts, hasFull: !!entry.panels.full } : null;
    },
    /**
     * The card of one extension, for a surface in the world: { key, label, parts, refused, sets, view, hasFull } or null.
     * `parts` is the filtered card (null when none was accepted), `refused` the reason the last card was refused (null
     * when it was not) and `sets` counts the panel-sets the entry has taken, so a reader paints once for each. `view` is
     * the size shown ("card" or "full") and `hasFull` whether a full panel is held: a Declare widget's card in the world
     * follows the size (DW-07).
     */
    cardOf(key) {
      const entry = entries.get(key);
      if (!entry) return null;
      return { key: entry.key, label: entry.label, parts: entry.panels.card ? entry.panels.card.parts : null, refused: entry.refused.card || null, sets: entry.sets,
        view: entry.view === "full" && entry.panels.full ? "full" : "card", hasFull: !!entry.panels.full };
    },
    send(key, { size, id, event, value }) {
      const entry = entries.get(key);
      if (!entry) return false;
      const targets = [entry];
      let sent = false;
      for (const target of targets) {
        if (!target.extension || typeof target.extension.notify !== "function" || target.attachment === null) continue;
        void target.extension.notify(target.attachment, { type: "panel", attachment: target.attachment, size, id, event, ...(value === undefined ? {} : { value }) });
        sent = true;
      }
      return sent;
    },
    logOf: (key) => (entries.has(key) ? [...entries.get(key).log] : []),
    get selected() { return selected; },
    remove(key) {
      entries.delete(key);
      if (selected === key) selected = null;
      changed();
    },
    clear() {
      entries.clear();
      selected = null;
      changed();
    },
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
}

// ---- The host frame (DOM, injected document) ----

export const FRAME_BASE = "html{margin:0;padding:0;height:100%;overflow:hidden;}"
  + "body{margin:0;padding:0;min-height:100%;font:14px/1.4 'SF Pro Text',-apple-system,BlinkMacSystemFont,Inter,system-ui,sans-serif;color:#f4f7fc;background:rgba(14,18,28,0.96);box-sizing:border-box;}";
export const FRAME_DOCUMENT = `<!doctype html><html><head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="${PANEL_FRAME_POLICY}"><style>${FRAME_BASE}</style></head><body></body></html>`;
/** The standard clip method: in Tab order and in the accessibility data, not on screen. */
const VISUALLY_HIDDEN = "position:absolute;width:1px;height:1px;margin:-1px;padding:0;border:0;overflow:hidden;clip:rect(0 0 0 0);clip-path:inset(50%);white-space:nowrap;";
/** The focus mark: a ring of the host's over the panel control's own box (contrast above 3 to 1 on the panel). */
const RING_STYLE = "position:absolute;display:none;pointer-events:none;box-sizing:border-box;border-radius:4px;outline:2px solid #ffd166;outline-offset:2px;";
const MARK_STYLE = "position:absolute;display:none;border-radius:3px;background:rgba(233,238,246,0.55);touch-action:none;cursor:grab;";
/** Scroll steps in screen pixels: an arrow key, and a page key as a share of the visible height. */
const ARROW_STEP = 40;
const PAGE_SHARE = 0.9;
/** The names a host proxy takes when its panel control has none. */
const FALLBACK_NAMES = Object.freeze({ button: "Button", checkbox: "Checkbox", range: "Slider", text: "Text" });

/** Builds the filter's description into `target` ({ doc, root, head }): a style block set rule by rule, then the tree. */
export function buildPanel(target, parts) {
  const { doc, root, head } = target;
  const style = doc.createElement("style");
  style.setAttribute("data-ue-panel-style", "");
  head.append(style);
  const sheet = style.sheet;
  for (const rule of parts.rules) {
    if (!sheet) break;
    const index = sheet.insertRule(`${rule.selector} {}`, sheet.cssRules.length);
    for (const [name, value, priority] of rule.declarations) sheet.cssRules[index].style.setProperty(name, value, priority);
  }
  const make = (node) => {
    if (Object.hasOwn(node, "text")) return doc.createTextNode(node.text);
    const element = doc.createElement(node.tag);
    for (const [name, value] of node.attrs) element.setAttribute(name, value);
    for (const [name, value, priority] of node.style) element.style.setProperty(name, value, priority);
    for (const child of node.children) element.append(make(child));
    return element;
  };
  for (const node of parts.tree) root.append(make(node));
}

/** The kind of a panel control: button, checkbox, range or text. */
export function kindOf(control) {
  if (control.localName === "button") return "button";
  const type = (control.getAttribute("type") || "text").toLowerCase();
  return type === "button" ? "button" : type === "checkbox" || type === "range" ? type : "text";
}
/**
 * The hit test of a panel: the control under the point (x, y) of a laid-out panel document, in its own pixels, or null.
 * A label stands for its control. The page panel and the card in the world use this one test.
 */
export function controlAt(frameDoc, x, y) {
  const hit = frameDoc ? frameDoc.elementFromPoint(x, y) : null;
  const control = hit && typeof hit.closest === "function" ? hit.closest("button, input, label") : null;
  return control && control.localName === "label" ? control.control || null : control;
}
const words = (text) => String(text || "").replace(/\s+/g, " ").trim();
/** A proxy's accessible name: the control's text, its aria-label or its label's text; else the kind's own word. */
function nameOf(control, kind) {
  const text = kind === "button" ? words(control.localName === "button" ? control.textContent : control.getAttribute("value")) : "";
  const labels = control.labels ? [...control.labels].map((label) => words(label.textContent)).filter(Boolean).join(" ") : "";
  return text || words(control.getAttribute("aria-label")) || labels || FALLBACK_NAMES[kind];
}

/**
 * renderPanelHost({ document, board, onHelp }) -> { element, refresh(), shown(), dispose() }: the one panel of a page
 * in its host frame, following the board. `onHelp(key)` opens the Extensions panel at that extension. shown() -> the
 * panel on screen { key, size } or null; ready() resolves once the frame shows what the board holds; view() -> the
 * size rule's outcome { width, height, scale, top, left, maxTop, maxLeft } (screen pixels, scroll in document pixels).
 *
 * Keyboard and assistive tools: for each control of the shown panel the host keeps one real control of its own (a
 * proxy) in document order, visually hidden and focusable, named from the control. Tab goes through the proxies, then
 * back, the question mark and close, then on to the page; the panel never traps focus. A proxy acts through the same
 * code as a click: a button sends click (Enter or Space), Space toggles a checkbox and sends change, Left, Right, Up,
 * Down, Home and End move a range by its step and send change, and the text field takes typing and sends change once
 * it loses focus. Focus sends nothing. While a proxy has focus the host draws a ring over the control's box and brings
 * it into view. Escape closes the panel and returns focus to the glance that opened it; a glance opened by keyboard
 * moves focus to the panel's first control (or to close). The proxies are rebuilt on every panel-set; focus stays on a
 * control whose id still exists.
 */
export function renderPanelHost({ document: doc, board, onHelp = null }) {
  ensureRubberCanvasStyles(doc);
  const element = el(doc, "section", {
    style: "position:fixed;z-index:59;right:16px;bottom:96px;display:none;",
    attrs: { class: "rc-glass-surface rc-panel-host", role: "region", "aria-label": "Extension panel", "data-testid": "ue-panel-host", "data-rc-level": "step" },
  });
  const handle = el(doc, "div", { attrs: { class: "rc-panel-handle", "aria-hidden": "true" } }, [
    el(doc, "span", { attrs: { class: "rc-panel-handle-bar" } }),
  ]);
  const label = el(doc, "span", { style: "font-weight:600;flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;", attrs: { class: "rc-panel-label", "data-testid": "ue-panel-label" } });
  const button = (text, action, aria, primary = false) => el(doc, "button", {
    text,
    attrs: { class: primary ? "rc-host-btn rc-host-btn-pri" : "rc-host-btn", type: "button", "data-ue-panel-action": action, "aria-label": aria },
  });
  const back = button("Back", "back", "Back to the card");
  // A Declare widget takes its own clicks inside its frame, so the host gives it an open control for its full panel.
  const open = button("Open", "open", "Open the full panel", true);
  open.style.display = "none";
  const help = button("?", "help", "About this extension");
  const close = button("×", "close", "Close the panel");
  const proxyBox = el(doc, "div", { style: VISUALLY_HIDDEN, attrs: { "data-testid": "ue-panel-proxies" } });
  const header = el(doc, "div", { attrs: { class: "rc-panel-header" } }, [label, open, back, help, close]);
  const box = el(doc, "div", { style: "position:relative;overflow:hidden;border-radius:16px;touch-action:none;box-shadow:inset 0 0 0 1px rgba(255,255,255,0.12);", attrs: { "data-testid": "ue-panel-box" } });
  const frame = doc.createElement("iframe");
  frame.setAttribute("sandbox", "allow-same-origin");
  frame.setAttribute("title", "Extension panel");
  frame.setAttribute("data-testid", "ue-panel-frame");
  // The frame's own controls are out of Tab order and out of the accessibility data: the proxies stand for them.
  frame.setAttribute("tabindex", "-1");
  frame.setAttribute("aria-hidden", "true");
  frame.setAttribute("style", "display:block;border:0;border-radius:16px;pointer-events:none;transform-origin:0 0;");
  const ring = el(doc, "div", { style: RING_STYLE, attrs: { "data-testid": "ue-panel-ring", "aria-hidden": "true" } });
  const markY = el(doc, "div", { style: `${MARK_STYLE}right:2px;width:5px;`, attrs: { "data-testid": "ue-panel-scroll-y", "aria-hidden": "true" } });
  const markX = el(doc, "div", { style: `${MARK_STYLE}bottom:2px;height:5px;`, attrs: { "data-testid": "ue-panel-scroll-x", "aria-hidden": "true" } });
  box.append(frame, ring, markY, markX);
  element.append(proxyBox, handle, header, box);

  let shown = null;
  let frameDoc = null;
  let disposed = false;
  let pending = Promise.resolve();
  // The view: the visible size in screen pixels and the scale of the document in it.
  let view = { width: 0, height: 0, scale: 1 };
  // The proxies in document order: [{ proxy, control, kind, id }].
  let proxies = [];
  let focused = null;
  // The glance that opened the panel: { key, element, keyboard } (web/wow-extension-glance.mjs).
  let opener = null;
  const loaded = new Promise((resolve) => frame.addEventListener("load", () => resolve(), { once: true }));
  frame.setAttribute("srcdoc", FRAME_DOCUMENT);

  // ---- Acting for a control: one path for a click the host hit-tested and for a proxy ----
  const send = (control, event, value) => {
    if (shown && control.id) board.send(shown.key, { size: shown.size, id: control.id, event, ...(value === undefined ? {} : { value }) });
  };
  const proxyOf = (control) => proxies.find((item) => item.control === control) || null;
  function press(control) {
    if (!control.disabled) send(control, "click");
  }
  function toggle(control) {
    if (control.disabled) return;
    control.checked = !control.checked;
    const item = proxyOf(control);
    if (item) item.proxy.checked = control.checked;
    send(control, "change", control.checked);
  }
  function setRange(control, value) {
    if (control.disabled) return;
    const before = control.value;
    control.value = String(value);
    const item = proxyOf(control);
    if (item) item.proxy.value = control.value;
    if (control.value !== before) send(control, "change", control.value);
  }
  function stepRange(control, key) {
    const min = Number(control.min || 0), max = Number(control.max || 100);
    const step = Number(control.step) > 0 ? Number(control.step) : 1;
    const now = Number(control.value);
    const next = { ArrowLeft: now - step, ArrowDown: now - step, ArrowRight: now + step, ArrowUp: now + step, Home: min, End: max }[key];
    setRange(control, Math.min(max, Math.max(min, next)));
  }
  function actOn(control, x) {
    if (control.disabled) return;
    const kind = kindOf(control);
    if (kind === "button") return press(control);
    if (kind === "checkbox") return toggle(control);
    if (kind === "range") {
      const box = control.getBoundingClientRect();
      const min = Number(control.min || 0), max = Number(control.max || 100);
      const ratio = box.width > 0 ? Math.min(1, Math.max(0, (x - box.left) / box.width)) : 0;
      return setRange(control, min + ratio * (max - min));
    }
    // The one text field: typing goes to its proxy, which holds focus.
    const item = proxyOf(control);
    if (item) item.proxy.focus();
    return undefined;
  }

  // ---- The size rule and scrolling (the host's, since the frame takes no pointer input) ----
  const scroller = () => (frameDoc ? frameDoc.scrollingElement || frameDoc.documentElement : null);
  function setFrame(width, height, scale) {
    frame.setAttribute("width", String(Math.ceil(width / scale)));
    frame.setAttribute("height", String(Math.ceil(height / scale)));
    frame.style.width = `${width / scale}px`;
    frame.style.height = `${height / scale}px`;
    frame.style.transform = scale === 1 ? "" : `scale(${scale})`;
    box.style.width = `${width}px`;
    box.style.height = `${height}px`;
    view = { width, height, scale };
  }
  /** Lays the shown document out by the size rule (PANEL_SIZES, PANEL_MAX_HEIGHTS, PANEL_MIN_SCALE). */
  function layout(size, rml) {
    const shownAs = rml ? PANEL_RML_SIZE : size;
    const { width, height } = PANEL_SIZES[shownAs];
    const top = scroller() ? scroller().scrollTop : 0, left = scroller() ? scroller().scrollLeft : 0;
    setFrame(width, height, 1);
    const wide = scroller().scrollWidth;
    const scale = wide > width ? Math.max(PANEL_MIN_SCALE, width / wide) : 1;
    setFrame(width, height, scale);
    const tall = Math.ceil(scroller().scrollHeight * scale);
    setFrame(width, Math.min(PANEL_MAX_HEIGHTS[shownAs], Math.max(height, tall)), scale);
    scrollTo(left, top);
  }
  function scrollTo(left, top) {
    const area = scroller();
    if (!area) return;
    area.scrollLeft = Math.max(0, left);
    area.scrollTop = Math.max(0, top);
    marks();
  }
  /** Scrolls by screen pixels; true when the document moved. */
  function scrollBy(dx, dy) {
    const area = scroller();
    if (!area) return false;
    const before = [area.scrollLeft, area.scrollTop];
    scrollTo(area.scrollLeft + dx / view.scale, area.scrollTop + dy / view.scale);
    return area.scrollLeft !== before[0] || area.scrollTop !== before[1];
  }
  function viewOf() {
    const area = scroller();
    if (!area) return { ...view, top: 0, left: 0, maxTop: 0, maxLeft: 0 };
    return { ...view, top: area.scrollTop, left: area.scrollLeft, maxTop: Math.max(0, area.scrollHeight - area.clientHeight), maxLeft: Math.max(0, area.scrollWidth - area.clientWidth) };
  }
  /** The scroll marks, shown when there is more, and the ring kept on its control. */
  function marks() {
    const now = viewOf();
    const area = scroller();
    const fit = (mark, more, length, at, max, axis) => {
      if (!more) { mark.style.display = "none"; return; }
      const thumb = Math.max(24, length * (length / (length + max * now.scale)));
      mark.style.display = "block";
      mark.style[axis === "y" ? "height" : "width"] = `${thumb}px`;
      mark.style[axis === "y" ? "top" : "left"] = `${(length - thumb) * (max > 0 ? at / max : 0)}px`;
    };
    fit(markY, area && now.maxTop > 0.5, now.height, now.top, now.maxTop, "y");
    fit(markX, area && now.maxLeft > 0.5, now.width, now.left, now.maxLeft, "x");
    placeRing();
  }
  /** The ring over the focused proxy's control, in the box's pixels. */
  function placeRing() {
    if (!focused || !shown || !focused.control.isConnected) { ring.style.display = "none"; return; }
    const r = focused.control.getBoundingClientRect(), s = view.scale;
    ring.style.left = `${r.left * s}px`;
    ring.style.top = `${r.top * s}px`;
    ring.style.width = `${r.width * s}px`;
    ring.style.height = `${r.height * s}px`;
    ring.style.display = "block";
  }
  /** Brings a control into view with a small margin. */
  function bringIntoView(control) {
    const r = control.getBoundingClientRect(), area = scroller();
    if (!area) return;
    const margin = 8, width = area.clientWidth, height = area.clientHeight;
    let dx = 0, dy = 0;
    if (r.top < margin) dy = r.top - margin;
    else if (r.bottom > height - margin) dy = Math.min(r.top - margin, r.bottom - height + margin);
    if (r.left < margin) dx = r.left - margin;
    else if (r.right > width - margin) dx = Math.min(r.left - margin, r.right - width + margin);
    if (dx || dy) scrollTo(area.scrollLeft + dx, area.scrollTop + dy);
  }

  // Clicks and changes, heard from outside the frame. The frame takes no pointer input (pointer-events: none), so a
  // click lands on the host's box; the host finds the control under it in the frame's document and acts for it. No
  // listener runs on the frame's document: a browser may run none on a document whose frame has no scripts.
  let dragged = false;
  function onClick(event) {
    if (dragged) { dragged = false; return; }
    if (!shown || !frameDoc || shown.parts.declare || event.target === markX || event.target === markY) return;
    const rect = frame.getBoundingClientRect();
    const x = (event.clientX - rect.left) / view.scale, y = (event.clientY - rect.top) / view.scale;
    if (x < 0 || y < 0 || x * view.scale >= rect.width || y * view.scale >= rect.height) return;
    const { key, size } = shown;
    const control = controlAt(frameDoc, x, y);
    if (control) actOn(control, x);
    if (size === "card") board.click(key);
  }
  function onWheel(event) {
    if (!shown || shown.parts.declare) return;
    const unit = event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? view.height : 1;
    if (scrollBy(event.deltaX * unit, event.deltaY * unit)) event.preventDefault();
  }
  // A drag on a scroll mark moves the document; a touch drag over the panel scrolls it.
  let drag = null;
  function onPointerDown(event) {
    if (!shown || shown.parts.declare) return;
    const mark = event.target === markY ? "y" : event.target === markX ? "x" : event.pointerType === "touch" ? "touch" : null;
    if (!mark) return;
    drag = { mark, x: event.clientX, y: event.clientY, id: event.pointerId, moved: 0 };
    try { box.setPointerCapture(event.pointerId); } catch {}
    if (mark !== "touch") event.preventDefault();
  }
  function onPointerMove(event) {
    if (!drag || event.pointerId !== drag.id) return;
    const dx = event.clientX - drag.x, dy = event.clientY - drag.y;
    drag.x = event.clientX;
    drag.y = event.clientY;
    drag.moved += Math.abs(dx) + Math.abs(dy);
    const now = viewOf();
    if (drag.mark === "touch") scrollBy(-dx, -dy);
    else if (drag.mark === "y") {
      const travel = now.height - markY.offsetHeight;
      if (travel > 0) scrollTo(now.left, now.top + (dy * now.maxTop) / travel);
    } else {
      const travel = now.width - markX.offsetWidth;
      if (travel > 0) scrollTo(now.left + (dx * now.maxLeft) / travel, now.top);
    }
  }
  function onPointerUp(event) {
    if (!drag || event.pointerId !== drag.id) return;
    if (drag.moved > 6) dragged = true;
    drag = null;
  }
  // Keys while focus is in the panel: Escape closes it; PageUp, PageDown and the arrows scroll it, except on a range
  // (which they move) and in the text field.
  const SCROLL_KEYS = {
    ArrowUp: () => [0, -ARROW_STEP], ArrowDown: () => [0, ARROW_STEP], ArrowLeft: () => [-ARROW_STEP, 0], ArrowRight: () => [ARROW_STEP, 0],
    PageUp: () => [0, -view.height * PAGE_SHARE], PageDown: () => [0, view.height * PAGE_SHARE],
  };
  function onKey(event) {
    if (!shown || event.defaultPrevented) return;
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      closeAndReturn();
      return;
    }
    const item = proxies.find((entry) => entry.proxy === event.target);
    if (item && (item.kind === "range" || item.kind === "text")) return;
    if (!Object.hasOwn(SCROLL_KEYS, event.key) || event.altKey || event.ctrlKey || event.metaKey) return;
    const [dx, dy] = SCROLL_KEYS[event.key]();
    scrollBy(dx, dy);
    event.preventDefault();
    event.stopPropagation();
  }
  // Closing hides the panel; show() then gives focus back to the glance when it was in the panel.
  function closeAndReturn() {
    board.dismiss();
  }
  function onOpener(event) {
    const detail = event.detail || {};
    opener = { key: detail.key, element: event.target, keyboard: !!detail.keyboard };
  }
  box.addEventListener("click", onClick);
  box.addEventListener("wheel", onWheel, { passive: false });
  box.addEventListener("pointerdown", onPointerDown);
  box.addEventListener("pointermove", onPointerMove);
  box.addEventListener("pointerup", onPointerUp);
  box.addEventListener("pointercancel", onPointerUp);
  element.addEventListener("keydown", onKey);
  doc.addEventListener(GLANCE_OPENS_EVENT, onOpener);
  const frameTarget = () => ({ doc: frameDoc, root: frameDoc.body, head: frameDoc.head });

  // ---- The proxies ----
  function onProxyFocus(item) {
    focused = item;
    bringIntoView(item.control);
    placeRing();
  }
  function proxyFor(control) {
    const kind = kindOf(control);
    const name = nameOf(control, kind);
    let proxy;
    if (kind === "button") {
      proxy = el(doc, "button", { text: name, attrs: { type: "button" } });
      proxy.addEventListener("click", () => press(control));
    } else {
      proxy = el(doc, "input", { attrs: { type: kind, "aria-label": name } });
      if (kind === "checkbox") {
        proxy.checked = control.checked;
        proxy.addEventListener("change", () => toggle(control));
      } else if (kind === "range") {
        for (const attr of ["min", "max", "step"]) if (control.hasAttribute(attr)) proxy.setAttribute(attr, control.getAttribute(attr));
        proxy.value = control.value;
        proxy.addEventListener("keydown", (event) => {
          if (!["ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown", "Home", "End"].includes(event.key)) return;
          event.preventDefault();
          event.stopPropagation();
          stepRange(control, event.key);
        });
        // An assistive tool may set the value itself.
        proxy.addEventListener("input", () => setRange(control, proxy.value));
      } else {
        proxy.value = control.value;
        if (control.hasAttribute("placeholder")) proxy.setAttribute("placeholder", control.getAttribute("placeholder"));
        let before = control.value;
        proxy.addEventListener("focus", () => { before = control.value; });
        proxy.addEventListener("input", () => { control.value = proxy.value; });
        proxy.addEventListener("blur", () => { if (control.value !== before) send(control, "change", control.value); });
      }
    }
    proxy.disabled = !!control.disabled;
    proxy.setAttribute("data-ue-proxy", control.id || "");
    const item = { proxy, control, kind, id: control.id || null };
    proxy.addEventListener("focus", () => onProxyFocus(item));
    proxy.addEventListener("blur", () => { if (focused === item) { focused = null; ring.style.display = "none"; } });
    return item;
  }
  function buildProxies() {
    const had = focused && proxies.includes(focused) && doc.activeElement === focused.proxy ? focused.id : null;
    focused = null;
    ring.style.display = "none";
    const controls = [...frameDoc.querySelectorAll("button, input")].filter((control) => control.getClientRects().length > 0);
    for (const control of controls) control.setAttribute("tabindex", "-1");
    proxies = controls.map(proxyFor);
    proxyBox.replaceChildren(...proxies.map((item) => item.proxy));
    return had;
  }

  async function show(current) {
    await loaded;
    if (disposed) return;
    if (!frameDoc) frameDoc = frame.contentDocument;
    if (!current) {
      const inside = element.contains(doc.activeElement);
      const key = shown && shown.key;
      shown = null;
      proxies = [];
      focused = null;
      proxyBox.replaceChildren();
      element.style.display = "none";
      if (inside && opener && opener.key === key && opener.element && opener.element.isConnected) opener.element.focus();
      return;
    }
    // A Declare card is shown again when its full panel comes or goes (the Open control); an HTML panel is not.
    if (shown && shown.parts === current.parts && (!current.parts.declare || shown.hasFull === !!current.hasFull)) return;
    const opening = !shown || shown.key !== current.key;
    // A Declare widget (web/wow-extension-declare.mjs): its own sandboxed frame, with scripts, takes the box. It handles
    // its own pointer and keys inside the frame, so the host's hit test, proxies and scroll stay out of it.
    const declares = declareFramesOf(doc);
    if (current.parts.declare) {
      const size = PANEL_SIZES[current.size];
      const running = declares.open(current.key, current.parts.declare, size);
      // A widget the host ended over its time budget (DW-03) is not shown again: its panels are closing.
      if (typeof running.ended === "function" && running.ended()) return;
      if (!running.element.isConnected) box.append(running.element);
      for (const other of declares.values()) other.element.style.display = other === running ? "block" : "none";
      frame.style.display = "none";
      proxies = [];
      focused = null;
      proxyBox.replaceChildren();
      ring.style.display = markX.style.display = markY.style.display = "none";
      box.style.width = `${size.width}px`;
      box.style.height = `${size.height}px`;
      view = { width: size.width, height: size.height, scale: 1 };
      label.textContent = current.label;
      const hadFocus = doc.activeElement;
      back.style.display = current.size === "full" ? "" : "none";
      open.style.display = current.size === "card" && current.hasFull ? "" : "none";
      // The keyboard stays on the size control: Open becomes Back and Back becomes Open.
      if (hadFocus === open && open.style.display === "none" && back.style.display === "") back.focus();
      else if (hadFocus === back && back.style.display === "none" && open.style.display === "") open.focus();
      element.setAttribute("data-ue-panel", current.key);
      element.setAttribute("data-ue-panel-size", current.size);
      element.setAttribute("data-ue-panel-kind", "declare");
      element.setAttribute("data-rc-level", current.size === "full" ? "detail" : "step");
      element.style.display = "block";
      shown = { key: current.key, size: current.size, parts: current.parts, hasFull: !!current.hasFull };
      if (opening && opener && opener.key === current.key && opener.keyboard) running.focus();
      if (opening && opener && opener.key === current.key) opener.keyboard = false;
      return;
    }
    for (const other of declares.values()) other.element.style.display = "none";
    frame.style.display = "block";
    open.style.display = "none";
    element.removeAttribute("data-ue-panel-kind");
    for (const old of frameDoc.querySelectorAll("[data-ue-panel-style]")) old.remove();
    frameDoc.body.replaceChildren();
    const target = frameTarget();
    buildPanel(target, current.parts);
    label.textContent = current.label;
    back.style.display = current.size === "full" ? "" : "none";
    element.setAttribute("data-ue-panel", current.key);
    element.setAttribute("data-ue-panel-size", current.size);
    element.setAttribute("data-rc-level", current.size === "full" ? "detail" : "step");
    element.style.display = "block";
    shown = { key: current.key, size: current.size, parts: current.parts, hasFull: !!current.hasFull };
    if (opening) scrollTo(0, 0);
    layout(current.size, !!current.parts.rml);
    const had = buildProxies();
    const again = had !== null ? proxies.find((item) => item.id === had) : null;
    if (again) again.proxy.focus();
    else if (opening && opener && opener.key === current.key && opener.keyboard) (proxies.length ? proxies[0].proxy : close).focus();
    if (opening && opener && opener.key === current.key) opener.keyboard = false;
    // Images change the size once decoded.
    const images = [...frameDoc.querySelectorAll("img")].filter((image) => !image.complete);
    if (images.length) {
      await Promise.all(images.map((image) => image.decode().catch(() => {})));
      if (!disposed && shown && shown.parts === current.parts) layout(current.size, !!current.parts.rml);
    }
  }
  function refresh() {
    const current = board.current();
    pending = pending.then(() => show(current)).catch(() => {});
    return pending;
  }

  back.addEventListener("click", () => { if (shown) board.back(shown.key); });
  open.addEventListener("click", () => { if (shown) board.click(shown.key); });
  help.addEventListener("click", () => { if (shown && typeof onHelp === "function") onHelp(shown.key); });
  close.addEventListener("click", () => closeAndReturn());
  const unsubscribe = board.subscribe(refresh);
  refresh();
  return {
    element,
    refresh,
    ready: () => pending,
    shown: () => (shown ? { key: shown.key, size: shown.size } : null),
    view: () => viewOf(),
    frame,
    dispose() {
      disposed = true;
      unsubscribe();
      box.removeEventListener("click", onClick);
      box.removeEventListener("wheel", onWheel);
      element.removeEventListener("keydown", onKey);
      doc.removeEventListener(GLANCE_OPENS_EVENT, onOpener);
      for (const running of declareFramesOf(doc).values()) declareFramesOf(doc).close(running.key);
      element.remove();
    },
  };
}

export default { createPanelBoard, createPanelFilter, renderPanelHost, buildPanel, controlAt, kindOf };
