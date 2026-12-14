// web/wow-extension-rubber-canvas.mjs
//
// Rubber-canvas design tokens, adaptive display-class materials, spring choreography, reduced-motion handling,
// contrast-safe palette, and Round-10 polish primitives shared by Lab glances, panel host, and in-world surfaces.
//
// Display classes (data-rc-surface):
//   - "page":    calm-band adaptive translucent glass matching the viewport (>= 4.5:1 text contrast)
//   - "headset": adaptive translucent glass calibrated for sunlit noon and dark night worlds (>= 4.5:1 contrast)
//   - "glasses": light-only additive rendering (screen blending, zero opaque backing, hairline arcs, arc-only countdown)
//
// World lighting (data-rc-world):
//   - "night": dark translucent glass that stays within ~0.07 of world lightness (never milky)
//   - "noon":  lifted neutral light-grey glass (0.85-0.88 lightness) with a wide soft local darkening scrim behind
//              the text block only, guaranteeing >= 4.5:1 WCAG AA contrast on sunlit worlds.
//
// Pure DOM and Canvas 2D only: zero external dependencies, zero renderer imports, zero Blob URLs.

const SVG_NS = "http://www.w3.org/2000/svg";
const STYLE_ID = "ue-rubber-canvas-styles";

export const RC_SURFACES = Object.freeze(["page", "headset", "glasses"]);
export const RC_WORLDS = Object.freeze(["night", "noon"]);
export const RC_LEVELS = Object.freeze(["mark", "glance", "step", "detail"]);

/** Single calm hue per widget or glance family; glasses uses bright light-only cream-tinted strokes. */
export const RC_HUES = Object.freeze({
  blue: Object.freeze({ glass: "#a9d2f5", glasses: "#e4f1ff", soft: "rgba(169, 210, 245, 0.24)" }),
  mint: Object.freeze({ glass: "#bfe6cf", glasses: "#e2fbec", soft: "rgba(191, 230, 207, 0.24)" }),
  amber: Object.freeze({ glass: "#f0c58c", glasses: "#ffe2bd", soft: "rgba(240, 197, 140, 0.24)" }),
});

const ICON_HUE_KEY = Object.freeze({
  extension: "mint",
  info: "blue",
  music: "blue",
  map: "mint",
  shop: "amber",
  food: "amber",
  ticket: "amber",
});

/** Resolves the calm single hue for a glance icon name and display class. */
export function hueForIcon(icon, surface = "page") {
  const family = RC_HUES[ICON_HUE_KEY[icon] || "mint"];
  return surface === "glasses" ? family.glasses : family.glass;
}

/** Adaptive glass & light-only calibration tokens (Round 10 + noon neutral lift & local text scrim). */
export const RC_GLASS = Object.freeze({
  page: Object.freeze({
    night: Object.freeze({
      brightness: 0.90,
      contrast: 0.84,
      saturate: 1.95,
      blurPx: 20,
      tintRgb: Object.freeze([22, 26, 34]),
      tintAlpha: 0.34,
      neutralLightness: 0.14,
      specularTop: 0.20,
      rimTop: 0.58,
      wellAlpha: 0.30,
      scrimAlpha: 0,
      btnPrimaryTint: "rgba(232, 236, 244, 0.13)",
      btnQuietTint: "rgba(232, 236, 244, 0.065)",
    }),
    noon: Object.freeze({
      brightness: 0.86,
      contrast: 0.70,
      saturate: 1.95,
      blurPx: 20,
      tintRgb: Object.freeze([222, 226, 232]),
      tintAlpha: 0.30,
      neutralLightness: 0.86,
      specularTop: 0.24,
      rimTop: 0.66,
      wellAlpha: 0.36,
      scrimAlpha: 0.62,
      btnPrimaryTint: "rgba(18, 24, 34, 0.62)",
      btnQuietTint: "rgba(18, 24, 34, 0.54)",
    }),
  }),
  headset: Object.freeze({
    night: Object.freeze({
      brightness: 0.90,
      contrast: 0.84,
      saturate: 1.95,
      blurPx: 20,
      tintRgb: Object.freeze([24, 28, 36]),
      tintAlpha: 0.26,
      neutralLightness: 0.16,
      specularTop: 0.20,
      rimTop: 0.62,
      wellAlpha: 0.28,
      scrimAlpha: 0,
      btnPrimaryTint: "rgba(232, 236, 244, 0.14)",
      btnQuietTint: "rgba(232, 236, 244, 0.07)",
    }),
    noon: Object.freeze({
      brightness: 0.87,
      contrast: 0.70,
      saturate: 1.95,
      blurPx: 20,
      tintRgb: Object.freeze([226, 230, 236]),
      tintAlpha: 0.28,
      neutralLightness: 0.87,
      specularTop: 0.25,
      rimTop: 0.68,
      wellAlpha: 0.34,
      scrimAlpha: 0.62,
      btnPrimaryTint: "rgba(18, 24, 34, 0.62)",
      btnQuietTint: "rgba(18, 24, 34, 0.54)",
    }),
  }),
  glasses: Object.freeze({
    additive: true,
    blendMode: "screen",
    backdropFilter: "none",
    backingAlpha: 0,
    outline: "none",
    textColor: "#ffffff",
    textShadow: "0 0 1px rgb(255 255 255 / 0.88)",
    countdownDisplay: "arc-only",
    pressFill: "radial-gradient(farthest-side at 50% 35%, rgb(176 212 255 / 0.16), rgb(156 196 255 / 0.08))",
  }),
});

/** Spring timing, choreography delays, and polish schedules. */
export const RC_MOTION = Object.freeze({
  shellUp: Object.freeze({ response: 0.52, damping: 0.74 }),
  shellDown: Object.freeze({ response: 0.46, damping: 0.84 }),
  leaf: Object.freeze({ response: 0.38, damping: 0.94 }),
  goSlow: Object.freeze({ response: 2.0, damping: 1.0, travelMs: 2800, endMs: 3000 }),
  exitTextMs: 70,
  enterDelayMs: 80,
  dialTrackFadeStartMs: 120,
  dialTrackFadeEndMs: 260,
  stopLabelFadeStartMs: 2420,
  stopLabelFadeEndMs: 2580,
  stopPillShrinkStartMs: 2600,
  stopPillShrinkEndMs: 2780,
  buttonGapPx: 12,
});

/** Unified friend disc stack geometry (0.3 overlap, crescent cut, interactive spread). */
export const RC_FRIEND_STACK = Object.freeze({
  overlapRatio: 0.3,
  cutRadiusRatio: 0.57,
  liftScale: 1.18,
  liftY: -3,
  shiftLeftRatio: -0.22,
  shiftRightRatio: 0.12,
  borderPx: 0.75,
});

/** Portal arrival lantern footprint constraints (clean edges, corners, glance clearance, perspective check). */
export const RC_PORTAL_ARRIVAL = Object.freeze({
  edgeMarginWidths: 1.5,
  glanceMarginWidths: 1.0,
  minPerspectiveRatio: 0.92,
});

// ---- Pure math: springs, easing, contrast ----

export const clamp = (v, lo = 0, hi = 1) => Math.min(hi, Math.max(lo, v));
export const lerp = (a, b, t) => a + (b - a) * t;
export const cubicOut = (t) => 1 - Math.pow(1 - clamp(t), 3);
export const smoothstep = (a, b, x) => {
  const t = clamp((x - a) / (b - a));
  return t * t * (3 - 2 * t);
};

/** Analytical damped harmonic spring (response in seconds, damping ratio z). */
export function springValue(tSec, response = 0.52, damping = 0.74) {
  if (tSec <= 0) return 0;
  const w = (2 * Math.PI) / response;
  if (damping >= 1) return 1 - Math.exp(-w * tSec) * (1 + w * tSec);
  const wd = w * Math.sqrt(1 - damping * damping);
  return 1 - Math.exp(-damping * w * tSec) * (Math.cos(wd * tSec) + ((damping * w) / wd) * Math.sin(wd * tSec));
}

export function srgbToLinear(channel255) {
  const c = clamp(channel255, 0, 255) / 255;
  return c <= 0.04045 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4);
}

export function relativeLuminance(r, g, b) {
  return 0.2126 * srgbToLinear(r) + 0.7152 * srgbToLinear(g) + 0.0722 * srgbToLinear(b);
}

export function contrastRatio(fgRgb, bgRgb) {
  const l1 = relativeLuminance(fgRgb[0], fgRgb[1], fgRgb[2]);
  const l2 = relativeLuminance(bgRgb[0], bgRgb[1], bgRgb[2]);
  const bright = Math.max(l1, l2);
  const dark = Math.min(l1, l2);
  return (bright + 0.05) / (dark + 0.05);
}

/** Alpha-composites [r, g, b, a] over opaque [r, g, b]. */
export function compositeOver(fgRgba, bgRgb) {
  const a = clamp(fgRgba[3], 0, 1);
  return [
    fgRgba[0] * a + bgRgb[0] * (1 - a),
    fgRgba[1] * a + bgRgb[1] * (1 - a),
    fgRgba[2] * a + bgRgb[2] * (1 - a),
  ];
}

/** Verifies text contrast after compositing any translucent glass/scrim layers over a backdrop RGB. */
export function verifyTextContrast({ fgRgb = [255, 255, 255], bgRgb = [14, 18, 28], overlays = [], minRatio = 4.5 } = {}) {
  let effectiveBg = [bgRgb[0], bgRgb[1], bgRgb[2]];
  for (const layer of overlays) effectiveBg = compositeOver(layer, effectiveBg);
  const ratio = contrastRatio(fgRgb, effectiveBg);
  return { ratio, pass: ratio >= minRatio, compositedBg: effectiveBg.map((c) => Math.round(c)) };
}

// ---- Choreography & Round-10 polish algorithms ----

/** Leave-first / arrive-when-room timing: exiting words clear within 70 ms before new words enter at 80 ms. */
export function leaveFirstSchedule(elapsedMs, { reduced = false } = {}) {
  if (reduced) return { exitOpacity: 0, enterOpacity: 1, exitingDone: true };
  const exitOpacity = 1 - cubicOut(clamp(elapsedMs / RC_MOTION.exitTextMs));
  const exitingDone = elapsedMs >= RC_MOTION.exitTextMs;
  const enterOpacity = elapsedMs < RC_MOTION.enterDelayMs
    ? 0
    : cubicOut(clamp((elapsedMs - RC_MOTION.enterDelayMs) / 140));
  return { exitOpacity, enterOpacity, exitingDone };
}

/**
 * Polish #5: Stop button absorption during portal Go.
 * Fades the "Stop" label completely out by <= 2600 ms BEFORE shrinking the empty glass pill into the "Going" capsule.
 */
export function stopAbsorptionPhase(elapsedMs, { reduced = false } = {}) {
  if (reduced) {
    const done = elapsedMs >= RC_MOTION.stopPillShrinkStartMs;
    return { labelOpacity: done ? 0 : 1, pillScale: done ? 0 : 1, pillOpacity: done ? 0 : 1, shiftX: 0, absorbed: done };
  }
  const { stopLabelFadeStartMs, stopLabelFadeEndMs, stopPillShrinkStartMs, stopPillShrinkEndMs } = RC_MOTION;
  const labelFade = smoothstep(stopLabelFadeStartMs, stopLabelFadeEndMs, elapsedMs);
  const labelOpacity = 1 - labelFade;
  const shrink = smoothstep(stopPillShrinkStartMs, stopPillShrinkEndMs, elapsedMs);
  const pillScale = lerp(1, 0.22, shrink);
  const pillOpacity = 1 - shrink * shrink;
  const shiftX = lerp(0, -34, shrink);
  return {
    labelOpacity,
    pillScale,
    pillOpacity,
    shiftX,
    absorbed: elapsedMs >= stopPillShrinkEndMs,
  };
}

/**
 * Polish #6: Single continuous curved trajectory for a rising ring/dial.
 * Moves directly from row slot to dial center along one quadratic Bezier curve (monotonic X toward center,
 * zero left-corner dog-leg, clearing row words) while fading in the dial track starting at ~120 ms.
 */
export function risingTrajectory(fromRect, toRect, progress, elapsedMs, { reduced = false, rowTopY = null } = {}) {
  const targetCx = toRect.x + toRect.w / 2;
  const targetCy = toRect.y + toRect.h / 2;
  if (reduced) {
    return {
      x: toRect.x,
      y: toRect.y,
      w: toRect.w,
      h: toRect.h,
      cx: targetCx,
      cy: targetCy,
      trackOpacity: 1,
    };
  }
  const t = clamp(progress, 0, 1);
  const startCx = fromRect.x + fromRect.w / 2;
  const startCy = fromRect.y + fromRect.h / 2;
  // Control point stays strictly between startCx and targetCx (no leftward drift) while arcing above the text row.
  const ctrlX = lerp(startCx, targetCx, 0.42);
  const clearY = rowTopY != null ? Math.min(startCy, rowTopY - fromRect.h * 0.55) : Math.min(startCy, targetCy);
  const ctrlY = Math.min(clearY, lerp(startCy, targetCy, 0.68));
  const inv = 1 - t;
  const cx = inv * inv * startCx + 2 * inv * t * ctrlX + t * t * targetCx;
  const cy = inv * inv * startCy + 2 * inv * t * ctrlY + t * t * targetCy;
  const grow = smoothstep(0.06, 0.96, t);
  const w = lerp(fromRect.w, toRect.w, grow);
  const h = lerp(fromRect.h, toRect.h, grow);
  const trackOpacity = smoothstep(RC_MOTION.dialTrackFadeStartMs, RC_MOTION.dialTrackFadeEndMs, elapsedMs);
  return { x: cx - w / 2, y: cy - h / 2, w, h, cx, cy, trackOpacity };
}

/**
 * Polish #4: Clean portal arrival footprint.
 * Filters out any lantern violating edge/corner clearance, arrival glance clearance, or perspective monotonicity
 * (such as an out-of-scale near-right stray lantern smaller than lanterns farther up the water).
 */
export function filterArrivalLanterns(lanterns, { viewWidth = 440, viewHeight = 480, cornerRadius = 34, arrivalGlanceRect = null } = {}) {
  if (!Array.isArray(lanterns)) return [];
  const { edgeMarginWidths, glanceMarginWidths, minPerspectiveRatio } = RC_PORTAL_ARRIVAL;
  const valid = [];
  for (const item of lanterns) {
    const { x, y, size } = item;
    const margin = size * edgeMarginWidths;
    if (x - size / 2 < margin || x + size / 2 > viewWidth - margin) continue;
    if (y - size / 2 < margin || y + size / 2 > viewHeight - margin) continue;
    // Keep clear of rounded corners by measuring distance from inner corner circles.
    const inCornerX = x < cornerRadius + margin || x > viewWidth - cornerRadius - margin;
    const inCornerY = y < cornerRadius + margin || y > viewHeight - cornerRadius - margin;
    if (inCornerX && inCornerY) {
      const cx = x < viewWidth / 2 ? cornerRadius : viewWidth - cornerRadius;
      const cy = y < viewHeight / 2 ? cornerRadius : viewHeight - cornerRadius;
      const dist = Math.hypot(x - cx, y - cy);
      if (dist > cornerRadius - margin * 0.5) continue;
    }
    if (arrivalGlanceRect) {
      const pad = size * glanceMarginWidths;
      const overlapsGlance = x + size / 2 > arrivalGlanceRect.x - pad
        && x - size / 2 < arrivalGlanceRect.x + arrivalGlanceRect.w + pad
        && y + size / 2 > arrivalGlanceRect.y - pad
        && y - size / 2 < arrivalGlanceRect.y + arrivalGlanceRect.h + pad;
      if (overlapsGlance) continue;
    }
    valid.push(item);
  }
  // Enforce depth perspective: no nearer (lower y) lantern may be noticeably smaller than an upper stream lantern.
  const sorted = [...valid].sort((a, b) => a.y - b.y);
  let maxSeenSize = 0;
  return sorted.filter((item) => {
    if (maxSeenSize > 0 && item.size < maxSeenSize * minPerspectiveRatio) return false;
    if (item.size > maxSeenSize) maxSeenSize = item.size;
    return true;
  });
}

// ---- Document surface / world / reduced-motion state ----

const modeListeners = new WeakMap();

export function isReducedMotion(doc, targetEl = null) {
  const root = targetEl || (doc && doc.documentElement);
  if (root && root.getAttribute && root.getAttribute("data-rc-reduced") === "true") return true;
  if (doc && doc.documentElement && doc.documentElement.getAttribute("data-rc-reduced") === "true") return true;
  const win = doc && doc.defaultView;
  if (win && typeof win.matchMedia === "function") {
    try {
      return win.matchMedia("(prefers-reduced-motion: reduce)").matches;
    } catch {
      return false;
    }
  }
  return false;
}

export function getSurfaceMode(doc, targetEl = null) {
  const root = targetEl || (doc && doc.documentElement);
  const docRoot = doc && doc.documentElement;
  const rawSurface = (root && root.getAttribute && root.getAttribute("data-rc-surface"))
    || (docRoot && docRoot.getAttribute && docRoot.getAttribute("data-rc-surface"))
    || "page";
  const rawWorld = (root && root.getAttribute && root.getAttribute("data-rc-world"))
    || (docRoot && docRoot.getAttribute && docRoot.getAttribute("data-rc-world"))
    || "night";
  const surface = RC_SURFACES.includes(rawSurface) ? rawSurface : "page";
  const world = RC_WORLDS.includes(rawWorld) ? rawWorld : "night";
  return { surface, world, reduced: isReducedMotion(doc, targetEl) };
}

export function setSurfaceMode(doc, { surface, world, reduced } = {}, targetEl = null) {
  const root = targetEl || (doc && doc.documentElement);
  if (!root || typeof root.setAttribute !== "function") return getSurfaceMode(doc, targetEl);
  if (surface !== undefined && RC_SURFACES.includes(surface)) root.setAttribute("data-rc-surface", surface);
  if (world !== undefined && RC_WORLDS.includes(world)) root.setAttribute("data-rc-world", world);
  if (reduced !== undefined) {
    if (reduced) root.setAttribute("data-rc-reduced", "true");
    else root.removeAttribute("data-rc-reduced");
  }
  const mode = getSurfaceMode(doc, targetEl);
  const set = doc && modeListeners.get(doc);
  if (set) for (const fn of [...set]) { try { fn(mode); } catch {} }
  return mode;
}

export function subscribeSurfaceMode(doc, listener) {
  if (!doc || typeof listener !== "function") return () => {};
  let set = modeListeners.get(doc);
  if (!set) { set = new Set(); modeListeners.set(doc, set); }
  set.add(listener);
  return () => set.delete(listener);
}

// ---- Shared Rubber-Canvas stylesheet (injected once per document) ----

export const RUBBER_CANVAS_CSS = `
:root {
  --rc-font-ui: "SF Pro Text", "SF Pro", -apple-system, BlinkMacSystemFont, Inter, system-ui, sans-serif;
  --rc-font-round: "SF Pro Rounded", ui-rounded, -apple-system, BlinkMacSystemFont, system-ui, sans-serif;
  --rc-ease: cubic-bezier(0.2, 0, 0, 1);
  --rc-spring: cubic-bezier(0.22, 1.08, 0.36, 1);
  --rc-blur: 20px;
  --rc-glass-b: 0.90;
  --rc-glass-c: 0.84;
  --rc-glass-s: 1.95;
  --rc-glass-tint: rgba(22, 26, 34, 0.34);
  --rc-spec-top: 0.20;
  --rc-rim-top: 0.58;
  --rc-scrim-alpha: 0;
  --rc-btn-pri-bg: rgba(232, 236, 244, 0.13);
  --rc-btn-qui-bg: rgba(232, 236, 244, 0.065);
  --rc-btn-pri-shadow: inset 0 1px 0 rgba(255,255,255,0.52), inset 0 0 0 0.75px rgba(255,255,255,0.22), 0 8px 18px -9px rgba(0,8,20,0.55);
  --rc-btn-qui-shadow: inset 0 1px 0 rgba(255,255,255,0.36), inset 0 0 0 0.75px rgba(255,255,255,0.16);
  --rc-text-shadow: 0 0.5px 1px rgba(0, 8, 20, 0.34), 0 0 6px rgba(0, 8, 20, 0.14);
  --rc-well-bg: radial-gradient(circle at 50% 40%, rgba(8, 16, 30, 0.38), rgba(8, 16, 30, 0.22) 100%);
  --rc-hue: #bfe6cf;
  --rc-disc-size: 28px;
}

/* Noon world lighting: lifted neutral light-grey glass (0.85-0.88) + wide soft local text scrim (Polish #2) */
[data-rc-world="noon"] {
  --rc-glass-b: 0.86;
  --rc-glass-c: 0.70;
  --rc-glass-s: 1.95;
  --rc-glass-tint: rgba(222, 226, 232, 0.30);
  --rc-spec-top: 0.24;
  --rc-rim-top: 0.66;
  --rc-scrim-alpha: 0.62;
  --rc-btn-pri-bg: rgba(18, 24, 34, 0.62);
  --rc-btn-qui-bg: rgba(18, 24, 34, 0.54);
  --rc-btn-pri-shadow: inset 0 1px 0 rgba(255,255,255,0.56), inset 0 0 0 0.75px rgba(255,255,255,0.26), 0 8px 18px -8px rgba(0,8,20,0.48);
  --rc-btn-qui-shadow: inset 0 1px 0 rgba(255,255,255,0.38), inset 0 0 0 0.75px rgba(255,255,255,0.20);
  --rc-text-shadow: 0 0.5px 1.5px rgba(0, 8, 20, 0.45), 0 0 8px rgba(0, 8, 20, 0.24);
}
[data-rc-surface="headset"][data-rc-world="noon"] {
  --rc-glass-b: 0.87;
  --rc-glass-tint: rgba(226, 230, 236, 0.28);
}
[data-rc-surface="headset"][data-rc-world="night"] {
  --rc-glass-b: 0.90;
  --rc-glass-tint: rgba(24, 28, 36, 0.26);
  --rc-scrim-alpha: 0;
}

/* Lab glances dock & pill items */
.rc-glances-dock {
  font-family: var(--rc-font-ui);
}
.rc-glances-topbar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding: 0 6px 2px;
}
.rc-glances-heading {
  position: relative;
  z-index: 1;
  font: 600 11.5px/1.2 var(--rc-font-ui);
  color: rgba(255, 255, 255, 0.94);
  letter-spacing: 0.02em;
  text-shadow: var(--rc-text-shadow);
  padding: 2px 6px;
}
[data-rc-world="noon"] .rc-glances-heading::before {
  content: "";
  position: absolute;
  inset: -6px -12px;
  z-index: -1;
  border-radius: 999px;
  pointer-events: none;
  background: radial-gradient(closest-side, rgba(14, 18, 28, 0.56) 0%, rgba(14, 18, 28, 0.28) 58%, rgba(14, 18, 28, 0) 100%);
  filter: blur(5px);
}

.rc-glass-surface {
  position: relative;
  overflow: hidden;
  isolation: isolate;
  color: #ffffff;
  font-family: var(--rc-font-ui);
  background:
    linear-gradient(180deg, rgba(255, 255, 255, var(--rc-spec-top)) 0, rgba(255, 255, 255, 0.09) 8px, rgba(255, 255, 255, 0.03) 18px, rgba(255, 255, 255, 0) 28px),
    linear-gradient(180deg, rgba(255, 255, 255, 0.05) 0, rgba(255, 255, 255, 0) 48%, rgba(255, 255, 255, 0.03) 100%),
    var(--rc-glass-tint);
  -webkit-backdrop-filter: blur(var(--rc-blur)) contrast(var(--rc-glass-c)) saturate(var(--rc-glass-s)) brightness(var(--rc-glass-b));
  backdrop-filter: blur(var(--rc-blur)) contrast(var(--rc-glass-c)) saturate(var(--rc-glass-s)) brightness(var(--rc-glass-b));
  border: 1px solid rgba(255, 255, 255, 0.20);
  box-shadow:
    inset 0 1px 0 rgba(255, 255, 255, var(--rc-rim-top)),
    inset 0 10px 14px -12px rgba(255, 255, 255, 0.22),
    0 1px 2px rgba(4, 14, 30, 0.14),
    0 12px 28px -12px rgba(4, 14, 30, 0.36),
    0 24px 48px -24px rgba(4, 14, 30, 0.44);
  transition: transform 240ms var(--rc-spring), box-shadow 220ms var(--rc-ease), background-color 200ms var(--rc-ease), border-color 200ms var(--rc-ease);
}

.rc-glance-pill {
  border-radius: 999px !important;
  padding: 8px 10px 8px 8px !important;
  gap: 11px !important;
  align-items: center !important;
  width: 100%;
  text-align: left;
  cursor: pointer;
}
.rc-glance-pill:hover {
  transform: translateY(-1px);
  border-color: rgba(255, 255, 255, 0.32);
}
.rc-glance-pill:active {
  transform: scale(0.985);
}
.rc-glance-pill:focus-visible {
  outline: 2px solid rgba(255, 255, 255, 0.95);
  outline-offset: 2px;
}

/* Recessed well + circular lit mark ring */
.rc-mark-well {
  position: relative;
  flex: none;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 38px;
  height: 38px;
  border-radius: 50%;
  background: var(--rc-well-bg);
  box-shadow: inset 0 2px 5px rgba(0, 6, 18, 0.30), inset 0 -1px 0 rgba(255, 255, 255, 0.16);
  color: #ffffff;
}
.rc-mark-well svg.rc-ring-svg {
  position: absolute;
  inset: 0;
  width: 100%;
  height: 100%;
  pointer-events: none;
}
.rc-mark-well .rc-ring-trk {
  fill: none;
  stroke: rgba(255, 255, 255, 0.24);
  stroke-width: 6.5;
}
.rc-mark-well .rc-ring-arc {
  fill: none;
  stroke: var(--rc-item-hue, var(--rc-hue));
  stroke-width: 6.5;
  stroke-linecap: round;
}
.rc-mark-well svg.rc-icon-glyph {
  position: relative;
  z-index: 1;
  width: 16px;
  height: 16px;
}

/* Wide soft local text darkening scrim behind text blocks ONLY (invisible at night, seamless feather at noon) */
.rc-text-scrim {
  position: relative;
  z-index: 1;
  padding: 2px 4px;
}
.rc-text-scrim::before {
  content: "";
  position: absolute;
  inset: -14px -22px;
  z-index: -1;
  border-radius: 999px;
  pointer-events: none;
  opacity: 0;
  background: radial-gradient(closest-side, rgba(12, 16, 26, var(--rc-scrim-alpha)) 0%, rgba(12, 16, 26, calc(var(--rc-scrim-alpha) * 0.72)) 52%, rgba(12, 16, 26, 0) 100%);
  filter: blur(11px);
}
[data-rc-world="noon"] .rc-text-scrim::before {
  opacity: 1;
}
.rc-glance-pill .ue-glance-line1 {
  color: #ffffff;
  font-family: var(--rc-font-ui);
  font-size: 14.5px;
  line-height: 1.24;
  letter-spacing: -0.006em;
  text-shadow: var(--rc-text-shadow);
}
.rc-glance-pill .ue-glance-line2,
.rc-glance-pill .ue-glance-hours {
  color: rgba(255, 255, 255, 0.90) !important;
  font-family: var(--rc-font-ui);
  font-size: 12.5px;
  line-height: 1.28;
  text-shadow: var(--rc-text-shadow);
}
.rc-glance-pill .ue-glance-action {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  min-height: 30px;
  padding: 0 13px;
  border-radius: 999px;
  font-family: var(--rc-font-ui) !important;
  font-size: 12.5px !important;
  font-weight: 600 !important;
  letter-spacing: -0.004em;
  color: #ffffff !important;
  background: var(--rc-btn-pri-bg);
  box-shadow: var(--rc-btn-pri-shadow);
  text-shadow: var(--rc-text-shadow);
}

/* Panel host frame (card = step, full = detail) */
.rc-panel-host {
  border-radius: 26px !important;
  padding: 12px 12px 12px !important;
}
.rc-panel-handle {
  display: flex;
  justify-content: center;
  align-items: center;
  height: 10px;
  margin: -4px 0 6px;
  pointer-events: none;
}
.rc-panel-handle-bar {
  display: block;
  width: 34px;
  height: 4px;
  border-radius: 999px;
  background: rgba(255, 255, 255, 0.48);
}
.rc-panel-header {
  display: flex;
  gap: 6px;
  align-items: center;
  margin: 0 0 8px;
}
.rc-panel-label {
  position: relative;
  z-index: 1;
  color: #ffffff;
  font-family: var(--rc-font-ui);
  font-size: 14px;
  font-weight: 600;
  letter-spacing: -0.006em;
  text-shadow: var(--rc-text-shadow);
  padding: 2px 6px;
}
[data-rc-world="noon"] .rc-panel-label::before {
  content: "";
  position: absolute;
  inset: -8px -14px;
  z-index: -1;
  border-radius: 999px;
  pointer-events: none;
  background: radial-gradient(closest-side, rgba(12, 16, 26, var(--rc-scrim-alpha)) 0%, rgba(12, 16, 26, calc(var(--rc-scrim-alpha) * 0.65)) 56%, rgba(12, 16, 26, 0) 100%);
  filter: blur(8px);
}
.rc-host-btn {
  border: 0 !important;
  border-radius: 999px !important;
  min-height: 28px;
  padding: 3px 11px !important;
  font-family: var(--rc-font-ui) !important;
  font-size: 12.5px !important;
  font-weight: 600 !important;
  color: #ffffff !important;
  cursor: pointer;
  background: var(--rc-btn-qui-bg) !important;
  box-shadow: var(--rc-btn-qui-shadow);
  text-shadow: var(--rc-text-shadow);
  transition: transform 150ms var(--rc-ease), box-shadow 180ms var(--rc-ease);
}
.rc-host-btn-pri {
  background: var(--rc-btn-pri-bg) !important;
  box-shadow: var(--rc-btn-pri-shadow);
}
.rc-host-btn:hover {
  transform: translateY(-1px);
}
.rc-host-btn:active {
  transform: scale(0.96);
}
.rc-host-btn:focus-visible {
  outline: 2px solid rgba(255, 255, 255, 0.95);
  outline-offset: 2px;
}

/* Progressive widget card & Polish #1, #3, #7 components */
.rc-widget-card {
  width: 336px;
  border-radius: 30px;
  padding: 18px 16px 16px;
  display: flex;
  flex-direction: column;
  gap: 13px;
}
[data-rc-surface="headset"] .rc-widget-card {
  width: 360px;
  border-radius: 34px;
  padding: 20px 18px 18px;
  gap: 14px;
}
.rc-widget-card[data-rc-level="mark"] {
  width: 54px;
  height: 54px;
  padding: 5px;
  border-radius: 50%;
  align-items: center;
  justify-content: center;
}
.rc-widget-card[data-rc-level="glance"] {
  width: fit-content;
  min-height: 54px;
  padding: 7px 20px 7px 8px;
  border-radius: 999px;
  flex-direction: row;
  align-items: center;
  gap: 11px;
}
.rc-widget-title {
  margin: 0;
  font-family: var(--rc-font-ui);
  font-size: 18px;
  font-weight: 600;
  line-height: 1.26;
  letter-spacing: -0.012em;
  color: #ffffff;
  text-shadow: var(--rc-text-shadow);
}
.rc-widget-meta {
  margin: 0;
  font-family: var(--rc-font-ui);
  font-size: 13px;
  font-weight: 500;
  line-height: 1.32;
  color: rgba(255, 255, 255, 0.94);
  text-shadow: var(--rc-text-shadow);
}

/* Polish #3: full-width equal buttons (12 px gap) spanning the card */
.rc-action-pair {
  display: grid;
  grid-template-columns: 1fr 1fr;
  gap: 12px;
  width: 100%;
}
.rc-action-btn {
  width: 100%;
  height: 42px;
  border: 0;
  border-radius: 999px;
  padding: 0 18px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  font-family: var(--rc-font-ui);
  font-size: 15px;
  font-weight: 600;
  color: #ffffff;
  cursor: pointer;
  text-shadow: var(--rc-text-shadow);
  transition: transform 160ms var(--rc-ease), box-shadow 200ms var(--rc-ease);
}
.rc-action-btn-pri {
  background:
    linear-gradient(180deg, rgba(255, 255, 255, 0.18) 0, rgba(255, 255, 255, 0.04) 36%, rgba(255, 255, 255, 0) 60%, rgba(255, 255, 255, 0.04) 100%),
    var(--rc-btn-pri-bg);
  box-shadow: var(--rc-btn-pri-shadow);
}
.rc-action-btn-qui {
  background:
    linear-gradient(180deg, rgba(255, 255, 255, 0.13) 0, rgba(255, 255, 255, 0.02) 36%, rgba(255, 255, 255, 0) 60%, rgba(255, 255, 255, 0.03) 100%),
    var(--rc-btn-qui-bg);
  box-shadow: var(--rc-btn-qui-shadow);
}
.rc-action-btn:hover { transform: translateY(-1px); }
.rc-action-btn:active { transform: scale(0.97); }
.rc-action-btn:focus-visible { outline: 2px solid rgba(255, 255, 255, 0.95); outline-offset: 2px; }

/* Polish #1: Notice detail keeps M centered inside ring + small 48 s caption underneath */
.rc-notice-dial-wrap {
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 6px;
}
.rc-notice-dial {
  position: relative;
  width: 108px;
  height: 108px;
  border-radius: 50%;
  display: grid;
  place-items: center;
}
.rc-notice-dial::before {
  content: "";
  position: absolute;
  inset: 12%;
  border-radius: 50%;
  background: var(--rc-well-bg);
  box-shadow: inset 0 2px 6px rgba(0, 6, 18, 0.28), inset 0 -1px 0 rgba(255, 255, 255, 0.15);
}
.rc-notice-dial svg {
  position: absolute;
  inset: 0;
  width: 100%;
  height: 100%;
}
.rc-notice-initial {
  position: relative;
  z-index: 1;
  font-family: var(--rc-font-round);
  font-size: 38px;
  font-weight: 600;
  line-height: 1;
  color: #ffffff;
  text-shadow: var(--rc-text-shadow);
}
.rc-notice-caption {
  position: relative;
  z-index: 1;
  font-family: var(--rc-font-round);
  font-size: 13px;
  font-weight: 600;
  font-variant-numeric: tabular-nums;
  color: rgba(255, 255, 255, 0.94);
  padding: 2px 8px;
  text-shadow: var(--rc-text-shadow);
}
[data-rc-world="noon"] .rc-notice-caption::before {
  content: "";
  position: absolute;
  inset: -6px -14px;
  z-index: -1;
  border-radius: 999px;
  pointer-events: none;
  background: radial-gradient(closest-side, rgba(12, 16, 26, var(--rc-scrim-alpha)) 0%, rgba(12, 16, 26, calc(var(--rc-scrim-alpha) * 0.6)) 58%, rgba(12, 16, 26, 0) 100%);
  filter: blur(7px);
}

/* Polish #7: Unified 0.3-overlap rimmed glass friend disc stack */
.rc-friend-stack {
  display: inline-flex;
  align-items: center;
  flex: none;
}
.rc-friend-disc {
  position: relative;
  display: inline-grid;
  place-items: center;
  width: var(--rc-disc-size, 28px);
  height: var(--rc-disc-size, 28px);
  border-radius: 50%;
  flex: none;
  font-family: var(--rc-font-round);
  font-size: calc(var(--rc-disc-size, 28px) * 0.42);
  font-weight: 600;
  line-height: 1;
  color: #ffffff;
  background:
    radial-gradient(140% 100% at 50% 0%, rgba(255, 255, 255, 0.24), rgba(255, 255, 255, 0.07) 30%, rgba(255, 255, 255, 0.02) 48%, rgba(255, 255, 255, 0) 70%),
    radial-gradient(120% 60% at 50% 100%, rgba(255, 255, 255, 0.11), rgba(255, 255, 255, 0) 70%),
    rgba(16, 22, 34, 0.42);
  box-shadow: inset 0 0 0 0.75px rgba(255, 255, 255, 0.46), inset 0 0.75px 0.5px rgba(255, 255, 255, 0.44);
  text-shadow: 0 0.5px 1px rgba(0, 10, 24, 0.35);
  transition: transform 240ms var(--rc-ease), box-shadow 240ms var(--rc-ease);
}
.rc-friend-disc + .rc-friend-disc {
  margin-left: calc(var(--rc-disc-size, 28px) * -0.3);
}
.rc-friend-disc[data-rc-cut="true"] {
  -webkit-mask-image: radial-gradient(circle at calc(var(--rc-disc-size, 28px) * -0.2) 50%, transparent calc(var(--rc-disc-size, 28px) * 0.57), #000 calc(var(--rc-disc-size, 28px) * 0.57 + 0.75px));
  mask-image: radial-gradient(circle at calc(var(--rc-disc-size, 28px) * -0.2) 50%, transparent calc(var(--rc-disc-size, 28px) * 0.57), #000 calc(var(--rc-disc-size, 28px) * 0.57 + 0.75px));
}
.rc-friend-disc[data-rc-hot="true"] {
  transform: translateY(-3px) scale(1.18);
  z-index: 9;
  -webkit-mask-image: none;
  mask-image: none;
  box-shadow: inset 0 0 0 1.25px rgba(255, 255, 255, 0.96), 0 0 12px 3px rgba(255, 255, 255, 0.32);
}

/* Glasses display class: light-only additive rendering (zero opaque backing, hairline strokes, arc-only countdown) */
[data-rc-surface="glasses"] .rc-glances-dock,
[data-rc-surface="glasses"] .rc-panel-host,
[data-rc-surface="glasses"] .rc-widget-card {
  mix-blend-mode: screen;
}
[data-rc-surface="glasses"] .rc-glass-surface,
[data-rc-surface="glasses"] .rc-glance-pill,
[data-rc-surface="glasses"] .rc-panel-host,
[data-rc-surface="glasses"] .rc-widget-card {
  background: transparent !important;
  -webkit-backdrop-filter: none !important;
  backdrop-filter: none !important;
  border: 0 !important;
  outline: none;
  box-shadow: none !important;
  transition: transform 240ms var(--rc-spring), opacity 180ms var(--rc-ease) !important;
}
[data-rc-surface="glasses"] .rc-text-scrim::before,
[data-rc-surface="glasses"] .rc-panel-label::before,
[data-rc-surface="glasses"] .rc-glances-heading::before,
[data-rc-surface="glasses"] .rc-notice-caption::before {
  display: none !important;
}
[data-rc-surface="glasses"] .rc-text-scrim,
[data-rc-surface="glasses"] .rc-panel-label,
[data-rc-surface="glasses"] .rc-glances-heading {
  background: transparent !important;
  padding-left: 0;
  padding-right: 0;
}
[data-rc-surface="glasses"] .rc-mark-well,
[data-rc-surface="glasses"] .rc-notice-dial::before {
  background: transparent !important;
  box-shadow: none !important;
}
[data-rc-surface="glasses"] .rc-glance-pill .ue-glance-line1,
[data-rc-surface="glasses"] .rc-widget-title,
[data-rc-surface="glasses"] .rc-panel-label,
[data-rc-surface="glasses"] .rc-notice-initial {
  font-family: var(--rc-font-round);
  font-weight: 700;
  color: #ffffff;
  text-shadow: 0 0 1px rgba(255, 255, 255, 0.90);
}
[data-rc-surface="glasses"] .rc-glance-pill .ue-glance-action,
[data-rc-surface="glasses"] .rc-action-btn-pri,
[data-rc-surface="glasses"] .rc-host-btn {
  background: radial-gradient(farthest-side at 50% 35%, rgba(176, 212, 255, 0.16), rgba(156, 196, 255, 0.08)) !important;
  box-shadow: none !important;
  border: 0 !important;
  font-family: var(--rc-font-round) !important;
  font-weight: 700 !important;
  text-shadow: 0 0 1px #ffffff;
}
[data-rc-surface="glasses"] .rc-action-pair {
  grid-template-columns: 1fr;
}
[data-rc-surface="glasses"] .rc-action-btn-qui {
  display: none;
}
[data-rc-surface="glasses"] .rc-notice-caption {
  display: none;
}
[data-rc-surface="glasses"] .rc-friend-stack {
  display: none;
}

/* Reduced motion: instant-settle fallback with zero stuck intermediate opacity/transform */
@media (prefers-reduced-motion: reduce) {
  .rc-glass-surface, .rc-glance-pill, .rc-host-btn, .rc-action-btn, .rc-friend-disc, .rc-widget-card {
    transition-duration: 0.01ms !important;
    animation-duration: 0.01ms !important;
  }
}
[data-rc-reduced="true"] .rc-glass-surface,
[data-rc-reduced="true"] .rc-glance-pill,
[data-rc-reduced="true"] .rc-host-btn,
[data-rc-reduced="true"] .rc-action-btn,
[data-rc-reduced="true"] .rc-friend-disc,
[data-rc-reduced="true"] .rc-widget-card {
  transition-duration: 0.01ms !important;
  animation-duration: 0.01ms !important;
}
`;

export function ensureRubberCanvasStyles(doc) {
  if (!doc || !doc.head || typeof doc.createElement !== "function" || typeof doc.head.append !== "function") return null;
  const existing = typeof doc.getElementById === "function"
    ? doc.getElementById(STYLE_ID)
    : (typeof doc.querySelector === "function" ? doc.querySelector(`#${STYLE_ID}`) : null);
  if (existing) return existing;
  const style = doc.createElement("style");
  style.id = STYLE_ID;
  if (typeof style.setAttribute === "function") style.setAttribute("data-rc-styles", "true");
  style.textContent = RUBBER_CANVAS_CSS;
  doc.head.append(style);
  return style;
}

// ---- Safe DOM helpers (textContent + createElementNS only) ----

function svgEl(doc, tag, attrs = {}) {
  const node = doc.createElementNS(SVG_NS, tag);
  for (const [k, v] of Object.entries(attrs)) node.setAttribute(k, String(v));
  return node;
}

function domEl(doc, tag, { cls = "", text = null, attrs = {}, style = "" } = {}, children = []) {
  const node = doc.createElement(tag);
  if (cls) node.className = cls;
  if (style) node.setAttribute("style", style);
  for (const [k, v] of Object.entries(attrs)) node.setAttribute(k, String(v));
  if (text !== null) node.textContent = String(text);
  for (const child of children) if (child) node.append(child);
  return node;
}

/** Builds a circular recessed-well mark ring around an icon path (safe DOM/SVG, zero innerHTML). */
export function buildMarkRingElement(doc, { iconPath, iconName = "extension", hue = RC_HUES.mint.glass, share = 0.82 } = {}) {
  const holder = domEl(doc, "span", {
    cls: "ue-glance-icon rc-mark-well",
    style: `--rc-item-hue:${hue};`,
    attrs: { "data-ue-icon": iconName, "aria-hidden": "true" },
  });
  if (typeof doc.createElementNS !== "function") return holder;
  const ringSvg = svgEl(doc, "svg", { class: "rc-ring-svg", viewBox: "0 0 100 100", "aria-hidden": "true" });
  const trk = svgEl(doc, "circle", { class: "rc-ring-trk", cx: 50, cy: 50, r: 43, pathLength: 360 });
  const litDeg = Math.max(20, Math.min(350, Math.round(360 * share)));
  const arc = svgEl(doc, "circle", {
    class: "rc-ring-arc",
    cx: 50,
    cy: 50,
    r: 43,
    pathLength: 360,
    "stroke-dasharray": `${litDeg} 360`,
    transform: `rotate(${Math.round(90 + (360 - litDeg) / 2)} 50 50)`,
  });
  ringSvg.append(trk, arc);
  holder.append(ringSvg);
  if (iconPath) {
    const glyph = svgEl(doc, "svg", {
      class: "rc-icon-glyph",
      viewBox: "0 0 24 24",
      width: 16,
      height: 16,
      fill: "none",
      stroke: "currentColor",
      "stroke-width": "1.9",
      "stroke-linecap": "round",
      "stroke-linejoin": "round",
      focusable: "false",
    });
    glyph.append(svgEl(doc, "path", { d: iconPath }));
    holder.append(glyph);
  }
  return holder;
}

/**
 * Polish #7: Builds the unified 0.3-overlap rimmed glass friend disc stack used across both portal and notice detail views.
 */
export function buildFriendDiscStack(doc, names = [], { diameter = 28, context = "portal" } = {}) {
  const stack = domEl(doc, "span", {
    cls: "rc-friend-stack",
    style: `--rc-disc-size:${diameter}px;`,
    attrs: {
      "data-rc-friend-stack": context,
      "data-rc-overlap": String(RC_FRIEND_STACK.overlapRatio),
      "aria-label": names.join(", "),
    },
  });
  names.forEach((name, idx) => {
    const initial = String(name || "?").trim().slice(0, 1).toUpperCase();
    const disc = domEl(doc, "span", {
      cls: "rc-friend-disc",
      text: initial,
      attrs: {
        "data-rc-friend": String(name),
        "data-rc-cut": idx > 0 ? "true" : "false",
        title: String(name),
      },
    });
    stack.append(disc);
  });
  return stack;
}

/**
 * Polish #1: Builds the notice detail dial keeping the subject's initial (e.g. "M") centered inside the timed ring,
 * with a small "48 s" caption underneath on headset/page and arc-only countdown on glasses.
 */
export function buildNoticeDial(doc, { initial = "M", secondsLeft = 48, totalSeconds = 60, surface = "headset", hue = null } = {}) {
  const share = clamp(totalSeconds > 0 ? secondsLeft / totalSeconds : 0, 0, 1);
  const strokeHue = hue || (surface === "glasses" ? RC_HUES.mint.glasses : RC_HUES.mint.glass);
  const dial = domEl(doc, "div", {
    cls: "rc-notice-dial",
    attrs: {
      "data-rc-notice-dial": "true",
      "data-rc-countdown-mode": surface === "glasses" ? "arc-only" : "caption-below",
      role: "timer",
      "aria-label": `${initial}, ${secondsLeft} seconds left`,
    },
  });
  if (typeof doc.createElementNS === "function") {
    const svg = svgEl(doc, "svg", { viewBox: "0 0 100 100", "aria-hidden": "true" });
    svg.append(svgEl(doc, "circle", {
      cx: 50, cy: 50, r: 44, fill: "none", stroke: "rgba(255,255,255,0.22)", "stroke-width": 4.4,
    }));
    svg.append(svgEl(doc, "circle", {
      cx: 50, cy: 50, r: 44, fill: "none", stroke: strokeHue, "stroke-width": 4.4,
      "stroke-linecap": "round", pathLength: 360,
      "stroke-dasharray": `${(360 * share).toFixed(2)} 360`,
      transform: "rotate(-90 50 50)",
    }));
    dial.append(svg);
  }
  const letter = domEl(doc, "span", {
    cls: "rc-notice-initial",
    text: String(initial).slice(0, 1).toUpperCase(),
    attrs: { "data-rc-notice-initial": "true" },
  });
  dial.append(letter);
  const caption = domEl(doc, "span", {
    cls: "rc-notice-caption",
    text: `${Math.max(0, Math.round(secondsLeft))} s`,
    attrs: { "data-rc-notice-caption": "true" },
  });
  const wrap = domEl(doc, "div", { cls: "rc-notice-dial-wrap" }, [dial, caption]);
  return { element: wrap, dial, letter, caption };
}

/**
 * Polish #3: Builds full-width equal-half primary & secondary glass buttons (12 px gap) spanning the card.
 */
export function buildActionButtonPair(doc, primary = { label: "Yes", onClick: null }, secondary = { label: "Later", onClick: null }) {
  const row = domEl(doc, "div", {
    cls: "rc-action-pair",
    attrs: { "data-rc-action-pair": "true", "data-rc-button-gap": String(RC_MOTION.buttonGapPx) },
  });
  const priBtn = domEl(doc, "button", {
    cls: "rc-action-btn rc-action-btn-pri",
    text: primary.label,
    attrs: { type: "button", "data-rc-action": "primary" },
  });
  const quiBtn = domEl(doc, "button", {
    cls: "rc-action-btn rc-action-btn-qui",
    text: secondary.label,
    attrs: { type: "button", "data-rc-action": "secondary" },
  });
  if (typeof primary.onClick === "function") priBtn.addEventListener("click", primary.onClick);
  if (typeof secondary.onClick === "function") quiBtn.addEventListener("click", secondary.onClick);
  row.append(priBtn, quiBtn);
  return { element: row, primary: priBtn, secondary: quiBtn };
}

/**
 * Builds a progressive rubber-canvas widget ("poll" | "notice" | "portal") supporting all 4 levels,
 * 3 surface classes, noon/night lighting, reduced motion, and all Round-10 polish rules (#1-#7).
 */
export function createRubberCanvasWidget(doc, { kind = "poll", level = "detail", surface = "headset", world = "noon", reduced = false } = {}) {
  ensureRubberCanvasStyles(doc);
  const state = { kind, level, surface, world, reduced };
  const host = domEl(doc, "div", {
    cls: "rc-widget-host",
    attrs: { "data-rc-widget": kind, "data-rc-surface": surface, "data-rc-world": world, ...(reduced ? { "data-rc-reduced": "true" } : {}) },
  });
  const card = domEl(doc, "article", {
    cls: "rc-glass-surface rc-widget-card",
    attrs: { "data-rc-level": level, "data-testid": `rc-widget-${kind}` },
  });
  host.append(card);

  function render() {
    card.setAttribute("data-rc-level", state.level);
    host.setAttribute("data-rc-surface", state.surface);
    host.setAttribute("data-rc-world", state.world);
    if (state.reduced) host.setAttribute("data-rc-reduced", "true");
    else host.removeAttribute("data-rc-reduced");
    card.replaceChildren();
    const isGlasses = state.surface === "glasses";
    if (state.level === "step" || state.level === "detail") {
      card.append(domEl(doc, "div", { cls: "rc-panel-handle", attrs: { "aria-hidden": "true" } }, [
        domEl(doc, "span", { cls: "rc-panel-handle-bar" }),
      ]));
    }
    if (state.kind === "poll") {
      const hue = isGlasses ? RC_HUES.blue.glasses : RC_HUES.blue.glass;
      const ringSize = state.level === "detail" ? 132 : 40;
      const dial = domEl(doc, "div", {
        cls: "rc-notice-dial",
        style: `width:${ringSize}px;height:${ringSize}px;align-self:center;`,
        attrs: { "data-rc-poll-dial": "true" },
      });
      if (typeof doc.createElementNS === "function") {
        const svg = svgEl(doc, "svg", { viewBox: "0 0 100 100", "aria-hidden": "true" });
        svg.append(svgEl(doc, "circle", { cx: 50, cy: 50, r: 44, fill: "none", stroke: "rgba(255,255,255,0.22)", "stroke-width": state.level === "detail" ? 4.8 : 6.5 }));
        svg.append(svgEl(doc, "circle", { cx: 50, cy: 50, r: 44, fill: "none", stroke: hue, "stroke-width": state.level === "detail" ? 4.8 : 6.5, "stroke-linecap": "round", pathLength: 360, "stroke-dasharray": "315 360", transform: "rotate(112 50 50)" }));
        dial.append(svg);
      }
      dial.append(domEl(doc, "span", { cls: "rc-notice-initial", style: `font-size:${state.level === "detail" ? 40 : 18}px;`, text: "7" }));
      if (state.level === "mark") { card.append(dial); return; }
      if (state.level === "glance") {
        card.append(dial, domEl(doc, "span", { cls: "rc-widget-title rc-text-scrim", style: "font-size:15.5px;", text: "Panels in Declare?" }));
        return;
      }
      if (state.level === "detail") {
        card.append(dial, domEl(doc, "p", { cls: "rc-widget-meta rc-text-scrim", style: "align-self:center;", text: "7 of 8 say yes · Closes at 9:40" }));
      }
      const promptBlock = domEl(doc, "div", { cls: "rc-text-scrim", attrs: { "data-rc-text-block": "true" } }, [
        domEl(doc, "p", { cls: "rc-widget-title", text: "Panels in Declare for the next release?" }),
      ]);
      const actions = buildActionButtonPair(doc, { label: "Yes" }, { label: "Later" });
      card.append(state.level === "step" ? domEl(doc, "div", { style: "display:flex;align-items:center;gap:12px;" }, [dial, promptBlock]) : promptBlock, actions.element);
      return;
    }
    if (state.kind === "notice") {
      const dialParts = buildNoticeDial(doc, { initial: "M", secondsLeft: 48, totalSeconds: 60, surface: state.surface });
      if (state.level === "mark") {
        dialParts.dial.style.width = "40px";
        dialParts.dial.style.height = "40px";
        dialParts.letter.style.fontSize = "18px";
        card.append(dialParts.dial);
        return;
      }
      if (state.level === "glance") {
        dialParts.dial.style.width = "38px";
        dialParts.dial.style.height = "38px";
        dialParts.letter.style.fontSize = "17px";
        card.append(dialParts.dial, domEl(doc, "span", { cls: "rc-widget-title rc-text-scrim", style: "font-size:15.5px;", text: "Mira wants to join" }));
        return;
      }
      if (state.level === "detail") card.append(dialParts.element);
      const promptBlock = domEl(doc, "div", { cls: "rc-text-scrim", attrs: { "data-rc-text-block": "true" } }, [
        domEl(doc, "p", { cls: "rc-widget-title", text: "Mira wants to join you here." }),
      ]);
      if (state.level === "detail") {
        const mutualRow = domEl(doc, "div", { style: "display:flex;align-items:center;gap:10px;" }, [
          buildFriendDiscStack(doc, ["Noor", "Kai"], { diameter: 28, context: "notice" }),
          domEl(doc, "span", { cls: "rc-widget-meta rc-text-scrim", text: "Met at the harbor meetup with Noor and Kai." }),
        ]);
        card.append(promptBlock, mutualRow, buildActionButtonPair(doc, { label: "Allow" }, { label: "Not now" }).element);
      } else {
        dialParts.dial.style.width = "44px";
        dialParts.dial.style.height = "44px";
        dialParts.letter.style.fontSize = "19px";
        card.append(domEl(doc, "div", { style: "display:flex;align-items:center;gap:12px;" }, [dialParts.dial, promptBlock]), buildActionButtonPair(doc, { label: "Allow" }, { label: "Not now" }).element);
      }
      return;
    }
    // portal
    const friendsRow = domEl(doc, "div", { style: "display:flex;align-items:center;gap:10px;" }, [
      buildFriendDiscStack(doc, ["Noor", "Kai", "Ines", "Theo", "Mira"], { diameter: 28, context: "portal" }),
      state.level === "detail"
        ? domEl(doc, "span", { cls: "rc-widget-meta rc-text-scrim", text: "Noor, Kai, Ines, Theo and Mira" })
        : null,
    ]);
    const promptBlock = domEl(doc, "div", { cls: "rc-text-scrim", attrs: { "data-rc-text-block": "true" } }, [
      domEl(doc, "p", { cls: "rc-widget-title", text: "5 friends are at the lantern race." }),
    ]);
    const portalBand = !isGlasses && (state.level === "step" || state.level === "detail")
      ? (() => {
        const h = state.level === "detail" ? 136 : 74;
        const wrap = domEl(doc, "div", {
          style: `position:relative;width:100%;height:${h}px;border-radius:18px;overflow:hidden;background:linear-gradient(180deg, #3c4663 0%, #242f48 42%, #19283a 64%, #142231 100%);box-shadow:inset 0 2px 6px rgba(0,0,0,0.34), inset 0 -1px 0 rgba(255,255,255,0.22);`,
          attrs: { "data-rc-portal-window": state.level, role: "img", "aria-label": "Lamplight Harbor lanterns on water" },
        });
        if (typeof doc.createElementNS === "function") {
          const svg = svgEl(doc, "svg", { viewBox: "0 0 320 136", preserveAspectRatio: "xMidYMid slice", style: "position:absolute;inset:0;width:100%;height:100%;", "aria-hidden": "true" });
          svg.append(svgEl(doc, "path", { d: "M0 64 Q80 48 160 58 T320 52 L320 136 L0 136 Z", fill: "rgba(18,28,44,0.68)" }));
          svg.append(svgEl(doc, "rect", { x: 0, y: 74, width: 320, height: 62, fill: "rgba(16,30,44,0.62)" }));
          const lanterns = [
            [168, 82, 2.6, 0.65], [156, 87, 3.0, 0.72], [174, 92, 3.4, 0.78],
            [144, 98, 4.2, 0.85], [164, 102, 4.6, 0.90], [186, 104, 4.0, 0.82],
            [128, 112, 5.4, 0.94], [158, 116, 5.8, 0.96], [202, 114, 5.0, 0.88],
          ];
          for (const [lx, ly, lr, lo] of lanterns) {
            svg.append(svgEl(doc, "circle", { cx: lx, cy: ly, r: lr * 2.8, fill: "#ffcb8c", opacity: (lo * 0.22).toFixed(2) }));
            svg.append(svgEl(doc, "rect", { x: lx - lr * 0.65, y: ly - lr * 0.8, width: lr * 1.3, height: lr * 1.6, rx: lr * 0.4, fill: "#ffe6bd", opacity: lo }));
            svg.append(svgEl(doc, "rect", { x: lx - lr * 0.45, y: ly + lr * 1.1, width: lr * 0.9, height: lr * 2.2, rx: lr * 0.3, fill: "#ffd396", opacity: (lo * 0.36).toFixed(2) }));
          }
          wrap.append(svg);
        }
        return wrap;
      })()
      : null;
    if (portalBand) card.append(portalBand);
    if (!isGlasses) card.append(friendsRow);
    card.append(promptBlock, buildActionButtonPair(doc, { label: "Go" }, { label: "Later" }).element);
  }

  render();
  return {
    element: host,
    card,
    setLevel(next) { if (RC_LEVELS.includes(next)) { state.level = next; render(); } },
    setMode({ surface: s, world: w, reduced: r } = {}) {
      if (s && RC_SURFACES.includes(s)) state.surface = s;
      if (w && RC_WORLDS.includes(w)) state.world = w;
      if (r !== undefined) state.reduced = !!r;
      render();
    },
    getState: () => ({ ...state }),
  };
}

// ---- Canvas 2D painters for 3D in-world surfaces (wow-extension-world-panel.mjs) ----

function roundedRectPath(pen, x, y, width, height, radius) {
  const r = Math.min(radius, width / 2, height / 2);
  pen.beginPath();
  pen.moveTo(x + r, y);
  pen.arcTo(x + width, y, x + width, y + height, r);
  pen.arcTo(x + width, y + height, x, y + height, r);
  pen.arcTo(x, y + height, x, y, r);
  pen.arcTo(x, y, x + width, y, r);
  pen.closePath();
}

function fittedText(pen, text, maxWidth) {
  const value = String(text || "");
  if (maxWidth <= 0) return "";
  if (pen.measureText(value).width <= maxWidth) return value;
  let cut = value;
  while (cut.length && pen.measureText(`${cut}…`).width > maxWidth) cut = cut.slice(0, -1);
  return `${cut}…`;
}

/**
 * Paints a 3D world glance mark (256 x 64) using Round-10 rubber-canvas glass/light-only materials.
 * Preserves bright readable pixels for line1 (y=12..32) and line2 (y=36..54) across all modes.
 */
function linearGrad(pen, x0, y0, x1, y1, stops, fallback) {
  if (typeof pen.createLinearGradient !== "function") return fallback;
  const grad = pen.createLinearGradient(x0, y0, x1, y1);
  if (!grad || typeof grad.addColorStop !== "function") return fallback;
  for (const [offset, color] of stops) grad.addColorStop(offset, color);
  return grad;
}

function radialGrad(pen, x0, y0, r0, x1, y1, r1, stops, fallback) {
  if (typeof pen.createRadialGradient !== "function") return fallback;
  const grad = pen.createRadialGradient(x0, y0, r0, x1, y1, r1);
  if (!grad || typeof grad.addColorStop !== "function") return fallback;
  for (const [offset, color] of stops) grad.addColorStop(offset, color);
  return grad;
}

export function paintRubberGlanceCanvas(pen, { width, height, line1 = "", line2 = "", iconPath = "", iconName = "extension", state = "", surface = "page", world = "night" } = {}) {
  const isGlasses = surface === "glasses";
  const isNoon = world === "noon" && !isGlasses;
  const hue = hueForIcon(iconName, surface);
  pen.clearRect(0, 0, width, height);

  if (!isGlasses) {
    const r = Math.min(height / 2 - 1, 30);
    roundedRectPath(pen, 1, 1, width - 2, height - 2, r);
    const baseGrad = isNoon
      ? linearGrad(pen, 0, 0, 0, height, [
          [0, "rgba(232, 236, 242, 0.90)"],
          [0.42, "rgba(218, 223, 230, 0.86)"],
          [1, "rgba(206, 212, 220, 0.88)"],
        ], "rgba(218, 223, 230, 0.88)")
      : linearGrad(pen, 0, 0, 0, height, [
          [0, "rgba(32, 38, 52, 0.92)"],
          [0.45, "rgba(20, 25, 36, 0.90)"],
          [1, "rgba(16, 21, 32, 0.94)"],
        ], "rgba(20, 25, 36, 0.92)");
    pen.fillStyle = baseGrad;
    pen.fill();

    // Specular top sheen band (white 0.22 fading over ~22 px)
    pen.save();
    if (typeof pen.clip === "function") pen.clip();
    const sheen = linearGrad(pen, 0, 1, 0, 24, [
      [0, isNoon ? "rgba(255, 255, 255, 0.36)" : "rgba(255, 255, 255, 0.22)"],
      [0.45, "rgba(255, 255, 255, 0.07)"],
      [1, "rgba(255, 255, 255, 0)"],
    ], "rgba(255, 255, 255, 0.10)");
    pen.fillStyle = sheen;
    pen.fillRect(0, 0, width, 24);

    // Polish #2: wide soft local darkening scrim behind the text block on noon worlds
    if (isNoon) {
      const scrim = radialGrad(pen, 142, 33, 10, 142, 33, 98, [
        [0, "rgba(14, 18, 28, 0.68)"],
        [0.55, "rgba(14, 18, 28, 0.46)"],
        [1, "rgba(14, 18, 28, 0.0)"],
      ], "rgba(14, 18, 28, 0.48)");
      pen.fillStyle = scrim;
      pen.fillRect(46, 2, width - 50, height - 4);
    }
    pen.restore();

    // Specular glass rim
    roundedRectPath(pen, 1, 1, width - 2, height - 2, r);
    const rimGrad = linearGrad(pen, 0, 0, 0, height, [
      [0, "rgba(255, 255, 255, 0.62)"],
      [0.35, "rgba(255, 255, 255, 0.22)"],
      [1, "rgba(255, 255, 255, 0.30)"],
    ], "rgba(255, 255, 255, 0.35)");
    pen.strokeStyle = rimGrad;
    pen.lineWidth = 1.2;
    pen.stroke();
  }

  // Recessed well + circular mark ring on left
  const cx = 29;
  const cy = height / 2;
  const ringR = 17.5;
  if (!isGlasses) {
    pen.beginPath();
    pen.arc(cx, cy, ringR - 2, 0, Math.PI * 2);
    pen.fillStyle = isNoon ? "rgba(16, 22, 34, 0.58)" : "rgba(8, 13, 24, 0.52)";
    pen.fill();
  }
  pen.beginPath();
  pen.arc(cx, cy, ringR, 0, Math.PI * 2);
  pen.strokeStyle = isGlasses ? "rgba(200, 228, 255, 0.34)" : "rgba(255, 255, 255, 0.24)";
  pen.lineWidth = 2.6;
  pen.stroke();

  pen.beginPath();
  pen.arc(cx, cy, ringR, Math.PI * 0.66, Math.PI * 2.34);
  pen.strokeStyle = hue;
  pen.lineWidth = 2.8;
  pen.lineCap = "round";
  pen.stroke();

  if (iconPath && typeof Path2D === "function") {
    pen.save();
    pen.translate(cx - 9, cy - 9);
    pen.scale(0.75, 0.75);
    pen.strokeStyle = "#ffffff";
    pen.lineWidth = 2.2;
    pen.lineCap = "round";
    pen.lineJoin = "round";
    pen.stroke(new Path2D(iconPath));
    pen.restore();
  }

  // State capsule badge on right
  let stateReserve = 0;
  if (state) {
    pen.font = "600 11.5px -apple-system, BlinkMacSystemFont, Inter, system-ui, sans-serif";
    const text = fittedText(pen, state, 72);
    const pillW = Math.min(82, Math.max(42, Math.ceil(pen.measureText(text).width) + 16));
    const pillH = 22;
    const pillX = width - pillW - 10;
    const pillY = 11;
    stateReserve = pillW + 14;
    roundedRectPath(pen, pillX, pillY, pillW, pillH, 11);
    pen.fillStyle = isGlasses
      ? "rgba(176, 212, 255, 0.16)"
      : isNoon
        ? "rgba(18, 24, 34, 0.68)"
        : "rgba(232, 236, 244, 0.14)";
    pen.fill();
    if (!isGlasses) {
      pen.strokeStyle = "rgba(255, 255, 255, 0.34)";
      pen.lineWidth = 0.8;
      pen.stroke();
    }
    pen.fillStyle = "#ffffff";
    pen.textAlign = "center";
    pen.textBaseline = "middle";
    pen.fillText(text, pillX + pillW / 2, pillY + pillH / 2 + 0.5);
    pen.textAlign = "left";
  }

  // Two calm high-contrast text lines (x = 55, y = 22 and y = 44)
  pen.textBaseline = "middle";
  pen.save();
  pen.shadowColor = isGlasses ? "rgba(255, 255, 255, 0.85)" : "rgba(0, 8, 20, 0.45)";
  pen.shadowBlur = isGlasses ? 1.5 : 3;
  pen.shadowOffsetY = isGlasses ? 0 : 0.5;
  pen.font = isGlasses
    ? "700 16px 'SF Pro Rounded', ui-rounded, -apple-system, system-ui, sans-serif"
    : "600 16px -apple-system, BlinkMacSystemFont, Inter, system-ui, sans-serif";
  pen.fillStyle = "#ffffff";
  pen.fillText(fittedText(pen, line1, width - 64 - stateReserve), 55, 22);

  pen.font = isGlasses
    ? "600 13px 'SF Pro Rounded', ui-rounded, -apple-system, system-ui, sans-serif"
    : "500 13px -apple-system, BlinkMacSystemFont, Inter, system-ui, sans-serif";
  pen.fillStyle = "rgba(255, 255, 255, 0.90)";
  pen.fillText(fittedText(pen, line2, width - 66), 55, 44);
  pen.restore();
}

/**
 * Paints the 3D world card host strip (header = 32 px) using Round-10 rubber-canvas glass while
 * preserving exact control hit-test coordinates (`controls`).
 */
export function paintRubberStripCanvas(pen, { label = "", layout, controls, controlText, surface = "page", world = "night" } = {}) {
  const isGlasses = surface === "glasses";
  const isNoon = world === "noon" && !isGlasses;
  if (!isGlasses) {
    const grad = isNoon
      ? linearGrad(pen, 0, 0, 0, layout.header, [
          [0, "rgba(226, 230, 236, 0.95)"],
          [1, "rgba(208, 214, 222, 0.94)"],
        ], "rgba(218, 223, 230, 0.95)")
      : linearGrad(pen, 0, 0, 0, layout.header, [
          [0, "rgba(30, 36, 48, 0.97)"],
          [1, "rgba(18, 23, 34, 0.97)"],
        ], "rgba(24, 29, 40, 0.97)");
    pen.fillStyle = grad;
    pen.fillRect(0, 0, layout.width, layout.header);
    // Specular top highlight
    const sheen = linearGrad(pen, 0, 0, 0, 14, [
      [0, "rgba(255, 255, 255, 0.24)"],
      [1, "rgba(255, 255, 255, 0)"],
    ], "rgba(255, 255, 255, 0.12)");
    pen.fillStyle = sheen;
    pen.fillRect(0, 0, layout.width, 14);
    // Hairline divider
    pen.fillStyle = isNoon ? "rgba(20, 26, 36, 0.16)" : "rgba(255, 255, 255, 0.18)";
    pen.fillRect(0, layout.header - 1, layout.width, 1);
  } else {
    pen.clearRect(0, 0, layout.width, layout.header);
  }

  const minControlX = Math.min(...Object.values(controls).map(([x]) => x));
  if (isNoon) {
    const labelScrim = linearGrad(pen, 0, 0, Math.max(80, minControlX - 8), 0, [
      [0, "rgba(14, 18, 28, 0.64)"],
      [0.75, "rgba(14, 18, 28, 0.50)"],
      [1, "rgba(14, 18, 28, 0)"],
    ], "rgba(14, 18, 28, 0.54)");
    pen.fillStyle = labelScrim;
    pen.fillRect(0, 0, Math.max(80, minControlX - 8), layout.header - 1);
  }
  pen.textBaseline = "middle";
  pen.font = "600 13.5px -apple-system, BlinkMacSystemFont, Inter, system-ui, sans-serif";
  pen.fillStyle = "#ffffff";
  pen.fillText(fittedText(pen, label, minControlX - 20), 12, layout.header / 2);

  for (const [name, [x, y, w, h]] of Object.entries(controls)) {
    const text = controlText[name] || "";
    const isPrimary = name === "open";
    roundedRectPath(pen, x, y, w, h, h / 2);
    if (isGlasses) {
      pen.fillStyle = isPrimary ? "rgba(176, 212, 255, 0.22)" : "rgba(176, 212, 255, 0.12)";
      pen.fill();
    } else {
      pen.fillStyle = isNoon
        ? (isPrimary ? "rgba(18, 24, 34, 0.72)" : "rgba(18, 24, 34, 0.58)")
        : (isPrimary ? "rgba(232, 236, 244, 0.22)" : "rgba(232, 236, 244, 0.11)");
      pen.fill();
      pen.strokeStyle = isPrimary ? "rgba(255, 255, 255, 0.48)" : "rgba(255, 255, 255, 0.26)";
      pen.lineWidth = 0.85;
      pen.stroke();
    }
    pen.fillStyle = "#ffffff";
    pen.textAlign = "center";
    pen.font = text.length > 1
      ? "600 11.5px -apple-system, BlinkMacSystemFont, Inter, system-ui, sans-serif"
      : "600 14.5px -apple-system, BlinkMacSystemFont, Inter, system-ui, sans-serif";
    pen.fillText(text, x + w / 2, y + h / 2 + 0.5);
    pen.textAlign = "left";
  }
}

export default {
  RC_SURFACES,
  RC_WORLDS,
  RC_LEVELS,
  RC_HUES,
  RC_GLASS,
  RC_MOTION,
  RC_FRIEND_STACK,
  RC_PORTAL_ARRIVAL,
  RUBBER_CANVAS_CSS,
  hueForIcon,
  clamp,
  lerp,
  cubicOut,
  smoothstep,
  springValue,
  srgbToLinear,
  relativeLuminance,
  contrastRatio,
  compositeOver,
  verifyTextContrast,
  leaveFirstSchedule,
  stopAbsorptionPhase,
  risingTrajectory,
  filterArrivalLanterns,
  isReducedMotion,
  getSurfaceMode,
  setSurfaceMode,
  subscribeSurfaceMode,
  ensureRubberCanvasStyles,
  buildMarkRingElement,
  buildFriendDiscStack,
  buildNoticeDial,
  buildActionButtonPair,
  createRubberCanvasWidget,
  paintRubberGlanceCanvas,
  paintRubberStripCanvas,
};
