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
import { buildPanel, controlAt, FRAME_DOCUMENT, kindOf } from "./wow-extension-panel.mjs";
import { DEFAULT_GLANCE_ICON, GLANCE_ICONS } from "./wow-extension-glance.mjs";
import { PANEL_SIZES } from "./wow-extension-panel-profile.mjs";

/** The card's document area (CSS pixels) and the host's strip above it. The picture is 320 by 232. */
export const WORLD_CARD = Object.freeze({ width: PANEL_SIZES.card.width, height: PANEL_SIZES.card.height, header: 32 });
/** The glance mark's picture in CSS pixels. */
export const WORLD_GLANCE = Object.freeze({ width: 256, height: 64 });
/** Where the host frame's controls are painted on the card's picture: [left, top, width, height]. */
export const CARD_FRAME_CONTROLS = Object.freeze({ help: Object.freeze([248, 4, 30, 24]), close: Object.freeze([284, 4, 30, 24]) });
const PICTURE_HEIGHT = WORLD_CARD.header + WORLD_CARD.height;
const DOCUMENT_STYLE = "margin:0;padding:0;width:320px;height:200px;overflow:hidden;box-sizing:border-box;"
  + "font:14px/1.4 Inter,system-ui,sans-serif;color:#e9eef6;background:rgba(14,18,28,0.96);";
const COLORS = Object.freeze({ strip: "#0e121c", line: "#2a3346", text: "#e9eef6", dim: "#9aa6b8", accent: "#7ee0a8", button: "#1c2434", plain: "#141a26", glance: "rgba(14,18,28,0.92)" });
const xmlText = (text) => String(text).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

function canvasOf(doc, width, height) {
  const canvas = doc.createElement("canvas");
  canvas.width = width;
  canvas.height = height;
  return canvas;
}
/** Text cut to fit `width` pixels with an ellipsis. */
function fitted(pen, text, width) {
  const value = String(text || "");
  if (pen.measureText(value).width <= width) return value;
  let cut = value;
  while (cut.length && pen.measureText(`${cut}…`).width > width) cut = cut.slice(0, -1);
  return `${cut}…`;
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
 * { line1, line2, icon, state }; `state` is the word the page glance shows (its action, or the extension's state).
 */
export function paintGlance(doc, { line1 = "", line2 = "", icon = DEFAULT_GLANCE_ICON, state = "" } = {}) {
  const { width, height } = WORLD_GLANCE;
  const canvas = canvasOf(doc, width, height), pen = canvas.getContext("2d");
  pen.clearRect(0, 0, width, height);
  rounded(pen, 1, 1, width - 2, height - 2, 10);
  pen.fillStyle = COLORS.glance;
  pen.fill();
  pen.strokeStyle = COLORS.accent;
  pen.lineWidth = 2;
  pen.stroke();
  const known = Object.hasOwn(GLANCE_ICONS, icon) ? icon : DEFAULT_GLANCE_ICON;
  pen.save();
  pen.translate(12, 14);
  pen.scale(1.5, 1.5);
  pen.strokeStyle = COLORS.accent;
  pen.lineWidth = 1.8;
  pen.lineCap = "round";
  pen.lineJoin = "round";
  pen.stroke(new Path2D(GLANCE_ICONS[known]));
  pen.restore();
  pen.textBaseline = "middle";
  pen.font = "600 17px Inter, system-ui, sans-serif";
  pen.fillStyle = COLORS.text;
  const stateWidth = state ? Math.min(90, pen.measureText(state).width + 4) : 0;
  pen.fillText(fitted(pen, line1, width - 60 - stateWidth), 52, 22);
  pen.font = "14px Inter, system-ui, sans-serif";
  pen.fillStyle = COLORS.dim;
  pen.fillText(fitted(pen, line2, width - 60), 52, 44);
  if (state) {
    pen.font = "12px ui-monospace, monospace";
    pen.fillStyle = COLORS.accent;
    pen.textAlign = "right";
    pen.fillText(fitted(pen, state, 86), width - 10, 22);
    pen.textAlign = "left";
  }
  return { width, height, pixels: pixelsOf(pen, width, height) };
}

/** The host's strip above the document: the extension's label, the question mark and close. */
function paintStrip(pen, label) {
  pen.fillStyle = COLORS.strip;
  pen.fillRect(0, 0, WORLD_CARD.width, WORLD_CARD.header);
  pen.fillStyle = COLORS.line;
  pen.fillRect(0, WORLD_CARD.header - 1, WORLD_CARD.width, 1);
  pen.textBaseline = "middle";
  pen.font = "600 14px Inter, system-ui, sans-serif";
  pen.fillStyle = COLORS.text;
  pen.fillText(fitted(pen, label, CARD_FRAME_CONTROLS.help[0] - 16), 10, WORLD_CARD.header / 2);
  for (const [name, text] of [["help", "?"], ["close", "×"]]) {
    const [x, y, w, h] = CARD_FRAME_CONTROLS[name];
    rounded(pen, x, y, w, h, 5);
    pen.fillStyle = COLORS.button;
    pen.fill();
    pen.fillStyle = COLORS.text;
    pen.textAlign = "center";
    pen.font = "600 15px Inter, system-ui, sans-serif";
    pen.fillText(text, x + w / 2, y + h / 2 + 1);
    pen.textAlign = "left";
  }
}
function paintMore(pen) {
  const x = WORLD_CARD.width - 58, y = PICTURE_HEIGHT - 24;
  rounded(pen, x, y, 52, 18, 9);
  pen.fillStyle = "rgba(233,238,246,0.85)";
  pen.fill();
  pen.fillStyle = "#0e121c";
  pen.font = "600 11px Inter, system-ui, sans-serif";
  pen.textAlign = "center";
  pen.textBaseline = "middle";
  pen.fillText("more", x + 26, y + 9.5);
  pen.textAlign = "left";
}
/** The host's plain card, for a document the filter refused: nothing of the document is painted. */
function paintPlain(pen) {
  pen.fillStyle = COLORS.plain;
  pen.fillRect(0, WORLD_CARD.header, WORLD_CARD.width, WORLD_CARD.height);
  pen.fillStyle = COLORS.dim;
  pen.font = "600 16px Inter, system-ui, sans-serif";
  pen.textBaseline = "middle";
  pen.fillText("Not shown", 16, WORLD_CARD.header + 40);
  pen.font = "13px Inter, system-ui, sans-serif";
  pen.fillText("The page panel says why.", 16, WORLD_CARD.header + 66);
}

/** The point on the card's picture a uv names: { area: "frame", control } or { area: "document", x, y } or null. */
export function pointOnCard(uv) {
  if (!Array.isArray(uv) || uv.length !== 2 || !uv.every(Number.isFinite)) return null;
  const x = uv[0] * WORLD_CARD.width, y = uv[1] * PICTURE_HEIGHT;
  if (x < 0 || y < 0 || x > WORLD_CARD.width || y > PICTURE_HEIGHT) return null;
  if (y < WORLD_CARD.header) {
    for (const [control, [left, top, width, height]] of Object.entries(CARD_FRAME_CONTROLS)) {
      if (x >= left && x <= left + width && y >= top && y <= top + height) return { area: "frame", control };
    }
    return { area: "frame", control: null };
  }
  return { area: "document", x, y: y - WORLD_CARD.header };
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
      paintStrip(pen, label);
      if (more) paintMore(pen);
      return { width: WORLD_CARD.width, height: PICTURE_HEIGHT, pixels: pixelsOf(pen, WORLD_CARD.width, PICTURE_HEIGHT), more };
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
 * ready(), dispose() }. `drawing` is the extension layer's Scene drawing; `carrierOf(key)` the ref of the node that
 * carries that extension; `isMounted(key)` whether it runs. `onHelp(key)` opens the Extensions panel at it.
 */
export function createWorldCard({ document: doc, board, drawing, carrierOf, isMounted = () => true, onHelp = null }) {
  const painter = createCardPainter(doc);
  let surface = null, shownKey = null, paintedSets = -1, disposed = false;
  let pending = Promise.resolve();
  const counts = { paints: 0, writes: 0 };

  function close() {
    if (surface) surface.remove();
    surface = null;
    shownKey = null;
    paintedSets = -1;
  }
  async function follow() {
    if (disposed) return;
    const key = board.selected;
    const card = key !== null && key !== undefined && isMounted(key) ? board.cardOf(key) : null;
    const wanted = card && (card.parts || card.refused) ? card : null;
    if (!wanted) { close(); return; }
    if (shownKey !== key) close();
    if (shownKey === key && paintedSets === wanted.sets) return;
    const painted = await painter.paint({ label: wanted.label, parts: wanted.refused ? null : wanted.parts, refused: wanted.refused });
    counts.paints += 1;
    if (disposed || board.selected !== key) return;
    // The surface begins clear (contract section 15.6); every paint, the first too, is one writeImage.
    if (!surface) {
      surface = drawing.addSurface(`ue-card:${key}`, { attach: carrierOf(key), translation: [0, 1.65, 0], widthPx: painted.width, heightPx: painted.height,
        billboard: { axis: [0, 1, 0] }, ue: { role: "card", key } });
    }
    surface.write(painted.pixels);
    counts.writes += 1;
    shownKey = key;
    paintedSets = wanted.sets;
  }
  const refresh = () => { pending = pending.then(follow).catch(() => {}); return pending; };
  const unsubscribe = board.subscribe(refresh);
  refresh();

  return {
    counts,
    shown: () => (surface ? { key: shownKey, id: surface.id, image: surface.image } : null),
    ready: () => pending,
    /** A select on the card's surface at `uv`: the host frame's control, or the document's, by the page's action path. */
    press(key, uv) {
      if (disposed || key !== shownKey) return false;
      const point = pointOnCard(uv);
      if (!point) return false;
      if (point.area === "frame") {
        if (point.control === "close") { board.dismiss(); return true; }
        if (point.control === "help" && typeof onHelp === "function") { onHelp(key); return true; }
        return false;
      }
      const control = painter.controlAt(point.x, point.y);
      const action = control ? actOnCardControl(control, point.x) : null;
      if (action && control.id) board.send(key, { size: "card", id: control.id, event: action.event, ...(action.value === undefined ? {} : { value: action.value }) });
      board.click(key);
      return true;
    },
    dispose() {
      disposed = true;
      unsubscribe();
      close();
      painter.dispose();
    },
  };
}

export default { paintGlance, createCardPainter, createWorldCard, pointOnCard, actOnCardControl, WORLD_CARD, WORLD_GLANCE, CARD_FRAME_CONTROLS };
