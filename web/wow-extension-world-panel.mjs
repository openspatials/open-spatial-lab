// web/wow-extension-world-panel.mjs
//
// Glances and the card in the world (Lab packet QD-3B). The page glance list and the page panel stay as they are: they
// are the form keyboard and assistive tools use. This file paints pictures for surfaces in the world and maps a point
// on a picture back to what is drawn there; the surfaces themselves are Scene entities (web/wow-extension-world-entities.mjs).
//
//   - paintGlance(document, glance): the glance mark's picture, painted by the host from the glance's signed data (two
//     lines, the icon, the state word). Text is drawn as text with the canvas; nothing of it is markup.
//   - createCardPainter(document): the card's picture. The same filtered document the page panel shows (the panel board's
//     parts, web/wow-extension-panel.mjs) is built with buildPanel into a frame with no scripts, kept off screen and laid
//     out at 320 by 200, then painted through an SVG foreignObject image from a data: URL onto a canvas and read back as
//     RGBA rows, top to bottom. A Blob URL would taint the canvas in Chrome and WebKit, so the picture is a data: URL
//     only. The host frame (label, question mark, close) is painted by the host above the document, outside its area;
//     a document taller than the card shows its top and the host's "more" mark (scrolling stays on the page). A refused
//     document paints nothing of its own: the host's plain "not shown" card instead.
//   - pointOnCard(uv): turns a select event's uv ([0, 0] top left, u right, v down: contract section 15.5) into the host
//     frame's control or a point in the laid-out document, where controlAt finds the control the page panel would.
//   - createWorldCard({ document, board, drawing, carrierOf, onHelp }): one card at a time, the card of the extension
//     the visitor selected, following the panel board: one paint per panel-set the board takes (the host limits
//     panel-set to four a second; no paint on a timer), closing removes the surface and frees its image. A select on the
//     surface runs the page panel's action path: the board sends the control's click or change to the owning
//     attachment and counts the click in the card. The extension cannot tell a world click from a page click.
//   - A Declare widget's card (web/wow-extension-declare.mjs) is a snapshot of its running
//     frame, painted again when the widget sends a change note (at most DECLARE_PAINTS_PER_SECOND; nothing while it is
//     still). It takes real input through pointer(key, kind, uv), wheel(key, uv, dx, dy) and key(kind, init), which the
//     page's card input (web/wow-extension-pointer.mjs attachCardInput) calls: a press on the widget's area hands the
//     widget the point in its own pixels and gives the card the keyboard (engaged; a ring is painted round it); moves
//     while pressed are a drag, even off the card; the wheel and keys reach the widget only while the card is engaged.
//     blur() ends that (Escape, a press elsewhere, focus on the page, the card closing). When the widget focuses its own
//     text field the browser may hand the keyboard to the widget's frame itself; Escape typed there comes back as the
//     frame's escape note, and the card then lets go and takes the keyboard back to the page.
//     Sizes (DW-07): the card follows the one widget's size, the card (320 by 200) or the full panel (640 by 480). The
//     picture is the widget's size plus the host's strip, and the strip carries the host's Open control (card to full) or
//     Back control (full to card). A uv is turned into widget pixels by the layout of the picture last painted, so a
//     click lands where the visitor sees it at either size. A new size makes a new surface of the new size.
//   - An extension's own surfaces (DW-09): the surfaces its signed carrier asks for beside the card (surfacesOf(key),
//     checked by web/wow-extension-manifest-adapter.mjs checkSurfaces) show the same picture as the card, strip and all,
//     each at its own size in metres: on the carrying node (turned to the viewer, or fixed), or kept in front of the
//     viewer (attached to an anchor whose transform the application hands in with placeViewer, the viewer's pose). They
//     come and go with the card, and every paint writes them too. Each is selectable with the card's role: a uv maps
//     to the same point of the picture on any of them, so a click, a drag or a key lands as it would on the card.
import { buildPanel, controlAt, FRAME_DOCUMENT, kindOf } from "./wow-extension-panel.mjs";
import { DEFAULT_GLANCE_ICON, GLANCE_ICONS } from "./wow-extension-glance.mjs";
import { PANEL_SIZES } from "./wow-extension-panel-profile.mjs";
import { declareFramesOf } from "./wow-extension-declare.mjs";
import { getSurfaceMode, paintRubberGlanceCanvas, paintRubberStripCanvas } from "./wow-extension-rubber-canvas.mjs";

/** At most this many paints a second of a Declare card in the world; it is painted only after the widget changed. */
export const DECLARE_PAINTS_PER_SECOND = 20;

/** The card's document area (CSS pixels) and the host's strip above it. The picture is 320 by 232. */
export const WORLD_CARD = Object.freeze({ width: PANEL_SIZES.card.width, height: PANEL_SIZES.card.height, header: 32 });
/** The glance mark's picture in CSS pixels. */
export const WORLD_GLANCE = Object.freeze({ width: 256, height: 64 });
/** Where the host frame's controls are painted on the card's picture: [left, top, width, height]. */
export const CARD_FRAME_CONTROLS = Object.freeze({ help: Object.freeze([248, 4, 30, 24]), close: Object.freeze([284, 4, 30, 24]) });
const PICTURE_HEIGHT = WORLD_CARD.header + WORLD_CARD.height;
/** The layout of a card picture whose document area is width by height: { width, height, header }. */
export const cardLayout = (width, height) => (width === WORLD_CARD.width && height === WORLD_CARD.height ? WORLD_CARD
  : Object.freeze({ width, height, header: WORLD_CARD.header }));
/**
 * The host's controls on a card picture's strip, kept to its right edge: the question mark, close and, for a Declare
 * widget, the size control `size` ("open" or "back", or null for none). The plain card's are CARD_FRAME_CONTROLS.
 */
export function cardFrameControls(layout = WORLD_CARD, size = null) {
  if (layout === WORLD_CARD && !size) return CARD_FRAME_CONTROLS;
  const right = layout.width;
  return Object.freeze({ ...(size === "open" || size === "back" ? { [size]: Object.freeze([right - 130, 4, 52, 24]) } : {}),
    help: Object.freeze([right - 72, 4, 30, 24]), close: Object.freeze([right - 36, 4, 30, 24]) });
}
const CONTROL_TEXT = Object.freeze({ help: "?", close: "×", open: "Open", back: "Back" });
const DOCUMENT_STYLE = "margin:0;padding:0;width:320px;height:200px;overflow:hidden;box-sizing:border-box;"
  + "font:14px/1.4 'SF Pro Text',-apple-system,BlinkMacSystemFont,Inter,system-ui,sans-serif;color:#f4f7fc;background:rgba(14,18,28,0.96);";
/** The anchor entity viewer-anchored surfaces attach to; the application places it (placeViewer). */
export const VIEWER_ANCHOR = "ue-viewer";
const IDENTITY_POSE = Object.freeze({ translation: Object.freeze([0, 0, 0]), rotation: Object.freeze([0, 0, 0, 1]), scale: Object.freeze([1, 1, 1]) });
const COLORS = Object.freeze({ accent: "#bfe6cf", dim: "#d2dce8", plain: "#131926" });
const xmlText = (text) => String(text).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

function canvasOf(doc, width, height) {
  const canvas = doc.createElement("canvas");
  canvas.width = width;
  canvas.height = height;
  return canvas;
}
function rounded(pen, x, y, width, height, radius) {
  pen.beginPath();
  pen.moveTo(x + radius, y);
  pen.arcTo(x + width, y, x + width, y + height, radius);
  pen.arcTo(x + width, y + height, x, y + height, radius);
  pen.arcTo(x, y + height, x, y, radius);
  pen.arcTo(x, y, x + width, y, radius);
  pen.closePath();
}
const pixelsOf = (pen, width, height) => pen.getImageData(0, 0, width, height).data;

/**
 * The glance mark's picture: { width, height, pixels } (RGBA rows, top to bottom; a new array each call). `glance` is
 * { line1, line2, icon, state, surface?, world? }; `state` is the word the page glance shows (its action, or state).
 */
export function paintGlance(doc, { line1 = "", line2 = "", icon = DEFAULT_GLANCE_ICON, state = "", surface = null, world = null } = {}) {
  const { width, height } = WORLD_GLANCE;
  const canvas = canvasOf(doc, width, height), pen = canvas.getContext("2d");
  const known = Object.hasOwn(GLANCE_ICONS, icon) ? icon : DEFAULT_GLANCE_ICON;
  const mode = getSurfaceMode(doc);
  paintRubberGlanceCanvas(pen, {
    width,
    height,
    line1,
    line2,
    iconPath: GLANCE_ICONS[known],
    iconName: known,
    state,
    surface: surface || mode.surface,
    world: world || mode.world,
  });
  return { width, height, pixels: pixelsOf(pen, width, height) };
}

/** The host's strip above the document: the extension's label and the host's controls (cardFrameControls). */
function paintStrip(pen, label, layout = WORLD_CARD, controls = CARD_FRAME_CONTROLS, mode = { surface: "page", world: "night" }) {
  paintRubberStripCanvas(pen, {
    label,
    layout,
    controls,
    controlText: CONTROL_TEXT,
    surface: mode.surface,
    world: mode.world,
  });
}
function paintMore(pen) {
  const x = WORLD_CARD.width - 58, y = PICTURE_HEIGHT - 24;
  rounded(pen, x, y, 52, 18, 9);
  pen.fillStyle = "rgba(24, 30, 44, 0.86)";
  pen.fill();
  pen.strokeStyle = "rgba(255, 255, 255, 0.42)";
  pen.lineWidth = 0.85;
  pen.stroke();
  pen.fillStyle = "#ffffff";
  pen.font = "600 11px -apple-system, BlinkMacSystemFont, Inter, system-ui, sans-serif";
  pen.textAlign = "center";
  pen.textBaseline = "middle";
  pen.fillText("more", x + 26, y + 9.5);
  pen.textAlign = "left";
}
/** The host's plain card, for a document the filter refused: nothing of the document is painted. */
function paintPlain(pen, layout = WORLD_CARD) {
  pen.fillStyle = COLORS.plain;
  pen.fillRect(0, layout.header, layout.width, layout.height);
  pen.fillStyle = "#ffffff";
  pen.font = "600 16px -apple-system, BlinkMacSystemFont, Inter, system-ui, sans-serif";
  pen.textBaseline = "middle";
  pen.fillText("Not shown", 16, WORLD_CARD.header + 40);
  pen.fillStyle = COLORS.dim;
  pen.font = "13px -apple-system, BlinkMacSystemFont, Inter, system-ui, sans-serif";
  pen.fillText("The page panel says why.", 16, WORLD_CARD.header + 66);
}

/**
 * The point on a card's picture a uv names: { area: "frame", control } or { area: "document", x, y } or null.
 * `layout` and `controls` are the picture's (cardLayout, cardFrameControls); the plain card's by default.
 */
export function pointOnCard(uv, layout = WORLD_CARD, controls = CARD_FRAME_CONTROLS) {
  if (!Array.isArray(uv) || uv.length !== 2 || !uv.every(Number.isFinite)) return null;
  const pictureHeight = layout.header + layout.height;
  const x = uv[0] * layout.width, y = uv[1] * pictureHeight;
  if (x < 0 || y < 0 || x > layout.width || y > pictureHeight) return null;
  if (y < layout.header) {
    for (const [control, [left, top, width, height]] of Object.entries(controls)) {
      if (x >= left && x <= left + width && y >= top && y <= top + height) return { area: "frame", control };
    }
    return { area: "frame", control: null };
  }
  return { area: "document", x, y: y - layout.header };
}

/**
 * The card painter of one page: an off-screen frame with no scripts that lays the card document out at 320 by 200.
 * paint({ label, parts, refused }) -> Promise<{ width, height, pixels, more }>; controlAt(x, y) finds the control of the
 * last painted document; dispose() removes the frame.
 */
export function createCardPainter(doc) {
  const View = doc.defaultView;
  const frame = doc.createElement("iframe");
  frame.setAttribute("sandbox", "allow-same-origin");
  frame.setAttribute("aria-hidden", "true");
  frame.setAttribute("tabindex", "-1");
  frame.setAttribute("title", "Extension card for the world");
  frame.setAttribute("data-testid", "ue-world-card-frame");
  frame.setAttribute("style", `position:fixed;left:-10000px;top:0;width:${WORLD_CARD.width}px;height:${WORLD_CARD.height}px;border:0;pointer-events:none;`);
  const loaded = new Promise((resolve) => frame.addEventListener("load", () => resolve(), { once: true }));
  frame.setAttribute("srcdoc", FRAME_DOCUMENT);
  (doc.body || doc.documentElement).append(frame);
  let frameDoc = null, laidOut = null;

  async function layout(parts) {
    await loaded;
    if (!frameDoc) frameDoc = frame.contentDocument;
    for (const old of frameDoc.querySelectorAll("[data-ue-panel-style]")) old.remove();
    frameDoc.body.replaceChildren();
    buildPanel({ doc: frameDoc, root: frameDoc.body, head: frameDoc.head }, parts);
    const images = [...frameDoc.querySelectorAll("img")].filter((image) => !image.complete);
    if (images.length) await Promise.all(images.map((image) => image.decode().catch(() => {})));
    laidOut = parts;
  }
  /** The laid-out document as an SVG picture: its rules, read back from the style sheet, and its tree, as XHTML. */
  function markup() {
    const rules = [...frameDoc.querySelectorAll("style[data-ue-panel-style]")]
      .flatMap((style) => (style.sheet ? [...style.sheet.cssRules].map((rule) => rule.cssText) : [])).join("\n");
    const serializer = new frameDoc.defaultView.XMLSerializer();
    const tree = [...frameDoc.body.childNodes].map((node) => serializer.serializeToString(node)).join("");
    return `<svg xmlns="http://www.w3.org/2000/svg" width="${WORLD_CARD.width}" height="${WORLD_CARD.height}">`
      + `<foreignObject x="0" y="0" width="${WORLD_CARD.width}" height="${WORLD_CARD.height}">`
      + `<div xmlns="http://www.w3.org/1999/xhtml" style="${DOCUMENT_STYLE}"><style>${xmlText(rules)}</style>${tree}</div>`
      + "</foreignObject></svg>";
  }
  async function picture(svg) {
    const image = new View.Image();
    image.decoding = "sync";
    image.src = `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`;
    await image.decode();
    return image;
  }

  return {
    frame,
    async paint({ label = "", parts = null, refused = null } = {}) {
      const canvas = canvasOf(doc, WORLD_CARD.width, PICTURE_HEIGHT), pen = canvas.getContext("2d");
      let more = false;
      if (parts && !refused) {
        await layout(parts);
        const area = frameDoc.scrollingElement || frameDoc.documentElement;
        more = area.scrollHeight > WORLD_CARD.height + 1;
        pen.drawImage(await picture(markup()), 0, WORLD_CARD.header, WORLD_CARD.width, WORLD_CARD.height);
      } else {
        laidOut = null;
        if (frameDoc) frameDoc.body.replaceChildren();
        paintPlain(pen);
      }
      paintStrip(pen, label, WORLD_CARD, CARD_FRAME_CONTROLS, getSurfaceMode(doc));
      if (more) paintMore(pen);
      return { width: WORLD_CARD.width, height: PICTURE_HEIGHT, pixels: pixelsOf(pen, WORLD_CARD.width, PICTURE_HEIGHT), more };
    },
    /**
     * A Declare widget's card: a snapshot of its running frame (web/wow-extension-declare.mjs) under the host's strip,
     * at the widget's size now (the card's or the full panel's); `focused` paints the host's ring round the widget's
     * area (the card holds the keyboard); `size` is the strip's size control ("open", "back" or null). The result
     * carries the picture's layout and controls, which map a uv back (pointOnCard).
     */
    async paintDeclare({ label = "", running = null, focused = false, size = null } = {}) {
      const now = running && typeof running.size === "function" ? running.size() : WORLD_CARD;
      const layout = cardLayout(now.width, now.height), controls = cardFrameControls(layout, size);
      const pictureHeight = layout.header + layout.height;
      const canvas = canvasOf(doc, layout.width, pictureHeight), pen = canvas.getContext("2d");
      laidOut = null;
      const bitmap = running ? await running.snapshot() : null;
      if (bitmap) {
        pen.fillStyle = COLORS.plain;
        pen.fillRect(0, layout.header, layout.width, layout.height);
        pen.drawImage(bitmap, 0, layout.header, layout.width, layout.height);
        if (typeof bitmap.close === "function") bitmap.close();
      } else paintPlain(pen, layout);
      if (bitmap && focused) {
        pen.strokeStyle = COLORS.accent;
        pen.lineWidth = 2;
        pen.strokeRect(1, layout.header + 1, layout.width - 2, layout.height - 2);
      }
      paintStrip(pen, label, layout, controls, getSurfaceMode(doc));
      return { width: layout.width, height: pictureHeight, pixels: pixelsOf(pen, layout.width, pictureHeight), more: false, declare: !!bitmap, layout, controls };
    },
    /** The control under (x, y) of the last painted document (document pixels), or null. */
    controlAt(x, y) { return laidOut && frameDoc ? controlAt(frameDoc, x, y) : null; },
    dispose() { frame.remove(); },
  };
}

/**
 * What a click on a control of the card in the world does to it, as the page panel's click does: a button sends click;
 * a checkbox toggles and sends change with its state; a range takes the value under the point and sends change; the
 * text field is typed into on the page only. -> { event, value? } or null.
 */
export function actOnCardControl(control, x) {
  if (!control || control.disabled) return null;
  const kind = kindOf(control);
  if (kind === "button") return { event: "click" };
  if (kind === "checkbox") {
    control.checked = !control.checked;
    control.toggleAttribute("checked", control.checked);
    return { event: "change", value: control.checked };
  }
  if (kind === "range") {
    const box = control.getBoundingClientRect();
    const min = Number(control.min || 0), max = Number(control.max || 100);
    const ratio = box.width > 0 ? Math.min(1, Math.max(0, (x - box.left) / box.width)) : 0;
    const before = control.value;
    control.value = String(min + ratio * (max - min));
    control.setAttribute("value", control.value);
    return control.value === before ? null : { event: "change", value: control.value };
  }
  return null;
}

/**
 * createWorldCard({ document, board, drawing, carrierOf, isMounted, onHelp }) -> { press(key, uv), shown(), paints,
 * ready(), dispose(), and for a Declare card: declareShown(), declareLayout(), pointer(key, kind, uv), wheel(key, uv,
 * dx, dy), key(kind, init), engaged(), blur() }. `drawing` is the extension layer's Scene drawing; `carrierOf(key)` the ref of
 * the node that carries that extension; `isMounted(key)` whether it runs. `onHelp(key)` opens the Extensions panel at it.
 * `surfacesOf(key)` gives the extension's own surfaces (DW-09); placeViewer(pose) takes the viewer's pose for those kept
 * in front of the viewer, and shown() lists them.
 */
export function createWorldCard({ document: doc, board, drawing, carrierOf, isMounted = () => true, onHelp = null, surfacesOf = () => [] }) {
  const painter = createCardPainter(doc);
  let surface = null, surfaceSize = [0, 0], shownKey = null, paintedSets = -1, disposed = false;
  // The extension's own surfaces shown with the card: name -> { surface, size, spec }; the viewer's anchor, made when a
  // surface needs it, and the viewer's pose last handed in.
  const extras = new Map();
  let anchor = null, viewerPose = IDENTITY_POSE;
  let pending = Promise.resolve();
  const counts = { paints: 0, writes: 0, declarePaints: 0, surfaceWrites: 0 };
  const View = doc.defaultView;
  let again = null;
  const later = (ms) => { if (!again && !disposed) again = View.setTimeout(() => { again = null; refresh(); }, ms); };
  // A Declare card: the running frame it follows and its change notes, whether the widget changed since the last
  // paint, when it was last painted, whether the card holds the keyboard, and the pointer's state on it.
  const frames = declareFramesOf(doc);
  let watched = null, unwatch = null, changed = false, lastDeclarePaint = -1e9;
  let engaged = false, pressing = false, hovering = false, lastPoint = [0, 0];
  // The layout and controls of the Declare picture last painted (a uv maps back through them), and its size control.
  let drawn = { layout: WORLD_CARD, controls: CARD_FRAME_CONTROLS, size: null };
  const sizeControlOf = (card) => (card.view === "full" ? "back" : card.hasFull ? "open" : null);
  function watch(running) {
    if (watched === running) return;
    if (unwatch) unwatch();
    watched = running;
    unwatch = null;
    changed = true;
    if (!running) return;
    const unchange = running.onChange(() => { changed = true; refresh(); });
    const unescape = running.onEscape(() => {
      if (!engaged) return;
      setEngaged(false);
      if (doc.activeElement === running.element) running.element.blur();
    });
    unwatch = () => { unchange(); unescape(); };
    running.ready().then(() => { if (watched === running) { changed = true; refresh(); } });
  }

  function dropExtras() {
    for (const extra of extras.values()) extra.surface.remove();
    extras.clear();
    if (anchor) { anchor.remove(); anchor = null; }
  }
  /** The extension's own surfaces for `key`, each painted with `painted` (the card's picture); made or remade to size. */
  function writeExtras(key, painted) {
    const specs = surfacesOf(key) || [];
    for (const [name, extra] of [...extras]) {
      if (specs.some((spec) => spec.name === name) && extra.size[0] === painted.width && extra.size[1] === painted.height) continue;
      extra.surface.remove();
      extras.delete(name);
    }
    for (const spec of specs) {
      let extra = extras.get(spec.name);
      if (!extra) {
        const viewer = spec.anchor === "viewer";
        if (viewer && !anchor) anchor = drawing.addAnchor(VIEWER_ANCHOR, viewerPose);
        extra = { spec, size: [painted.width, painted.height],
          surface: drawing.addSurface(`ue-surface:${key}:${spec.name}`, { attach: viewer ? anchor.ref : carrierOf(key), translation: [...spec.offset],
            widthPx: painted.width, heightPx: painted.height, metresPerPixel: spec.width / painted.width, curve: spec.curve || null,
            billboard: !viewer && spec.facing !== "fixed" ? { axis: [0, 1, 0] } : null, ue: { role: "card", key, surface: spec.name } }) };
        extras.set(spec.name, extra);
      }
      extra.surface.write(painted.pixels);
      counts.surfaceWrites += 1;
    }
    if (anchor && ![...extras.values()].some((extra) => extra.spec.anchor === "viewer")) { anchor.remove(); anchor = null; }
  }
  function close() {
    if (again) { View.clearTimeout(again); again = null; }
    if (surface) surface.remove();
    surface = null;
    dropExtras();
    shownKey = null;
    paintedSets = -1;
    drawn = { layout: WORLD_CARD, controls: CARD_FRAME_CONTROLS, size: null };
    watch(null);
    engaged = pressing = hovering = false;
  }
  async function follow() {
    if (disposed) return;
    const key = board.selected;
    const card = key !== null && key !== undefined && isMounted(key) ? board.cardOf(key) : null;
    const wanted = card && (card.parts || card.refused) ? card : null;
    if (!wanted) { close(); return; }
    if (shownKey !== key) close();
    const declare = !wanted.refused && wanted.parts && wanted.parts.declare;
    // A Declare widget is painted from its running frame, again only after a change note (or the ring changing). The
    // page panel makes the frame; frames.subscribe calls back when it has.
    const running = declare ? frames.get(key) : null;
    if (declare && !running) return;
    const sizeControl = declare ? sizeControlOf(wanted) : null;
    if (declare) {
      watch(running);
      if (shownKey === key && !changed && drawn.size === sizeControl) return;
      const wait = 1000 / DECLARE_PAINTS_PER_SECOND - (View.performance.now() - lastDeclarePaint);
      if (wait > 0) { later(wait); return; }
      changed = false;
      lastDeclarePaint = View.performance.now();
    } else if (shownKey === key && paintedSets === wanted.sets) return;
    const painted = declare
      ? await painter.paintDeclare({ label: wanted.label, running, focused: engaged, size: sizeControl })
      : await painter.paint({ label: wanted.label, parts: wanted.refused ? null : wanted.parts, refused: wanted.refused });
    if (declare) counts.declarePaints += 1;
    counts.paints += 1;
    if (disposed || board.selected !== key) return;
    // A Declare widget at another size: a new surface of the new size (a surface's image keeps its size).
    if (surface && (surfaceSize[0] !== painted.width || surfaceSize[1] !== painted.height)) { surface.remove(); surface = null; }
    // The surface begins clear (contract section 15.6); every paint, the first too, is one writeImage.
    if (!surface) {
      surface = drawing.addSurface(`ue-card:${key}`, { attach: carrierOf(key), translation: [0, 1.65, 0], widthPx: painted.width, heightPx: painted.height,
        billboard: { axis: [0, 1, 0] }, ue: { role: "card", key } });
      surfaceSize = [painted.width, painted.height];
    }
    if (declare) drawn = { layout: painted.layout, controls: painted.controls, size: sizeControl };
    surface.write(painted.pixels);
    counts.writes += 1;
    writeExtras(key, painted);
    shownKey = key;
    paintedSets = wanted.sets;
  }
  const refresh = () => { pending = pending.then(follow).catch(() => {}); return pending; };
  const unsubscribe = board.subscribe(refresh);
  const unsubscribeFrames = frames.subscribe(refresh);
  refresh();

  /** The running frame of the Declare card shown for `key`, or null. */
  const runningOf = (key) => {
    if (disposed || key === null || key === undefined || key !== shownKey) return null;
    const card = board.cardOf(key);
    return card && card.parts && card.parts.declare ? frames.get(key) : null;
  };
  /** A uv as a point in the widget's own pixels (at the size last painted), held to its area (a drag may leave the card). */
  const heldPoint = (uv) => {
    if (!Array.isArray(uv) || uv.length !== 2 || !uv.every(Number.isFinite)) return lastPoint;
    const { width, height, header } = drawn.layout;
    const x = Math.min(width - 1, Math.max(0, uv[0] * width));
    const y = Math.min(height - 1, Math.max(0, uv[1] * (header + height) - header));
    return [x, y];
  };
  /** A uv on the Declare picture last painted (pointOnCard by its layout and controls). */
  const declarePoint = (uv) => pointOnCard(uv, drawn.layout, drawn.controls);
  function setEngaged(value) {
    if (engaged === value) return;
    engaged = value;
    changed = true;
    refresh();
  }

  return {
    counts,
    shown: () => (surface ? { key: shownKey, id: surface.id, image: surface.image,
      surfaces: [...extras].map(([name, extra]) => ({ name, id: extra.surface.id, anchor: extra.spec.anchor, width: extra.spec.width })) } : null),
    /** The viewer's pose ({ translation, rotation, scale }) for surfaces kept in front of the viewer; written only when one shows. */
    placeViewer(pose) {
      if (disposed || !pose) return false;
      viewerPose = pose;
      return anchor ? anchor.place(pose) : false;
    },
    ready: () => pending,
    /** A select on the card's surface at `uv`: the host frame's control, or the document's, by the page's action path. */
    press(key, uv) {
      if (disposed || key !== shownKey) return false;
      const shownCard = board.cardOf(key);
      const point = shownCard && shownCard.parts && shownCard.parts.declare ? declarePoint(uv) : pointOnCard(uv);
      if (!point) return false;
      if (point.area === "frame") {
        if (point.control === "close") { board.dismiss(); return true; }
        if (point.control === "open") { board.click(key); return true; }
        if (point.control === "back") { board.back(key); return true; }
        if (point.control === "help" && typeof onHelp === "function") { onHelp(key); return true; }
        return false;
      }
      const card = board.cardOf(key);
      const running = card && card.parts && card.parts.declare ? declareFramesOf(doc).get(key) : null;
      if (running) {
        // The widget hit-tests its own click: the host hands it the point in its own pixels. Its change note repaints.
        running.click(point.x, point.y);
        return true;
      }
      const control = painter.controlAt(point.x, point.y);
      const action = control ? actOnCardControl(control, point.x) : null;
      if (action && control.id) board.send(key, { size: "card", id: control.id, event: action.event, ...(action.value === undefined ? {} : { value: action.value }) });
      board.click(key);
      return true;
    },
    /** The Declare card shown, { key, id, ids, frame } (ids: the card's and the extension's own surfaces; frame: its widget's frame element), or null. */
    declareShown() {
      const running = surface ? runningOf(shownKey) : null;
      return running ? { key: shownKey, id: surface.id, ids: [surface.id, ...[...extras.values()].map((extra) => extra.surface.id)], frame: running.element } : null;
    },
    /**
     * Pointer input on a Declare card at `uv` (as press): kind "down" on the widget's area presses there and engages the
     * card; "move" while pressed drags (held to the widget's area), otherwise hovers ("leave" when it leaves the area);
     * "up" and "cancel" end a press. true when the widget took it.
     */
    pointer(key, kind, uv) {
      const running = runningOf(key);
      if (!running) return false;
      const point = declarePoint(uv);
      const onWidget = !!point && point.area === "document";
      if (kind === "down") {
        if (!onWidget) return false;
        pressing = hovering = true;
        lastPoint = [point.x, point.y];
        setEngaged(true);
        return running.pointer("down", point.x, point.y);
      }
      if (kind === "up" || kind === "cancel") {
        if (!pressing) return false;
        pressing = false;
        lastPoint = onWidget ? [point.x, point.y] : heldPoint(uv);
        return running.pointer(kind, lastPoint[0], lastPoint[1]);
      }
      if (kind === "move") {
        if (pressing) { lastPoint = heldPoint(uv); return running.pointer("move", lastPoint[0], lastPoint[1]); }
        if (onWidget) { hovering = true; return running.pointer("move", point.x, point.y); }
      }
      if ((kind === "move" || kind === "leave") && hovering && !pressing) { hovering = false; running.pointer("leave", lastPoint[0], lastPoint[1]); }
      return false;
    },
    /** A wheel turn on an engaged Declare card's widget area. true when the widget took it. */
    wheel(key, uv, deltaX, deltaY) {
      const running = engaged ? runningOf(key) : null;
      const point = running ? declarePoint(uv) : null;
      if (!point || point.area !== "document") return false;
      return running.wheel(point.x, point.y, deltaX, deltaY);
    },
    /** A key from the host's keyboard path, for an engaged Declare card. true when the widget took it. */
    key(kind, init) {
      const running = engaged ? runningOf(shownKey) : null;
      return running ? running.key(kind, init) : false;
    },
    /** The Declare picture last painted: { width, height, header, controls } (widget pixels; controls on the strip). */
    declareLayout: () => ({ ...drawn.layout, controls: { ...drawn.controls } }),
    /** Whether a Declare card holds the keyboard. */
    engaged: () => engaged && !!runningOf(shownKey),
    /** The card lets the keyboard go. */
    blur() { setEngaged(false); },
    dispose() {
      disposed = true;
      unsubscribe();
      unsubscribeFrames();
      close();
      if (again) View.clearTimeout(again);
      painter.dispose();
    },
  };
}

export default { paintGlance, createCardPainter, createWorldCard, pointOnCard, actOnCardControl, cardLayout, cardFrameControls, WORLD_CARD, WORLD_GLANCE, CARD_FRAME_CONTROLS };
