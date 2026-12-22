// web/wow-extension-declare.mjs
//
// Universal Extensions with Declare (`declare-ui/0`).
//
// A widget written in Declare (https://github.com/davidtemkin/declarelang, MIT) ships as compiled output: the production
// bundle declarec writes (JavaScript kernel), packed by tools/ue-declare-pack.mjs so that it boots itself. That one file
// is the extension's module, declared with binding DECLARE_BINDING in a signed carrier manifest; module.integrity is its
// SHA-256.
// Renderer: build a widget with Declare's DOM renderer (declarec --render=dom). Each of its
// views is then an element with its role, name and state, so a screen reader reads the widget on the page panel and
// presses its controls (a press a screen reader makes arrives as a click with no pointer behind it, detail 0; the
// bridge's own clicks carry detail 1, so they are not taken twice). The card in the world shows the same running widget:
// the bridge paints the widget's elements on a canvas for each snapshot (domPicture), and a change to the elements is a
// change note. A canvas-renderer build (--render=canvas) still runs, and its snapshot is its canvas, but a screen reader
// sees nothing inside it. One widget, one frame, one state, for the page and the world alike.
//
// Where it runs: one frame per extension, sandbox="allow-scripts" and nothing else (an opaque origin: no storage, no
// cookies, no reach into the page), built from a srcdoc whose content policy runs exactly two inline scripts, named by
// their hashes: the host's bridge (DECLARE_BRIDGE) and the extension's module, whose CSP hash IS module.integrity. So
// the browser itself refuses any other code, and the frame loads nothing at all from anywhere (default-src 'none').
// The ways out a sandbox and a content policy leave open, closed here:
//   - Self-navigation (location, window.open "_self", a link, a meta refresh): no frame setting stops a frame navigating
//     itself, and the browser checks that navigation against the policy of the frame's PARENT. So the host's frame is a
//     wrapper: a script-free document under the same policy (frame-src 'none'), and the widget runs in a frame inside it
//     (a srcdoc, which inherits the policy). Any navigation of the widget's frame is refused by the wrapper's policy
//     before a request is made. The widget cannot navigate the wrapper or the page (sandbox: no top navigation).
//   - WebRTC (a STUN request is UDP, which no content policy governs; Chrome 145 does not know the policy's "webrtc"
//     directive): the bridge, the first script, makes every RTC* global undefined and unchangeable before the module runs.
//     A fresh set of globals would need a child frame; the policy refuses frames by address (frame-src 'none'), and a
//     srcdoc child, which it would let through, needs HTML from a string, which Trusted Types refuse
//     (require-trusted-types-for 'script'; the one policy allowed, the bridge's "default", makes no HTML): srcdoc,
//     innerHTML, document.write.
//   Firefox and WebKit (probed in Firefox 146 and WebKit 26): both refuse every
//     self-navigation by the wrapper's frame-src, as Chrome does. WebKit enforces Trusted Types. Firefox 146 has no
//     Trusted Types, so a srcdoc child frame (from srcdoc, innerHTML, a parser, a shadow root, document.write) ran the
//     module again with fresh RTC* globals and reached the STUN stand-in. Where trustedTypes is missing, the bridge
//     therefore removes every iframe, frame, object and embed the moment it joins the widget's document or any shadow
//     root (a MutationObserver; attachShadow is wrapped so each new root is watched), and takes away the ways to make a
//     shadow root no one watches (setHTMLUnsafe, parseHTMLUnsafe, document.write). A removed frame never loads its
//     srcdoc, so the child never runs.
//   Preconnect (WebKit): WebKit 26 opened a TCP connection for a <link rel=preconnect> made in the widget's frame,
//     though the policy refuses connections (a DNS lookup of a chosen name would carry data out). The bridge refuses to
//     make a link element in every browser (createElement, createElementNS, a customized built-in "link") and takes
//     away XSLTProcessor, which can make one; Trusted Types refuse link elements from HTML strings. In Firefox, HTML
//     strings can still make one (no Trusted Types); whether Firefox preconnects from it was not seen either way.
// Talk crosses only by postMessage, between the host page and the widget's own frame (the wrapper's only child), checked
// on the host side by source and shape:
//   frame -> host  { ue: "declare", type: "ready" | "post" | "snapshot" | "changed" | "escape" | "error" | "pong", ... }
//   host -> frame  { type: "snapshot", id } | { type: "pointer", kind, x, y, deltaX?, deltaY? } | { type: "key", kind, key, code, ... }
//                  | { type: "resize", width, height } | { type: "message", topic, payload } | { type: "ping", id }
// Sizes (DW-07): one widget, one frame, two sizes: the card (320 by 200) and the full panel (640 by 480). open() with the
// same widget and another size resizes the running frame (resize): the bridge sets the widget's box to the new size and
// Declare lays the widget out again in place. Nothing is reloaded; the widget keeps its state.
// Input: the host hands the widget pointer moves (at most POINTER_MOVES_PER_SECOND, the
// newest kept), presses, releases, wheel turns and keys, each at a point in the widget's own pixels; the bridge makes
// them DOM events in the frame, where Declare's own input routing takes them (a press then moves is a drag). A key that
// lands in a native text field the widget shows is typed into it (beforeinput, the edit, input), as the platform would.
// When the widget focuses its own text field (Declare does, on a press on it), the browser may move the keyboard into the
// frame (Chrome does): the visitor's keys then reach the field natively, not through the host. Escape typed in the frame
// sends an "escape" note, so the host can take the keyboard back.
// Change notes: after a moment in which the widget drew on a canvas, its elements changed (the DOM renderer) or its text
// field changed, the bridge sends one
// "changed" note (at most one per CHANGE_NOTE_MS, and always one after the last change), so the card in the world is
// painted again only when the widget changed.
// The program's address is http://declare.invalid/widget.declare: a sandboxed srcdoc frame's location is about:srcdoc,
// which no relative address resolves against, and .invalid never resolves, so any relative load the widget tries goes
// nowhere (and the policy refuses it first).
// A "post" is the widget's app.postToHost(topic, payload): at most POSTS_PER_SECOND, payload JSON only, logged on the
// extension. A snapshot is an ImageBitmap of the widget (its canvas, or its elements painted), for the card in the world.
// Time budget: the host pings the widget's frame every HEARTBEAT_MS and the bridge answers
// ("pong"). A widget that gives no answer for DECLARE_STALL_MS (or none at all within DECLARE_START_MS of its frame
// joining the page) is ended: its frame is removed (the hard stop), its panels close, and the extension stops running,
// so the glance shows "ended", as for a WebAssembly extension over budget. Time the host itself was away (a hidden or
// busy page, a host tick later than HOST_AWAY_MS) is not counted. This keeps the world running only where the browser
// runs the sandboxed widget frames in a process of their own (Chrome does by default, IsolateSandboxedIframes; puppeteer
// turns it off): in the page's own process an endless loop stops the page too, and no budget can run. All the widget
// frames of one page share that process, so a widget that loops stops the others too, and each is ended in turn; once
// none is left in the process, the browser ends it. Memory: the frame's process is the bound; a widget whose process
// dies stops answering and is ended like a stuck one. No per-widget memory figure is read (Chrome gives the frame only a
// coarse figure for the whole process).
//
//   loadDeclareExtension({ bytes, declaration, attachment, panel }) -> Promise<extension>, the shape the mount uses
//   declareFrameDocument({ script, integrity, runtimeScript?, runtimeIntegrity?, width, height }) -> Promise<srcdoc string> (the wrapper, the widget inside)
//   declareFramesOf(doc) -> the page's frames by extension key: open(key, declare, size) -> controller (size(), resize,
//     snapshot, click, pointer, wheel, key, onChange, onEscape, message, focus, ended(), onEnd, dispose); subscribe(listener)
//     hears frames made, closed and ended
//   isPackedDeclare(text) -> whether a module text is a packed Declare bundle
import { placementKeyOf } from "./wow-extension-consent.mjs";

/** The binding token for a Declare widget module. Not in the profile; proposed by this trial. */
export const DECLARE_BINDING = "declare-ui/0";
/** Host-pinned shared Declare runtimes (DW-14): served once per page and verified by exact SHA-256. */
export const DECLARE_HOST_RUNTIMES = Object.freeze({
  "declare-host-runtime/0.7.1": Object.freeze({
    url: new URL("./vendor/declare-runtime/declare-host-runtime-0.7.1.js", import.meta.url).href,
    integrity: "sha256-Ysj5NH8JlqwO6ExEbp6XO9BfF4vg9KZCJDnXYC0lSec=",
  }),
});
/** The packed bundle ends with this call (tools/ue-declare-pack.mjs). */
export const DECLARE_BOOT_CALL = "globalThis.__ueDeclareBoot(";
/** Largest module this host takes. */
export const DECLARE_MAX_BYTES = 1024 * 1024;
/** How many postToHost messages a widget may send a second; more are dropped and counted. */
export const POSTS_PER_SECOND = 10;
/** How many hostCall proxy requests a widget may send a second (DW-06); more get -5. */
export const HOST_CALLS_PER_SECOND = 20;
const WIDGET_STORAGE_QUOTA_BYTES = 256 * 1024;
const WIDGET_STORAGE_PREFIX = "ue-storage:";
const WIDGET_MAX_REQUESTS_IN_FLIGHT = 8;
const WIDGET_MAX_RESPONSE_BYTES = 1024 * 1024;
const WIDGET_FETCH_TIMEOUT_MS = 10000;
const WIDGET_FETCH_METHODS = Object.freeze(["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE"]);
const WIDGET_SAFE_RESPONSE_HEADERS = Object.freeze(["content-type", "content-length", "etag", "last-modified", "cache-control"]);
const WIDGET_FORBIDDEN_REQUEST_HEADERS = new Set(["accept-charset", "accept-encoding", "access-control-request-headers", "access-control-request-method",
  "connection", "content-length", "cookie", "cookie2", "date", "dnt", "expect", "host", "keep-alive", "origin", "referer", "te", "trailer",
  "transfer-encoding", "upgrade", "via"]);
const WIDGET_HEADER_NAME = /^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/;
const WIDGET_TEXT_TYPE = /^text\/|[/+](?:json|xml)(?:;|$)|javascript|x-www-form-urlencoded/i;
const WIDGET_NAMED_TOKENS = new Set([
  "ue.console.log", "ue.data.read", "ue.scene.nodes", "ue.scene.read", "ue.clock.read", "ue.clock.timer", "ue.ui.panel",
  "ue.input.pointer", "ue.storage.local",
]);
const WIDGET_FETCH_PREFIX = "ue.network.fetch:";
const WIDGET_TOKEN_FAMILIES = Object.freeze({
  "ue.network.fetch": /^ue\.network\.fetch:https?:\/\/[^/\s]+$/,
  "ue.device.actuate": /^ue\.device\.actuate\.[a-z0-9-]+(?:\.[a-z0-9-]+)*$/,
  sensor: /^sensor\.[a-z0-9-]+\.[a-z0-9-]+\.[a-z0-9-]+$/,
});
/** How long a snapshot may take. */
const SNAPSHOT_MS = 1500;
/** How many pointer moves a second the host hands a widget; moves in between are dropped, the newest is kept. */
export const POINTER_MOVES_PER_SECOND = 30;
/** The shortest time between two change notes from one widget frame. */
export const CHANGE_NOTE_MS = 40;
/** The largest side a widget frame may be given, in CSS pixels. */
export const DECLARE_MAX_SIDE = 2048;
/** How often the host pings a widget frame (DW-03). */
export const HEARTBEAT_MS = 500;
/** A widget that has answered and then gives no answer for this long is ended. */
export const DECLARE_STALL_MS = 3000;
/** A widget frame that gives no answer at all within this long of joining the page is ended. */
export const DECLARE_START_MS = 10000;
/** A host tick later than this means the host itself was away (hidden, throttled or busy); that time is not counted. */
const HOST_AWAY_MS = 2000;
const POINTER_KINDS = new Set(["move", "down", "up", "cancel", "leave", "click", "wheel"]);

/** The host's bridge, the first script in the frame. Its hash goes in the frame's content policy. */
export const DECLARE_BRIDGE = `(() => {
  for (const name of Object.getOwnPropertyNames(globalThis)) if (/^(webkit)?RTC/.test(name)) { try { Object.defineProperty(globalThis, name, { value: undefined, writable: false, configurable: false }); } catch (e) {} }
  if (globalThis.trustedTypes) trustedTypes.createPolicy("default", { createScript: (text) => text });
  const apply = Reflect.apply, fix = (target, name, value) => { try { Object.defineProperty(target, name, { value, writable: false, configurable: false }); } catch (e) {} };
  const refused = (what) => new DOMException("a widget may not make " + what, "NotSupportedError");
  const makeElement = Document.prototype.createElement, makeElementNS = Document.prototype.createElementNS;
  fix(Document.prototype, "createElement", function createElement(name, options) {
    const local = String(name);
    if (local.toLowerCase() === "link") throw refused("a link element");
    return apply(makeElement, this, [local, options]);
  });
  fix(Document.prototype, "createElementNS", function createElementNS(namespace, name, options) {
    const ns = namespace == null ? null : String(namespace), qualified = String(name);
    if (ns === "http://www.w3.org/1999/xhtml" && qualified.split(":").pop().toLowerCase() === "link") throw refused("a link element");
    return apply(makeElementNS, this, [ns, qualified, options]);
  });
  fix(globalThis, "XSLTProcessor", undefined);
  if (globalThis.CustomElementRegistry) {
    const define = CustomElementRegistry.prototype.define;
    fix(CustomElementRegistry.prototype, "define", function define_(name, constructor, options) {
      const base = options == null ? undefined : options.extends;
      if (base !== undefined && String(base).toLowerCase() === "link") throw refused("a link element");
      return apply(define, this, [name, constructor, base === undefined ? undefined : { extends: String(base) }]);
    });
  }
  if (!globalThis.trustedTypes) {
    const observe = MutationObserver.prototype.observe, attach = Element.prototype.attachShadow;
    const added = Object.getOwnPropertyDescriptor(MutationRecord.prototype, "addedNodes").get;
    const count = Object.getOwnPropertyDescriptor(NodeList.prototype, "length").get;
    const kind = Object.getOwnPropertyDescriptor(Node.prototype, "nodeType").get;
    const parentOf = Object.getOwnPropertyDescriptor(Node.prototype, "parentNode").get;
    const removeChild = Node.prototype.removeChild, matches = Element.prototype.matches, within = Element.prototype.querySelectorAll;
    const FRAMES = "iframe, frame, object, embed";
    const cut = (el) => { const parent = apply(parentOf, el, []); if (parent) apply(removeChild, parent, [el]); };
    const sweep = (node) => {
      if (apply(kind, node, []) !== 1) return;
      if (apply(matches, node, [FRAMES])) cut(node);
      const inner = apply(within, node, [FRAMES]);
      for (let i = apply(count, inner, []) - 1; i >= 0; i--) cut(inner[i]);
    };
    const watcher = new MutationObserver((records) => {
      for (let r = 0; r < records.length; r++) { const nodes = apply(added, records[r], []); for (let i = apply(count, nodes, []) - 1; i >= 0; i--) sweep(nodes[i]); }
    });
    const watch = (root) => apply(observe, watcher, [root, { childList: true, subtree: true }]);
    watch(document);
    fix(Element.prototype, "attachShadow", function attachShadow(init) { const root = apply(attach, this, [init]); watch(root); return root; });
    const documents = [Document.prototype, globalThis.HTMLDocument && HTMLDocument.prototype];
    for (const [target, name] of [[Element.prototype, "setHTMLUnsafe"], [globalThis.ShadowRoot && ShadowRoot.prototype, "setHTMLUnsafe"], [Document, "parseHTMLUnsafe"],
      [documents[0], "write"], [documents[0], "writeln"], [documents[1], "write"], [documents[1], "writeln"]]) if (target && Object.prototype.hasOwnProperty.call(target, name)) fix(target, name, undefined);
  }
  const host = document.getElementById("host");
  const hostWindow = parent.parent;
  let tenant = null;
  const send = (message, transfer) => hostWindow.postMessage(Object.assign({ ue: "declare" }, message), "*", transfer || []);
  const json = (value) => { try { return JSON.parse(JSON.stringify(value === undefined ? null : value)); } catch (e) { return null; } };
  let dirty = false, quiet = false, checking = 0, lastNote = -1e9, trailing = 0;
  const note = () => {
    const wait = ${CHANGE_NOTE_MS} - (performance.now() - lastNote);
    if (wait <= 0) { lastNote = performance.now(); send({ type: "changed" }); }
    else if (!trailing) trailing = setTimeout(() => { trailing = 0; lastNote = performance.now(); send({ type: "changed" }); }, wait);
  };
  const flush = () => { checking = 0; if (dirty) { dirty = false; note(); } };
  const mark = () => { if (quiet) return; dirty = true; if (!checking) checking = setTimeout(flush, 16); };
  const pen2d = CanvasRenderingContext2D.prototype;
  for (const name of ["clearRect", "fillRect", "strokeRect", "fill", "stroke", "fillText", "strokeText", "drawImage", "putImageData"]) {
    const original = pen2d[name];
    if (typeof original === "function") pen2d[name] = function () { mark(); return original.apply(this, arguments); };
  }
  for (const type of ["input", "focusin", "focusout"]) document.addEventListener(type, mark, true);
  document.addEventListener("selectionchange", mark);
  const fields = () => [...host.querySelectorAll("input, textarea")].filter((el) => el.getClientRects().length);
  // A native text field's text (or its placeholder) and caret, on a pen in CSS pixels whose origin is box's corner.
  const fieldText = (pen, el, box) => {
    const r = el.getBoundingClientRect(), style = getComputedStyle(el);
    const left = r.left - box.left, top = r.top - box.top, size = parseFloat(style.fontSize) || 13;
    const empty = !el.value, hint = empty ? el.placeholder || "" : "";
    pen.save();
    pen.beginPath(); pen.rect(left, top, r.width, r.height); pen.clip();
    pen.font = style.font || (style.fontWeight + " " + size + "px " + style.fontFamily);
    pen.fillStyle = hint ? getComputedStyle(el, "::placeholder").color : style.color;
    pen.textBaseline = "middle";
    const x = left + (parseFloat(style.paddingLeft) || 0) - el.scrollLeft, y = top + r.height / 2;
    pen.fillText(empty ? hint : el.value, x, y);
    pen.fillStyle = style.color;
    if (el === document.activeElement) pen.fillRect(x + (empty ? 0 : pen.measureText(el.value.slice(0, el.selectionEnd == null ? el.value.length : el.selectionEnd)).width), y - size * 0.6, 1, size * 1.2);
    pen.restore();
  };
  const picture = (canvas) => {
    const shown = fields();
    if (!shown.length) return canvas;
    quiet = true;
    try {
      const copy = document.createElement("canvas");
      copy.width = canvas.width; copy.height = canvas.height;
      const pen = copy.getContext("2d"), box = canvas.getBoundingClientRect(), scale = canvas.width / (box.width || canvas.width);
      pen.drawImage(canvas, 0, 0);
      pen.scale(scale, scale);
      for (const el of shown) fieldText(pen, el, box);
      return copy;
    } finally { quiet = false; }
  };
  // The picture of a widget drawn by Declare's DOM renderer (DW-10): its elements painted on a canvas from their boxes and
  // computed styles (backgrounds, borders, rounded corners, an inset ring, opacity, clipping, text, fields). The browser
  // will not hand over a picture of a document itself (an SVG foreignObject taints the canvas it is drawn on).
  const clear = (color) => !color || color === "transparent" || color.replace(/ /g, "").endsWith(",0)");
  const radiiOf = (s) => [s.borderTopLeftRadius, s.borderTopRightRadius, s.borderBottomRightRadius, s.borderBottomLeftRadius].map((v) => parseFloat(v) || 0);
  const shape = (pen, x, y, w, h, radii) => {
    pen.beginPath();
    if (radii.some((v) => v > 0) && pen.roundRect) pen.roundRect(x, y, Math.max(0, w), Math.max(0, h), radii.map((v) => Math.max(0, Math.min(v, w / 2, h / 2))));
    else pen.rect(x, y, w, h);
  };
  const domPicture = () => {
    const box = host.getBoundingClientRect();
    if (!box.width || !box.height) return null;
    const scale = Math.max(1, Math.min(2, devicePixelRatio || 1));
    const copy = document.createElement("canvas");
    copy.width = Math.round(box.width * scale); copy.height = Math.round(box.height * scale);
    const pen = copy.getContext("2d");
    pen.scale(scale, scale);
    const range = document.createRange();
    let budget = 20000;
    const text = (node, s) => {
      const t = node.data;
      if (!t.trim() || clear(s.color)) return;
      pen.font = s.fontStyle + " " + s.fontWeight + " " + s.fontSize + " " + s.fontFamily;
      pen.fillStyle = s.color;
      pen.textBaseline = "middle";
      const lines = [];
      let line = null;
      for (let i = 0; i < t.length && budget > 0; i++, budget--) {
        range.setStart(node, i); range.setEnd(node, i + 1);
        const r = range.getClientRects()[0];
        if (!r || !r.width) { if (line) line.to = i + 1; continue; }
        if (!line || Math.abs(r.top - line.top) > 1) { line = { top: r.top, bottom: r.bottom, left: r.left, from: i, to: i + 1 }; lines.push(line); }
        else line.to = i + 1;
      }
      for (const l of lines) pen.fillText(t.slice(l.from, l.to).trimEnd(), l.left - box.left, (l.top + l.bottom) / 2 - box.top);
    };
    const walk = (el, alpha) => {
      const s = getComputedStyle(el);
      if (s.display === "none" || s.visibility === "hidden") return;
      const opacity = parseFloat(s.opacity), a = alpha * (Number.isFinite(opacity) ? opacity : 1);
      if (a <= 0.001) return;
      const r = el.getBoundingClientRect(), x = r.left - box.left, y = r.top - box.top, radii = radiiOf(s);
      pen.save();
      pen.globalAlpha = a;
      if (!clear(s.backgroundColor)) { pen.fillStyle = s.backgroundColor; shape(pen, x, y, r.width, r.height, radii); pen.fill(); }
      const border = parseFloat(s.borderTopWidth) || 0;
      if (border > 0 && s.borderTopStyle !== "none" && !clear(s.borderTopColor)) {
        pen.strokeStyle = s.borderTopColor; pen.lineWidth = border;
        shape(pen, x + border / 2, y + border / 2, r.width - border, r.height - border, radii.map((v) => v - border / 2)); pen.stroke();
      }
      for (const part of (s.boxShadow === "none" ? "" : s.boxShadow).split(/,(?![^(]*[)])/)) {
        const at = part.indexOf(")"), color = part.slice(0, at + 1).trim(), sizes = part.slice(at + 1).trim().split(" ");
        if (sizes[sizes.length - 1] !== "inset" || clear(color)) continue;
        const spread = parseFloat(sizes[3]) || 0;
        if (spread <= 0 || parseFloat(sizes[0]) || parseFloat(sizes[1]) || parseFloat(sizes[2])) continue;
        pen.strokeStyle = color; pen.lineWidth = spread;
        shape(pen, x + spread / 2, y + spread / 2, r.width - spread, r.height - spread, radii.map((v) => v - spread / 2)); pen.stroke();
      }
      if (el.tagName === "INPUT" || el.tagName === "TEXTAREA") { fieldText(pen, el, box); pen.restore(); return; }
      if (s.overflow !== "visible" || s.overflowX !== "visible") { shape(pen, x, y, r.width, r.height, radii); pen.clip(); }
      for (const child of el.childNodes) {
        if (child.nodeType === 3) text(child, s);
        else if (child.nodeType === 1 && child.tagName !== "SCRIPT" && child.tagName !== "STYLE") walk(child, a);
      }
      pen.restore();
    };
    // Quiet: this painting is not a change of the widget (the bridge counts a canvas being drawn on as one).
    quiet = true;
    try {
      pen.fillStyle = getComputedStyle(document.body).backgroundColor;
      pen.fillRect(0, 0, box.width, box.height);
      for (const child of host.children) walk(child, 1);
    } finally { quiet = false; }
    return copy;
  };
  let pressed = 0, over = null;
  const at = (x, y) => document.elementFromPoint(x, y) || host;
  const pointerAt = (type, target, x, y, button, buttons) => {
    const init = { bubbles: true, cancelable: true, composed: true, clientX: x, clientY: y, screenX: x, screenY: y, pointerId: 1, pointerType: "mouse", isPrimary: true, button, buttons };
    target.dispatchEvent(new PointerEvent(type, init));
    const mouse = { pointerdown: "mousedown", pointerup: "mouseup", pointermove: "mousemove", pointerout: "mouseout" }[type];
    if (mouse) target.dispatchEvent(new MouseEvent(mouse, init));
  };
  const edit = (field, key, mods) => {
    const length = field.value.length, start = field.selectionStart == null ? length : field.selectionStart, end = field.selectionEnd == null ? start : field.selectionEnd;
    let inputType = null, data = null, text = "", from = start, to = end;
    if (key.length === 1 && !mods.ctrlKey && !mods.metaKey) { inputType = "insertText"; data = key; text = key; }
    else if (key === "Backspace") { inputType = "deleteContentBackward"; if (from === to) from = Math.max(0, from - 1); }
    else if (key === "Delete") { inputType = "deleteContentForward"; if (from === to) to = Math.min(length, to + 1); }
    else if (key === "Enter" && field.tagName === "TEXTAREA") { inputType = "insertLineBreak"; text = "\\n"; }
    else if (key === "ArrowLeft" || key === "ArrowRight" || key === "Home" || key === "End") {
      const caret = key === "Home" ? 0 : key === "End" ? length : key === "ArrowLeft" ? (start === end ? Math.max(0, start - 1) : start) : (start === end ? Math.min(length, end + 1) : end);
      field.setSelectionRange(caret, caret);
      return;
    }
    if (!inputType || (from === to && !text)) return;
    if (!field.dispatchEvent(new InputEvent("beforeinput", { bubbles: true, cancelable: true, composed: true, inputType, data }))) return;
    field.setRangeText(text, from, to, "end");
    field.dispatchEvent(new InputEvent("input", { bubbles: true, composed: true, inputType, data }));
  };
  const pendingCalls = new Map();
  let nextCallId = 1;
  const hostCall = (method, args, replyTopic) => new Promise((resolve) => {
    const id = nextCallId++;
    pendingCalls.set(id, resolve);
    send({ type: "hostCall", id, method: String(method || ""), args: json(args || {}), ...(replyTopic ? { replyTopic: String(replyTopic) } : {}) });
  });
  fix(globalThis, "ueHostCall", hostCall);
  globalThis.__ueDeclareBoot = (boot) => {
    Promise.resolve(boot({ main: "http://declare.invalid/widget.declare", host, hostCall,
      onPost: (m) => {
        const topic = String(m && m.topic), payload = json(m && m.payload);
        if (topic === "ue.hostCall" && payload && typeof payload === "object" && !Array.isArray(payload)) {
          void hostCall(payload.method, payload.args, payload.replyTopic || "ue.hostReply");
          return;
        }
        send({ type: "post", topic, payload });
      } }))
      .then((t) => {
        tenant = t;
        // The DOM renderer (DW-10) changes elements, not a canvas: a change to them is a change note.
        if (!host.querySelector("canvas")) new MutationObserver(mark).observe(host, { subtree: true, childList: true, attributes: true, characterData: true });
        send({ type: "ready", ok: !!t });
      },
            (e) => send({ type: "ready", ok: false, error: String((e && e.message) || e) }));
  };
  addEventListener("error", (e) => send({ type: "error", message: String(e.message || e) }));
  addEventListener("keydown", (e) => { if (e.isTrusted && e.key === "Escape") send({ type: "escape" }); }, true);
  addEventListener("message", (event) => {
    if (event.source !== hostWindow) return;
    const m = event.data || {};
    if (m.type === "ping") send({ type: "pong", id: Number(m.id) || 0 });
    else if (m.type === "snapshot") {
      // The canvas renderer's canvas, or (the DOM renderer, DW-10) the widget's elements painted.
      const canvas = host.querySelector("canvas");
      const drawn = canvas && canvas.width ? picture(canvas) : canvas ? null : domPicture();
      if (!drawn) return send({ type: "snapshot", id: m.id, bitmap: null });
      createImageBitmap(drawn).then((bitmap) => send({ type: "snapshot", id: m.id, bitmap, width: host.clientWidth, height: host.clientHeight }, [bitmap]),
        () => send({ type: "snapshot", id: m.id, bitmap: null }));
    } else if (m.type === "pointer") {
      const x = Number(m.x) || 0, y = Number(m.y) || 0, kind = String(m.kind);
      const target = at(x, y);
      if (kind === "click") {
        for (const type of ["pointermove", "pointerdown", "pointerup"]) pointerAt(type, target, x, y, 0, type === "pointerdown" ? 1 : 0);
        target.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, composed: true, clientX: x, clientY: y, button: 0, detail: 1 }));
      } else if (kind === "move") { pointerAt("pointermove", target, x, y, -1, pressed); over = target; }
      else if (kind === "down") { pressed = 1; pointerAt("pointerdown", target, x, y, 0, 1); over = target; }
      else if (kind === "up") { pressed = 0; pointerAt("pointerup", target, x, y, 0, 0); }
      else if (kind === "cancel") { pressed = 0; pointerAt("pointercancel", target, x, y, 0, 0); }
      else if (kind === "leave") {
        if (over) { pointerAt("pointerout", over, x, y, -1, 0); over.dispatchEvent(new PointerEvent("pointerleave", { clientX: x, clientY: y, pointerId: 1, pointerType: "mouse" })); }
        over = null;
      } else if (kind === "wheel") {
        target.dispatchEvent(new WheelEvent("wheel", { bubbles: true, cancelable: true, composed: true, clientX: x, clientY: y, deltaX: Number(m.deltaX) || 0, deltaY: Number(m.deltaY) || 0, deltaMode: 0 }));
      }
    } else if (m.type === "key") {
      const key = String(m.key || "").slice(0, 24), code = String(m.code || "").slice(0, 24);
      const init = { bubbles: true, cancelable: true, composed: true, key, code, shiftKey: !!m.shiftKey, altKey: !!m.altKey, ctrlKey: !!m.ctrlKey, metaKey: !!m.metaKey, repeat: !!m.repeat };
      const target = document.activeElement || document.body;
      if (m.kind === "up") { target.dispatchEvent(new KeyboardEvent("keyup", init)); return; }
      const go = target.dispatchEvent(new KeyboardEvent("keydown", init));
      if (go && document.activeElement === target && (target.tagName === "INPUT" || target.tagName === "TEXTAREA")) edit(target, key, init);
    } else if (m.type === "resize") {
      const side = (value) => Math.max(1, Math.min(${DECLARE_MAX_SIDE}, Math.round(Number(value)) || 1));
      host.style.width = side(m.width) + "px";
      host.style.height = side(m.height) + "px";
    } else if (m.type === "message" && tenant) {
      const topic = String(m.topic), payload = json(m.payload);
      if (typeof tenant.provide === "function") {
        tenant.provide(topic, payload);
        if (payload && typeof payload === "object" && !Array.isArray(payload)) {
          for (const [k, v] of Object.entries(payload)) tenant.provide(k, v);
        }
      }
      if (typeof tenant.post === "function") tenant.post(topic, payload);
    } else if (m.type === "hostReply") {
      const res = json(m.result);
      const done = pendingCalls.get(m.id);
      if (done) { pendingCalls.delete(m.id); done(res); }
      if (tenant && m.replyTopic) {
        const topic = String(m.replyTopic);
        if (typeof tenant.provide === "function") tenant.provide(topic, res);
        if (typeof tenant.post === "function") tenant.post(topic, res);
      }
    }
  });
})();`;

const enc = new TextEncoder();
const strictUtf8 = new TextDecoder("utf-8", { fatal: true });
async function sha256(bytes) {
  const digest = new Uint8Array(await globalThis.crypto.subtle.digest("SHA-256", bytes));
  let binary = "";
  for (const byte of digest) binary += String.fromCharCode(byte);
  return `sha256-${globalThis.btoa(binary)}`;
}
const utf8Len = (value) => enc.encode(value).length;
function originOfUrl(url) {
  let parsed;
  try { parsed = new URL(url); } catch { return null; }
  if ((parsed.protocol !== "http:" && parsed.protocol !== "https:") || parsed.username || parsed.password) return null;
  return parsed.origin;
}
function fetchTokenFor(url) {
  const origin = originOfUrl(url);
  return origin === null ? null : `${WIDGET_FETCH_PREFIX}${origin}`;
}
function isValidToken(token) {
  if (typeof token !== "string") return false;
  if (token.startsWith(WIDGET_FETCH_PREFIX)) {
    const origin = token.slice(WIDGET_FETCH_PREFIX.length);
    return WIDGET_TOKEN_FAMILIES["ue.network.fetch"].test(token) && originOfUrl(origin) === origin;
  }
  return WIDGET_NAMED_TOKENS.has(token) || Object.values(WIDGET_TOKEN_FAMILIES).some((pattern) => pattern.test(token));
}
function normalizedGrant(grant) {
  const list = grant instanceof Set ? [...grant] : Array.isArray(grant) ? grant : [];
  return new Set(list.filter(isValidToken));
}
function requestedTokenSet(requests) {
  const list = Array.isArray(requests) ? requests : [];
  return new Set(list.map((item) => (typeof item === "string" ? item : item && item.capability)).filter(isValidToken));
}
function readDataPath(root, path) {
  if (typeof path !== "string") return undefined;
  const parts = path.split(/[./]/).filter(Boolean);
  let at = root;
  for (const part of parts) {
    if (!at || typeof at !== "object" || !Object.hasOwn(at, part)) return undefined;
    at = at[part];
  }
  return at;
}
function memoryStorageBackend() {
  const items = new Map();
  return {
    getItem: (key) => (items.has(key) ? items.get(key) : null),
    setItem: (key, value) => { items.set(key, String(value)); },
    removeItem: (key) => { items.delete(key); },
  };
}
function encodeBytesBase64(bytes) {
  let binary = "";
  for (let at = 0; at < bytes.length; at += 0x8000) binary += String.fromCharCode(...bytes.subarray(at, at + 0x8000));
  return globalThis.btoa(binary);
}
function encodeFetchBody(bytes, type) {
  if (WIDGET_TEXT_TYPE.test(type || "")) {
    try { return { body: strictUtf8.decode(bytes), bodyEncoding: "text" }; } catch { /* not UTF-8: base64 */ }
  }
  return { body: encodeBytesBase64(bytes), bodyEncoding: "base64" };
}
function validateProxyHeaders(raw) {
  const list = raw === undefined || raw === null ? [] : raw;
  if (!Array.isArray(list)) return null;
  const out = [];
  for (const pair of list) {
    if (!Array.isArray(pair) || pair.length !== 2 || typeof pair[0] !== "string" || typeof pair[1] !== "string") return null;
    const name = pair[0].toLowerCase();
    if (!WIDGET_HEADER_NAME.test(name) || /[\r\n\0]/.test(pair[1])) return null;
    if (WIDGET_FORBIDDEN_REQUEST_HEADERS.has(name) || name.startsWith("proxy-") || name.startsWith("sec-")) return null;
    out.push([name, pair[1]]);
  }
  return out;
}
async function readCappedBody(response) {
  if (!response.body) return new Uint8Array(0);
  const reader = response.body.getReader();
  const chunks = [];
  let received = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      received += value.byteLength;
      if (received > WIDGET_MAX_RESPONSE_BYTES) throw Object.assign(new Error("response over 1 MiB"), { code: -5, status: response.status });
      chunks.push(value);
    }
  } catch (error) {
    reader.cancel().catch(() => {});
    throw error;
  }
  const bytes = new Uint8Array(received);
  let at = 0;
  for (const chunk of chunks) { bytes.set(chunk, at); at += chunk.byteLength; }
  return bytes;
}

const hostRuntimeCache = new Map();
/** True when `name` names a host-pinned shared Declare runtime (DW-14). */
export const isKnownDeclareRuntime = (name) => typeof name === "string" && Object.hasOwn(DECLARE_HOST_RUNTIMES, name);
/**
 * Fetches and SHA-256 verifies a host-pinned shared Declare runtime once per page (DW-14).
 * Refuses unknown runtime names cleanly before any fetch or frame creation.
 */
export async function loadDeclareHostRuntime(name, { fetch: fetchImpl = null } = {}) {
  if (!isKnownDeclareRuntime(name)) {
    return { ok: false, stage: "declaration", error: `unknown host-pinned Declare runtime ${JSON.stringify(name)}` };
  }
  const spec = DECLARE_HOST_RUNTIMES[name];
  if (hostRuntimeCache.has(name)) return { ok: true, ...hostRuntimeCache.get(name) };
  const doFetch = typeof fetchImpl === "function" ? fetchImpl : (url) => globalThis.fetch(url);
  let bytes;
  try {
    const response = await doFetch(spec.url);
    if (!response || !response.ok) throw new Error(`HTTP ${response && response.status}`);
    bytes = new Uint8Array(await response.arrayBuffer());
  } catch (error) {
    return { ok: false, stage: "fetch", error: `host runtime ${name}: ${String((error && error.message) || error)}` };
  }
  const actual = await sha256(bytes);
  if (actual !== spec.integrity) {
    return { ok: false, stage: "integrity", error: `host runtime ${name} digest ${actual} does not match pinned ${spec.integrity}` };
  }
  let script;
  try { script = strictUtf8.decode(bytes); } catch { return { ok: false, stage: "imports", error: `host runtime ${name} is not UTF-8 text` }; }
  if (/<\/script/i.test(script) || script.includes("\r")) {
    return { ok: false, stage: "imports", error: `host runtime ${name} contains disallowed script closer or CR` };
  }
  const entry = Object.freeze({ name, script, integrity: spec.integrity, bytes: bytes.byteLength });
  hostRuntimeCache.set(name, entry);
  return { ok: true, ...entry };
}
/** Whether a module text is a packed Declare bundle: it ends with the boot call, and has no </script or carriage return. */
export function isPackedDeclare(text) {
  return typeof text === "string" && text.trimEnd().endsWith(");") && text.includes(DECLARE_BOOT_CALL)
    && !/<\/script/i.test(text) && !text.includes("\r");
}

/**
 * The frame's content policy: the bridge, optional host-pinned shared runtime (DW-14), and the module, all by exact
 * SHA-256 hash; nothing else runs and nothing loads (default-src 'none'; connect-src 'none'); no frame may be
 * navigated (frame-src, child-src); no HTML from a string, so no srcdoc child: Trusted Types are required, and the one
 * policy allowed is the bridge's "default", made before the module runs, which has no createHTML (HTML from a string is
 * refused) and no createScriptURL, and hands script text on unchanged, so a string of code still meets the policy's own
 * refusal of eval (no 'unsafe-eval') instead of a Trusted Types error on each of Declare's guarded tries.
 */
export async function declarePolicy(integrity, runtimeIntegrity = null) {
  const scripts = [`'${await sha256(enc.encode(DECLARE_BRIDGE))}'`, ...(runtimeIntegrity ? [`'${runtimeIntegrity}'`] : []), `'${integrity}'`].join(" ");
  return `default-src 'none'; connect-src 'none'; script-src ${scripts}; style-src 'unsafe-inline'; img-src data: blob:; font-src data:`
    + "; frame-src 'none'; child-src 'none'; object-src 'none'; base-uri 'none'; form-action 'none'"
    + "; require-trusted-types-for 'script'; trusted-types default";
}
const inAttribute = (text) => text.replace(/&/g, "&amp;").replace(/"/g, "&quot;");
/**
 * The host frame's whole document: the wrapper, script-free, whose one child is the widget's frame (DW-02). Both carry
 * the policy. `script` is the module text, verbatim (its hash is `integrity`). When `runtimeScript` and
 * `runtimeIntegrity` are supplied (DW-14), the host-pinned Declare runtime runs before the thin widget program and both
 * exact SHA-256 hashes appear in `script-src`.
 */
export async function declareFrameDocument({ script, integrity, runtimeScript = null, runtimeIntegrity = null, width, height }) {
  // Size in whole positive pixels only: anything else would break the style attribute it is written into.
  width = Math.max(1, Math.round(Number(width)) || 1);
  height = Math.max(1, Math.round(Number(height)) || 1);
  const cspMeta = runtimeIntegrity
    ? `<meta http-equiv="Content-Security-Policy" content="${await declarePolicy(integrity, runtimeIntegrity)}">`
    : `<meta http-equiv="Content-Security-Policy" content="${await declarePolicy(integrity)}">`;
  const head = `<!doctype html><html><head><meta charset="utf-8">${cspMeta}`
    + "<style>html,body{margin:0;padding:0;height:100%;overflow:hidden;background:#0e121c;}</style></head><body>";
  const runtimeTag = runtimeScript ? `<script type="module">${runtimeScript}</script>` : "";
  const widget = head + `<div id="host" data-declare-embed style="width:${width}px;height:${height}px"></div>`
    + `<script>${DECLARE_BRIDGE}</script>${runtimeTag}<script type="module">${script}</script></body></html>`;
  return head + `<iframe sandbox="allow-scripts" title="Extension widget" style="display:block;border:0;width:100%;height:100%" srcdoc="${inAttribute(widget)}"></iframe></body></html>`;
}

/**
 * loadDeclareExtension({ bytes, declaration, grant?, attachment?, panel?, fetch?, storage?, onPost?, onRefusal?,
 * placementKey?, runtimeFetch?, emitPanels? }) -> Promise<extension>. Checks the module (size, integrity, optional
 * host-pinned runtime, packed form), wires host-proxied capabilities (DW-06: data.read, storage.local, consented
 * network.fetch) under placement-keyed grants, and hands the panel board the one widget as its card and its full panel:
 * { kind: "panel-set", size: "card" | "full", declare }, the same `declare` for both. The widget's posts land in
 * extension.events and extension.log (and optional `onPost` hook for paired WASM extensions, DW-05).
 */
export async function loadDeclareExtension({
  bytes, declaration, grant = [], attachment = null, panel = null,
  fetch: fetchImpl = null, storage = null, onPost: postHook = null,
  onRefusal = null, placementKey: explicitPlacementKey = null,
  runtimeFetch = null, emitPanels = true,
} = {}) {
  const requested = requestedTokenSet(declaration && declaration.requests);
  const initialGrant = [...normalizedGrant(grant)].filter((token) => requested.size === 0 || requested.has(token));
  let activeGrant = new Set(initialGrant);
  const inFlight = new Map();
  let nextReq = 1;
  let attachedFrame = null;
  const queuedPushes = [];

  const extension = {
    ok: false, stage: null, error: null, binding: DECLARE_BINDING, runtime: null, runtimeIntegrity: null,
    log: [], events: [], nodes: [], refusals: [], overruns: 0, dropped: 0,
    running: false, paused: false, grant: [...activeGrant], budgetExceeded: false, ended: null,
    async notify() { return 0; },
    setGrant(indexOrGrant, maybeGrant) {
      const raw = Array.isArray(maybeGrant) || maybeGrant instanceof Set ? maybeGrant : indexOrGrant;
      const next = [...normalizedGrant(raw)].filter((token) => requested.size === 0 || requested.has(token));
      activeGrant = new Set(next);
      extension.grant = next;
      for (const [reqId, req] of inFlight) {
        if (!activeGrant.has(req.token)) {
          req.aborted = true;
          req.controller.abort();
          inFlight.delete(reqId);
        }
      }
      return { ok: true, error: null, grant: next };
    },
    setPaused(paused) { extension.paused = !!paused; },
    push(topic, payload) {
      if (!extension.running) return false;
      if (attachedFrame) {
        attachedFrame.message(topic, payload);
        return true;
      }
      if (queuedPushes.length >= 64) queuedPushes.shift();
      queuedPushes.push({ topic, payload });
      return true;
    },
    publishPanels() {
      if (!extension.ok || !extension.running || !declareRef) return false;
      if (typeof panel === "function") for (const size of ["card", "full"]) panel({ kind: "panel-set", size, declare: declareRef });
      return true;
    },
    async shutdown() {
      extension.running = false;
      attachedFrame = null;
      queuedPushes.length = 0;
      for (const req of inFlight.values()) { req.aborted = true; req.controller.abort(); }
      inFlight.clear();
      if (typeof panel === "function") for (const size of ["full", "card"]) panel({ kind: "panel-close", size });
    },
  };
  let declareRef = null;
  const refuse = (stage, error) => Object.assign(extension, { ok: false, stage, error });
  const mod = declaration && declaration.module;
  const runtimeName = mod && mod.runtime !== undefined ? mod.runtime : null;
  if (runtimeName !== null && !isKnownDeclareRuntime(runtimeName)) {
    return refuse("declaration", `unknown host-pinned Declare runtime ${JSON.stringify(runtimeName)}`);
  }
  const data = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes || []);
  if (data.byteLength > DECLARE_MAX_BYTES) return refuse("memory", `the module is ${data.byteLength} bytes, over this host's ${DECLARE_MAX_BYTES}`);
  const integrity = mod && mod.integrity;
  if (!/^sha256-/.test(String(integrity))) return refuse("integrity", "a Declare module needs a sha256 integrity");
  const actual = await sha256(data);
  if (actual !== integrity) return refuse("integrity", `the module's digest ${actual} is not module.integrity ${integrity}`);
  let script;
  try { script = strictUtf8.decode(data); } catch { return refuse("imports", "a Declare module must be UTF-8 text"); }
  if (!isPackedDeclare(script)) return refuse("imports", "the module is not a packed Declare bundle (tools/ue-declare-pack.mjs)");

  let runtimeScript = null, runtimeIntegrity = null;
  if (runtimeName !== null) {
    const loadedRuntime = await loadDeclareHostRuntime(runtimeName, { fetch: runtimeFetch });
    if (!loadedRuntime.ok) return refuse(loadedRuntime.stage, loadedRuntime.error);
    runtimeScript = loadedRuntime.script;
    runtimeIntegrity = loadedRuntime.integrity;
    extension.runtime = runtimeName;
    extension.runtimeIntegrity = runtimeIntegrity;
  }

  const storageBackend = storage || memoryStorageBackend();
  const placement = (attachment && attachment.placement) || {};
  const partitionKey = WIDGET_STORAGE_PREFIX + (explicitPlacementKey || placementKeyOf({
    world: placement.world || "",
    node: placement.node === undefined ? String((attachment && attachment.index) || 1) : placement.node,
    integrity,
    attach: declaration && declaration.attach,
  }));
  const readPartition = () => {
    try {
      const value = JSON.parse(storageBackend.getItem(partitionKey) || "{}");
      return value && typeof value === "object" && !Array.isArray(value) ? value : {};
    } catch { return {}; }
  };
  const writePartition = (entries) => {
    try {
      if (Object.keys(entries).length) storageBackend.setItem(partitionKey, JSON.stringify(entries));
      else storageBackend.removeItem(partitionKey);
    } catch {}
  };
  const partitionBytes = (entries) => {
    let total = 0;
    for (const [k, v] of Object.entries(entries)) total += utf8Len(k) + utf8Len(String(v));
    return total;
  };
  const recordRefusal = (token, call, result) => {
    const entry = { token, call, result };
    extension.refusals.push(entry);
    if (extension.refusals.length > 100) extension.refusals.shift();
    if (typeof onRefusal === "function") { try { onRefusal(entry); } catch {} }
    return { ok: false, error: result };
  };
  const doFetch = typeof fetchImpl === "function" ? fetchImpl : (url, init) => globalThis.fetch(url, init);
  const callTimes = [];
  const onHostCall = async (call) => {
    if (!extension.running) return null;
    const now = globalThis.performance.now();
    while (callTimes.length && now - callTimes[0] > 1000) callTimes.shift();
    if (callTimes.length >= HOST_CALLS_PER_SECOND) {
      extension.dropped += 1;
      return { ok: false, error: -5 };
    }
    callTimes.push(now);
    const method = String((call && call.method) || "");
    const args = call && call.args && typeof call.args === "object" && !Array.isArray(call.args) ? call.args : null;
    if (!args) return { ok: false, error: -3 };

    if (method === "data.has" || method === "data.get") {
      if (!activeGrant.has("ue.data.read")) return recordRefusal("ue.data.read", method, -2);
      if (typeof args.path !== "string") return { ok: false, error: -3 };
      const root = (attachment && attachment.fabric && attachment.fabric.Data) || {};
      const value = readDataPath(root, args.path);
      if (method === "data.has") return { ok: true, value: value !== undefined };
      if (value === undefined) return { ok: false, error: -4 };
      return { ok: true, value };
    }
    if (method === "storage.get" || method === "storage.set" || method === "storage.delete") {
      if (!activeGrant.has("ue.storage.local")) return recordRefusal("ue.storage.local", method, -2);
      if (typeof args.key !== "string") return { ok: false, error: -3 };
      const entries = readPartition();
      if (method === "storage.get") {
        if (!Object.hasOwn(entries, args.key)) return { ok: false, error: -4 };
        return { ok: true, value: entries[args.key] };
      }
      if (method === "storage.set") {
        if (typeof args.value !== "string") return { ok: false, error: -3 };
        const nextSize = partitionBytes(entries)
          - (Object.hasOwn(entries, args.key) ? utf8Len(args.key) + utf8Len(entries[args.key]) : 0)
          + utf8Len(args.key) + utf8Len(args.value);
        if (nextSize > WIDGET_STORAGE_QUOTA_BYTES) return { ok: false, error: -5 };
        entries[args.key] = args.value;
        writePartition(entries);
        return { ok: true };
      }
      if (!Object.hasOwn(entries, args.key)) return { ok: false, error: -4 };
      delete entries[args.key];
      writePartition(entries);
      return { ok: true };
    }
    if (method === "network.fetch") {
      if (typeof args.url !== "string") return { ok: false, error: -3 };
      const token = fetchTokenFor(args.url);
      if (token === null) return { ok: false, error: -3 };
      if (!activeGrant.has(token)) return recordRefusal(token, "network.fetch", -2);
      const httpMethod = args.method === undefined ? "GET" : String(args.method);
      if (!WIDGET_FETCH_METHODS.includes(httpMethod)) return { ok: false, error: -3 };
      const headers = validateProxyHeaders(args.headers);
      if (headers === null) return { ok: false, error: -3 };
      const body = args.body === undefined || args.body === null ? null : (typeof args.body === "string" ? args.body : null);
      if (args.body !== undefined && args.body !== null && body === null) return { ok: false, error: -3 };
      if (body !== null && (httpMethod === "GET" || httpMethod === "HEAD")) return { ok: false, error: -3 };
      if (inFlight.size >= WIDGET_MAX_REQUESTS_IN_FLIGHT) return { ok: false, error: -5 };
      const reqId = nextReq++;
      const controller = new AbortController();
      const req = { token, controller, aborted: false };
      inFlight.set(reqId, req);
      let timedOut = false;
      const timer = setTimeout(() => { timedOut = true; controller.abort(); }, WIDGET_FETCH_TIMEOUT_MS);
      try {
        const init = {
          method: httpMethod, headers, credentials: "omit", redirect: "manual",
          cache: "no-store", referrerPolicy: "no-referrer", signal: controller.signal,
        };
        if (body !== null) init.body = body;
        const response = await doFetch(new URL(args.url).href, init);
        if (req.aborted || !extension.running) return null;
        if (response.type === "opaqueredirect" || (response.status >= 300 && response.status < 400)) {
          if (response.body) response.body.cancel().catch(() => {});
          return { ok: false, status: response.status || 0, headers: [], body: "", bodyEncoding: "text", error: -4 };
        }
        const rawBytes = await readCappedBody(response);
        if (req.aborted || !extension.running) return null;
        const safeHeaders = WIDGET_SAFE_RESPONSE_HEADERS.filter((name) => response.headers.get(name) !== null).map((name) => [name, response.headers.get(name)]);
        return { ok: true, status: response.status, headers: safeHeaders, ...encodeFetchBody(rawBytes, response.headers.get("content-type")) };
      } catch (error) {
        if (req.aborted || !extension.running) return null;
        const code = typeof error?.code === "number" ? error.code : timedOut ? -5 : -4;
        return { ok: false, status: error?.status || 0, headers: [], body: "", bodyEncoding: "text", error: code };
      } finally {
        clearTimeout(timer);
        inFlight.delete(reqId);
      }
    }
    return { ok: false, error: -1 };
  };

  const times = [];
  const onPost = (topic, payload) => {
    const now = globalThis.performance.now();
    while (times.length && now - times[0] > 1000) times.shift();
    if (times.length >= POSTS_PER_SECOND) { extension.dropped += 1; return; }
    times.push(now);
    const event = { type: "post", attachment: attachment && attachment.index, topic, payload };
    extension.events.push(event);
    if (extension.events.length > 50) extension.events.shift();
    extension.log.push(`post ${topic} ${JSON.stringify(payload)}`.slice(0, 200));
    if (extension.log.length > 50) extension.log.shift();
    if (typeof postHook === "function") { try { postHook(topic, payload); } catch {} }
  };
  // Over its time budget (DW-03): the frame is gone; the extension stops running (the glance shows "ended") and its panels
  // close, as for a WebAssembly extension whose worker was ended.
  const onEnd = (ended) => {
    if (!extension.running) return;
    extension.running = false;
    extension.budgetExceeded = true;
    extension.ended = { ...ended };
    attachedFrame = null;
    for (const req of inFlight.values()) { req.aborted = true; req.controller.abort(); }
    inFlight.clear();
    extension.error = ended.reason === "start"
      ? `the widget gave no answer within ${DECLARE_START_MS} ms of starting; its frame was removed`
      : `the widget gave no answer for ${DECLARE_STALL_MS} ms; its frame was removed`;
    extension.log.push(`ended: ${extension.error}`);
    if (extension.log.length > 50) extension.log.shift();
    if (typeof panel === "function") for (const size of ["full", "card"]) panel({ kind: "panel-close", size });
  };
  const onReady = (controller) => {
    if (!extension.running) return;
    attachedFrame = controller;
    for (const item of queuedPushes.splice(0)) controller.message(item.topic, item.payload);
  };
  Object.assign(extension, { ok: true, running: true });
  // One widget for both sizes: the card and the full panel name the same running widget (DW-07).
  const declare = Object.freeze({
    script, integrity,
    ...(runtimeName !== null ? { runtime: runtimeName, runtimeScript, runtimeIntegrity } : {}),
    onPost, onHostCall, onReady, onEnd,
  });
  declareRef = declare;
  extension.declare = declare;
  if (emitPanels && typeof panel === "function") for (const size of ["card", "full"]) panel({ kind: "panel-set", size, declare });
  return extension;
}

/** One running widget frame. */
function createDeclareFrame(doc, key, declare, size) {
  const View = doc.defaultView;
  const frame = doc.createElement("iframe");
  frame.setAttribute("sandbox", "allow-scripts");
  frame.setAttribute("title", "Extension panel (Declare)");
  frame.setAttribute("data-testid", "ue-declare-frame");
  frame.setAttribute("data-ue-declare", key);
  frame.setAttribute("style", `display:block;border:0;border-radius:8px;width:${size.width}px;height:${size.height}px;`);
  const waiting = new Map();
  let ready = null, readyDone = null, nextId = 1;
  const readyPromise = new Promise((resolve) => { readyDone = resolve; });
  let shownSize = { width: size.width, height: size.height };
  const state = { ready: null, errors: [], resizes: 0, posts: 0, hostCalls: 0, snapshots: 0, changes: 0, recent: [], sent: { move: 0, down: 0, up: 0, cancel: 0, leave: 0, click: 0, wheel: 0, key: 0 },
    pings: 0, pongs: 0, ended: null };
  const changeListeners = new Set(), escapeListeners = new Set(), endListeners = new Set();
  const pendingMessages = [];
  let controller = null;
  /** The widget's own window: the one frame inside the host's wrapper frame (DW-02). */
  const widgetWindow = () => {
    try {
      const outer = frame.contentWindow;
      return outer && outer.length > 0 ? outer[0] || null : null;
    } catch {
      return null;
    }
  };
  function onMessage(event) {
    if (!event.source || event.source !== widgetWindow()) return;
    const m = event.data;
    if (!m || m.ue !== "declare" || typeof m.type !== "string") return;
    if (m.type === "pong") { state.pongs += 1; answered = true; silentMs = 0; if (lastTick !== null) lastTick = View.performance.now(); }
    else if (m.type === "ready") {
      ready = { ok: !!m.ok, error: m.error ? String(m.error) : null };
      state.ready = ready;
      readyDone(ready);
      if (ready.ok) {
        for (const item of pendingMessages.splice(0)) post({ type: "message", topic: item.topic, payload: item.payload });
        if (typeof declare.onReady === "function" && controller) { try { declare.onReady(controller); } catch {} }
      }
    }
    else if (m.type === "post") {
      state.posts += 1;
      state.recent.push(`${String(m.topic)} ${JSON.stringify(m.payload === undefined ? null : m.payload)}`.slice(0, 200));
      if (state.recent.length > 10) state.recent.shift();
      if (typeof declare.onPost === "function") declare.onPost(String(m.topic), m.payload);
    }
    else if (m.type === "hostCall") {
      state.hostCalls += 1;
      const callId = m.id;
      const replyTopic = typeof m.replyTopic === "string" && m.replyTopic ? m.replyTopic : null;
      const reply = (result) => {
        if (ended || result === null || result === undefined) return;
        post({ type: "hostReply", id: callId, ...(replyTopic ? { replyTopic } : {}), result });
      };
      if (typeof declare.onHostCall !== "function") { reply({ ok: false, error: -2 }); return; }
      Promise.resolve(declare.onHostCall({ id: callId, method: m.method, args: m.args, replyTopic })).then(reply, () => reply({ ok: false, error: -4 }));
    }
    else if (m.type === "changed") { state.changes += 1; for (const listener of [...changeListeners]) { try { listener(); } catch {} } }
    else if (m.type === "escape") { for (const listener of [...escapeListeners]) { try { listener(); } catch {} } }
    else if (m.type === "error") { state.errors.push(String(m.message).slice(0, 200)); if (state.errors.length > 10) state.errors.shift(); }
    else if (m.type === "snapshot") {
      const done = waiting.get(m.id);
      if (!done) { if (m.bitmap && m.bitmap.close) m.bitmap.close(); return; }
      waiting.delete(m.id);
      state.snapshots += 1;
      done(m.bitmap && typeof m.bitmap.width === "number" ? m.bitmap : null);
    }
  }
  View.addEventListener("message", onMessage);
  const hasUnknownRuntime = declare && declare.runtime !== undefined && declare.runtime !== null
    && (!Object.hasOwn(DECLARE_HOST_RUNTIMES, declare.runtime) || !declare.runtimeScript || declare.runtimeIntegrity !== DECLARE_HOST_RUNTIMES[declare.runtime].integrity);
  if (hasUnknownRuntime) {
    ready = { ok: false, error: `unknown or unverified host-pinned Declare runtime ${JSON.stringify(declare.runtime)}` };
    state.ready = ready;
    readyDone(ready);
  } else {
    declareFrameDocument({
      script: declare.script, integrity: declare.integrity,
      runtimeScript: declare.runtimeScript || null, runtimeIntegrity: declare.runtimeIntegrity || null,
      width: size.width, height: size.height,
    }).then((srcdoc) => { if (!ended) frame.setAttribute("srcdoc", srcdoc); });
  }
  const post = (message) => { const target = widgetWindow(); if (target) target.postMessage(message, "*"); };
  // The time budget (DW-03). silentMs: the host's own time since the widget's last answer, counted only while the frame is
  // in the page and only in host ticks that came on time. A frame taken out of the page unloads; back in, it starts again.
  let answered = false, silentMs = 0, lastTick = null, ended = null;
  const beat = View.setInterval(() => {
    if (ended) return;
    if (!frame.isConnected) { lastTick = null; answered = false; silentMs = 0; return; }
    const now = View.performance.now();
    if (lastTick !== null && now - lastTick <= HOST_AWAY_MS) silentMs += now - lastTick;
    lastTick = now;
    if (silentMs >= (answered ? DECLARE_STALL_MS : DECLARE_START_MS)) { end(answered ? "stalled" : "start"); return; }
    state.pings += 1;
    post({ type: "ping", id: state.pings });
  }, HEARTBEAT_MS);
  /** The hard stop: the frame leaves the page, so nothing of the widget runs in this page again. */
  function end(reason) {
    ended = Object.freeze({ reason, silentMs: Math.round(silentMs), at: Date.now() });
    state.ended = ended;
    View.clearInterval(beat);
    View.removeEventListener("message", onMessage);
    if (moveTimer) View.clearTimeout(moveTimer);
    frame.removeAttribute("srcdoc");
    frame.remove();
    for (const done of waiting.values()) done(null);
    waiting.clear();
    if (!ready) readyDone({ ok: false, error: `ended: ${reason}` });
    changeListeners.clear();
    escapeListeners.clear();
    if (typeof declare.onEnd === "function") { try { declare.onEnd(ended); } catch {} }
    for (const listener of [...endListeners]) { try { listener(ended); } catch {} }
    endListeners.clear();
  }
  // Pointer moves: at most POINTER_MOVES_PER_SECOND; the newest waiting move goes at the next turn, and before any other
  // pointer input, so the widget sees the pointer where it was when it pressed or released.
  let lastMove = -1e9, waitingMove = null, moveTimer = 0;
  const sendMove = () => {
    if (moveTimer) { View.clearTimeout(moveTimer); moveTimer = 0; }
    if (!waitingMove) return;
    const [x, y] = waitingMove;
    waitingMove = null;
    lastMove = View.performance.now();
    state.sent.move += 1;
    post({ type: "pointer", kind: "move", x, y });
  };
  function pointer(kind, x, y, extra = {}) {
    if (!POINTER_KINDS.has(kind)) return false;
    const px = Number(x) || 0, py = Number(y) || 0;
    if (kind === "move") {
      waitingMove = [px, py];
      const wait = 1000 / POINTER_MOVES_PER_SECOND - (View.performance.now() - lastMove);
      if (wait <= 0) sendMove();
      else if (!moveTimer) moveTimer = View.setTimeout(sendMove, wait);
      return true;
    }
    sendMove();
    state.sent[kind] += 1;
    post({ type: "pointer", kind, x: px, y: py, ...(kind === "wheel" ? { deltaX: Number(extra.deltaX) || 0, deltaY: Number(extra.deltaY) || 0 } : {}) });
    return true;
  }
  controller = {
    key, element: frame, declare, state,
    ready: () => readyPromise,
    /** The widget's size now, { width, height } in CSS pixels. */
    size: () => ({ ...shownSize }),
    /** Gives the running widget another size, in place: no reload, its state stays. true when the size changed. */
    resize(next) {
      const width = Math.max(1, Math.min(DECLARE_MAX_SIDE, Math.round(Number(next && next.width)) || 1));
      const height = Math.max(1, Math.min(DECLARE_MAX_SIDE, Math.round(Number(next && next.height)) || 1));
      if (width === shownSize.width && height === shownSize.height) return false;
      shownSize = { width, height };
      state.resizes += 1;
      frame.style.width = `${width}px`;
      frame.style.height = `${height}px`;
      post({ type: "resize", width, height });
      for (const listener of [...changeListeners]) { try { listener(); } catch {} }
      return true;
    },
    /** An ImageBitmap of the widget (its canvas, or its elements painted), or null. */
    snapshot() {
      const id = nextId++;
      return new Promise((resolve) => {
        waiting.set(id, resolve);
        View.setTimeout(() => { if (waiting.delete(id)) resolve(null); }, SNAPSHOT_MS);
        post({ type: "snapshot", id });
      });
    },
    /** A click at (x, y) in the widget's own pixels, as a visitor's pointer would make it. */
    click(x, y) { pointer("click", x, y); },
    /** Pointer input at (x, y) in the widget's own pixels: kind move (rate-limited), down, up, cancel, leave or click. */
    pointer,
    /** A wheel turn at (x, y) in the widget's own pixels. */
    wheel(x, y, deltaX, deltaY) { return pointer("wheel", x, y, { deltaX, deltaY }); },
    /** A key going down or up: { key, code, shiftKey, altKey, ctrlKey, metaKey, repeat }, from the host's keyboard path. */
    key(kind, init = {}) {
      state.sent.key += 1;
      post({ type: "key", kind: kind === "up" ? "up" : "down", key: String(init.key || ""), code: String(init.code || ""),
        shiftKey: !!init.shiftKey, altKey: !!init.altKey, ctrlKey: !!init.ctrlKey, metaKey: !!init.metaKey, repeat: !!init.repeat });
      return true;
    },
    /** listener() after each change note from the widget. -> unsubscribe */
    onChange(listener) { changeListeners.add(listener); return () => changeListeners.delete(listener); },
    /** listener() when the visitor types Escape inside the frame (it holds the keyboard). -> unsubscribe */
    onEscape(listener) { escapeListeners.add(listener); return () => escapeListeners.delete(listener); },
    message(topic, payload) {
      if (ready && ready.ok) post({ type: "message", topic, payload });
      else {
        if (pendingMessages.length >= 64) pendingMessages.shift();
        pendingMessages.push({ topic, payload });
      }
    },
    /** Gives the widget the keyboard: the host's frame, then the widget's own frame inside it. */
    focus() {
      frame.focus();
      const target = widgetWindow();
      if (target) { try { target.focus(); } catch {} }
    },
    /** Why the host ended the widget over its time budget ({ reason: "stalled" | "start", silentMs, at }), or null. */
    ended: () => ended,
    /** listener(ended) when the host ends the widget over its time budget. -> unsubscribe */
    onEnd(listener) { endListeners.add(listener); return () => endListeners.delete(listener); },
    dispose() {
      View.removeEventListener("message", onMessage);
      View.clearInterval(beat);
      if (moveTimer) View.clearTimeout(moveTimer);
      changeListeners.clear();
      escapeListeners.clear();
      endListeners.clear();
      frame.remove();
      for (const done of waiting.values()) done(null);
      waiting.clear();
    },
  };
  return controller;
}

const FRAMES = new WeakMap();
/**
 * The page's Declare frames, one per extension key, shared by the page panel and the card in the world so both show the
 * one running widget. open(key, declare, size) makes the frame once (a new `declare` replaces it; the same `declare` at
 * another size resizes the running frame, DW-07); get(key); values(); close(key).
 */
export function declareFramesOf(doc) {
  if (FRAMES.has(doc)) return FRAMES.get(doc);
  const frames = new Map();
  const endedWidgets = new WeakMap();
  const listeners = new Set();
  const told =() => { for (const listener of [...listeners]) { try { listener(); } catch {} } };
  const api = {
    open(key, declare, size) {
      const had = frames.get(key);
      if (had && had.declare === declare) { if (size) had.resize(size); return had; }
      if (had) had.dispose();
      // A widget the host ended over its time budget is not started again (a refresh queued before the end may ask).
      if (endedWidgets.has(declare)) return endedWidgets.get(declare);
      const made = createDeclareFrame(doc, key, declare, size);
      frames.set(key, made);
      // A frame the host ended over its time budget is gone (DW-03): it leaves the list.
      made.onEnd(() => { endedWidgets.set(declare, made); if (frames.get(key) === made && frames.delete(key)) told(); });
      told();
      return made;
    },
    get: (key) => frames.get(key) || null,
    values: () => [...frames.values()],
    close(key) { const had = frames.get(key); if (had) had.dispose(); if (frames.delete(key)) told(); },
    /** listener() when a frame is made or closed. -> unsubscribe */
    subscribe(listener) { listeners.add(listener); return () => listeners.delete(listener); },
  };
  FRAMES.set(doc, api);
  // For checks and the showing script only (like __wowExtensions): the page's running Declare frames.
  if (doc.defaultView) doc.defaultView.__ueDeclareFrames = api;
  return api;
}

export default { DECLARE_BINDING, DECLARE_HOST_RUNTIMES, loadDeclareHostRuntime, loadDeclareExtension, declareFrameDocument, declareFramesOf, isPackedDeclare };
