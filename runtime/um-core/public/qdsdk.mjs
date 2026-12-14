/**
 * Quiet Discovery Client SDK (`qdsdk`).
 *
 * Isomorphic ES module (browser + Node) providing:
 * - Deterministic SHA-256 SRI & `storeCopyName` computation + WASM binary bounds verification
 * - Safe HTML/CSS panel parser & validator (pure JS structural checks parity-aligned with host filter)
 * - Runtime budget ceiling verification (memory, initMs, eventMs, eventHardMs, secondMs, timers, panel rate)
 * - Provisional `osl:*` & `EXT-OPT §O16` closed glance checks + `Base §3.1.3` grant-trail scan
 * - Pre-engage / post-engage outbound leak surface auditor
 */

import { bytesToBase64, bytesToBase64Url, sha256Bytes } from "./universal-manifest.mjs";
import {
  checkWireTypeDiscipline,
  scanGrantTrailProjection,
  validateGlanceO16,
  ADVANCE_FETCH_CAP_BYTES,
} from "./umqd.mjs";
import { auditStatusNetworkTrace } from "./umstatus.mjs";

export const QDSDK_MAX_WASM_BYTES = ADVANCE_FETCH_CAP_BYTES; // 8 MiB
export const QDSDK_MIN_WASM_BYTES = 8;

export const QDSDK_BUDGET_CEILINGS = Object.freeze({
  memoryBytes: 64 * 1024 * 1024,
  memoryMiB: 64,
  initMs: 500,
  eventMs: 20,
  eventHardMs: 250,
  secondMs: 250,
  timers: 32,
  panelSetsPerSecond: 4,
  maxDocumentBytes: 65536,
  maxElements: 400,
  maxDepth: 16,
});

export const SAFE_PANEL_TAGS = Object.freeze(new Set([
  "section", "article", "header", "footer", "nav", "aside", "main",
  "h1", "h2", "h3", "h4", "h5", "h6",
  "p", "div", "span", "strong", "em", "small", "code", "pre", "blockquote", "hr", "br",
  "ul", "ol", "li", "dl", "dt", "dd",
  "table", "thead", "tbody", "tr", "th", "td", "caption",
  "a", "button", "label", "input", "select", "option", "textarea", "form", "fieldset", "legend",
  "progress", "meter", "details", "summary", "figure", "figcaption", "img",
]));

export const FORBIDDEN_PANEL_TAGS = Object.freeze(new Set([
  "script", "iframe", "frame", "frameset", "object", "embed", "applet",
  "svg", "math", "link", "meta", "base", "template", "slot", "noscript",
  "canvas", "video", "audio", "source", "track", "picture",
]));

export const SAFE_PANEL_ATTRS = Object.freeze(new Set([
  "id", "class", "role", "title", "alt", "placeholder", "value", "type", "name",
  "disabled", "checked", "selected", "readonly", "min", "max", "step", "rows", "cols",
  "for", "href", "src", "style", "tabindex", "open", "colspan", "rowspan",
]));

export const SAFE_CSS_PROPERTIES = Object.freeze(new Set([
  "display", "flex", "flex-direction", "flex-wrap", "justify-content", "align-items", "gap",
  "grid", "grid-template-columns", "grid-gap",
  "width", "max-width", "min-width", "height", "max-height", "min-height",
  "margin", "margin-top", "margin-right", "margin-bottom", "margin-left",
  "padding", "padding-top", "padding-right", "padding-bottom", "padding-left",
  "border", "border-top", "border-right", "border-bottom", "border-left", "border-radius", "border-color",
  "color", "background", "background-color", "opacity",
  "font-family", "font-size", "font-weight", "line-height", "text-align", "text-decoration", "white-space", "overflow-wrap",
  "overflow", "overflow-x", "overflow-y", "box-sizing", "cursor",
]));

export function validateSafeStylesheetBlock(cssText) {
  if (typeof cssText !== "string") return { ok: false, detail: "style content must be string", rebuilt: "" };
  const lower = cssText.toLowerCase();
  if (/@|url\s*\(|image-set\s*\(|expression\s*\(|-moz-binding|behavior\s*:|javascript\s*:/.test(lower)) {
    return { ok: false, detail: "stylesheet contains forbidden at-rule, remote url(), or expression()", rebuilt: "" };
  }
  const stripped = cssText.replace(/\/\*[\s\S]*?\*\//g, "");
  const rebuiltRules = [];
  let cursor = 0;
  const ruleRe = /([^{}]+)\{([^{}]*)\}/g;
  let m;
  while ((m = ruleRe.exec(stripped)) !== null) {
    if (stripped.slice(cursor, m.index).trim()) {
      return { ok: false, detail: "malformed CSS stylesheet outside selector blocks", rebuilt: "" };
    }
    cursor = ruleRe.lastIndex;
    const selector = m[1].trim();
    const decls = m[2].trim();
    if (!selector || /[<>]/.test(selector)) {
      return { ok: false, detail: `unsafe CSS selector ${JSON.stringify(selector)}`, rebuilt: "" };
    }
    const declCheck = validateSafeCssText(decls);
    if (!declCheck.ok) return declCheck;
    rebuiltRules.push(`${selector} { ${declCheck.rebuilt} }`);
  }
  if (stripped.slice(cursor).trim()) {
    return { ok: false, detail: "unterminated CSS rule block in <style>", rebuilt: "" };
  }
  return { ok: true, detail: null, rebuilt: rebuiltRules.join(" ") };
}

const WASM_MAGIC = Uint8Array.from([0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00]);
const TEXT_ENCODER = new TextEncoder();

function isPlainObject(v) {
  return Boolean(v) && typeof v === "object" && !Array.isArray(v);
}

/**
 * Compute canonical `sha256-<base64>` SRI integrity & `sha256-<base64url>.wasm` place copy name.
 */
export function computeSriAndStoreCopyName(bytes) {
  if (!(bytes instanceof Uint8Array)) {
    throw new Error("computeSriAndStoreCopyName requires Uint8Array");
  }
  const digest = sha256Bytes(bytes);
  const integrity = `sha256-${bytesToBase64(digest)}`;
  const storeCopyName = `sha256-${bytesToBase64Url(digest)}.wasm`;
  return { integrity, storeCopyName, digestBytes: digest };
}

/**
 * Validate WASM module magic/version header and size bounds (8 .. 8 MiB).
 */
export function validateWasmBinary(bytes) {
  if (!(bytes instanceof Uint8Array)) {
    return { ok: false, reasonCode: "um:reason:qdsdk:invalid-wasm", detail: "wasm bytes must be Uint8Array" };
  }
  if (bytes.length < QDSDK_MIN_WASM_BYTES || bytes.length > QDSDK_MAX_WASM_BYTES) {
    return {
      ok: false,
      reasonCode: "um:reason:qdsdk:wasm-size-out-of-bounds",
      detail: `wasm byte length ${bytes.length} outside [${QDSDK_MIN_WASM_BYTES}, ${QDSDK_MAX_WASM_BYTES}]`,
    };
  }
  for (let i = 0; i < WASM_MAGIC.length; i += 1) {
    if (bytes[i] !== WASM_MAGIC[i]) {
      return {
        ok: false,
        reasonCode: "um:reason:qdsdk:invalid-wasm-magic",
        detail: "wasm module missing valid \\0asm v1 magic header",
      };
    }
  }
  return { ok: true, reasonCode: null, detail: null };
}

/**
 * Validate runtime resource budgets against host ceilings.
 */
export function validateRuntimeBudgets(limits = {}, observed = {}) {
  const violations = [];
  if (isPlainObject(limits)) {
    const mem = limits.memoryBytes !== undefined
      ? limits.memoryBytes
      : (limits.memoryMiB !== undefined ? limits.memoryMiB * 1024 * 1024 : 0);
    if (mem < 0 || mem > QDSDK_BUDGET_CEILINGS.memoryBytes) {
      violations.push(`memory ceiling exceeded: ${mem} > ${QDSDK_BUDGET_CEILINGS.memoryBytes}`);
    }
    const checkCap = (name, val, max) => {
      if (val !== undefined && (!Number.isFinite(val) || val <= 0 || val > max)) {
        violations.push(`${name} ceiling exceeded: ${val} (max ${max})`);
      }
    };
    checkCap("initMs", limits.initMs, QDSDK_BUDGET_CEILINGS.initMs);
    checkCap("eventMs", limits.eventMs, QDSDK_BUDGET_CEILINGS.eventMs);
    checkCap("eventHardMs", limits.eventHardMs, QDSDK_BUDGET_CEILINGS.eventHardMs);
    checkCap("secondMs", limits.secondMs, QDSDK_BUDGET_CEILINGS.secondMs);
    checkCap("timers", limits.timers, QDSDK_BUDGET_CEILINGS.timers);
    checkCap("panelSetsPerSecond", limits.panelSetsPerSecond, QDSDK_BUDGET_CEILINGS.panelSetsPerSecond);
  }
  if (isPlainObject(observed)) {
    if (observed.peakMemoryBytes !== undefined && observed.peakMemoryBytes > QDSDK_BUDGET_CEILINGS.memoryBytes) {
      violations.push(`observed peakMemoryBytes ${observed.peakMemoryBytes} > ${QDSDK_BUDGET_CEILINGS.memoryBytes}`);
    }
    if (observed.initMs !== undefined && observed.initMs > QDSDK_BUDGET_CEILINGS.initMs) {
      violations.push(`observed initMs ${observed.initMs} > ${QDSDK_BUDGET_CEILINGS.initMs}`);
    }
    if (observed.eventMs !== undefined && observed.eventMs > QDSDK_BUDGET_CEILINGS.eventHardMs) {
      violations.push(`observed eventMs ${observed.eventMs} > hard limit ${QDSDK_BUDGET_CEILINGS.eventHardMs}`);
    }
    if (observed.secondMs !== undefined && observed.secondMs > QDSDK_BUDGET_CEILINGS.secondMs) {
      violations.push(`observed secondMs ${observed.secondMs} > ${QDSDK_BUDGET_CEILINGS.secondMs}`);
    }
    if (observed.activeTimers !== undefined && observed.activeTimers > QDSDK_BUDGET_CEILINGS.timers) {
      violations.push(`observed activeTimers ${observed.activeTimers} > ${QDSDK_BUDGET_CEILINGS.timers}`);
    }
    if (observed.panelSetsInWindow !== undefined && observed.panelSetsInWindow > QDSDK_BUDGET_CEILINGS.panelSetsPerSecond) {
      violations.push(`observed panelSetsInWindow ${observed.panelSetsInWindow} > ${QDSDK_BUDGET_CEILINGS.panelSetsPerSecond}`);
    }
  }
  return {
    ok: violations.length === 0,
    reasonCode: violations.length ? "um:reason:qdsdk:budget-exceeded" : null,
    violations,
  };
}

/**
 * Validate inline CSS declarations strictly against safe visual subset (zero url(), @import, expression, fixed position).
 */
export function validateSafeCssText(styleText) {
  if (typeof styleText !== "string") return { ok: false, detail: "style must be string", rebuilt: "" };
  const lower = styleText.toLowerCase();
  if (/url\s*\(|image-set\s*\(|expression\s*\(|@import|-moz-binding|behavior\s*:|javascript\s*:/.test(lower)) {
    return { ok: false, detail: "CSS contains forbidden remote reference or scriptable expression", rebuilt: "" };
  }
  const declarations = styleText.split(";").map((s) => s.trim()).filter(Boolean);
  const safeParts = [];
  for (const decl of declarations) {
    const colon = decl.indexOf(":");
    if (colon <= 0) return { ok: false, detail: `malformed CSS declaration ${JSON.stringify(decl)}`, rebuilt: "" };
    const prop = decl.slice(0, colon).trim().toLowerCase();
    const val = decl.slice(colon + 1).trim();
    if (!SAFE_CSS_PROPERTIES.has(prop)) {
      return { ok: false, detail: `disallowed CSS property ${JSON.stringify(prop)}`, rebuilt: "" };
    }
    if (prop === "position" || /\b(fixed|sticky)\b/i.test(val)) {
      return { ok: false, detail: `disallowed CSS positioning in ${JSON.stringify(decl)}`, rebuilt: "" };
    }
    safeParts.push(`${prop}:${val}`);
  }
  return { ok: true, detail: null, rebuilt: safeParts.join(";") };
}

function escapeHtmlText(text) {
  return String(text)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function parseAttributes(attrSource) {
  const attrs = [];
  const re = /([a-zA-Z_:][a-zA-Z0-9_.:-]*)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g;
  let match;
  while ((match = re.exec(attrSource)) !== null) {
    const name = match[1].toLowerCase();
    const val = match[2] ?? match[3] ?? match[4] ?? "";
    attrs.push([name, val]);
  }
  return attrs;
}

/**
 * Pure-JS safe HTML panel tokenizer, AST/structural validator & canonical rebuilder.
 * Enforces tag allowlist, zero event handlers (`on*`), zero remote beacons (`http://`/`https://` in img src),
 * zero `javascript:`/`vbscript:`/`data:text/html` URLs, safe CSS, and byte/element/depth bounds.
 */
export function parseAndRebuildSafePanel(html, limits = {}) {
  const maxDocumentBytes = limits.maxDocumentBytes ?? QDSDK_BUDGET_CEILINGS.maxDocumentBytes;
  const maxElements = limits.maxElements ?? QDSDK_BUDGET_CEILINGS.maxElements;
  const maxDepth = limits.maxDepth ?? QDSDK_BUDGET_CEILINGS.maxDepth;

  if (typeof html !== "string") {
    return { ok: false, reasonCode: "um:reason:qdsdk:unsafe-panel", detail: "panel HTML must be a string", rebuiltHtml: "", elements: 0, maxDepthSeen: 0 };
  }
  const byteLength = TEXT_ENCODER.encode(html).length;
  if (byteLength > maxDocumentBytes) {
    return {
      ok: false,
      reasonCode: "um:reason:qdsdk:panel-too-large",
      detail: `panel HTML ${byteLength} bytes exceeds maxDocumentBytes ${maxDocumentBytes}`,
      rebuiltHtml: "",
      elements: 0,
      maxDepthSeen: 0,
    };
  }
  if (/<!--[\s\S]*?-->/.test(html) && /<script|onerror|onload|javascript:/i.test(html)) {
    return { ok: false, reasonCode: "um:reason:qdsdk:unsafe-panel", detail: "suspicious comment payload", rebuiltHtml: "", elements: 0, maxDepthSeen: 0 };
  }

  // Extract and validate scoped <style> blocks against safe CSS subset before HTML tag pass
  let scrubbedHtml = html;
  const styleBlocks = [];
  const styleRe = /<style\b([^>]*)>([\s\S]*?)<\/style>/gi;
  let sm;
  let styleCursor = 0;
  const htmlPieces = [];
  while ((sm = styleRe.exec(html)) !== null) {
    if (sm[1] && sm[1].trim()) {
      return { ok: false, reasonCode: "um:reason:qdsdk:unsafe-panel", detail: "<style> cannot carry attributes", rebuiltHtml: "", elements: 0, maxDepthSeen: 0 };
    }
    const styleCheck = validateSafeStylesheetBlock(sm[2]);
    if (!styleCheck.ok) {
      return { ok: false, reasonCode: "um:reason:qdsdk:unsafe-panel", detail: styleCheck.detail, rebuiltHtml: "", elements: 0, maxDepthSeen: 0 };
    }
    htmlPieces.push(html.slice(styleCursor, sm.index));
    styleCursor = styleRe.lastIndex;
    styleBlocks.push(`<style>${styleCheck.rebuilt}</style>`);
  }
  htmlPieces.push(html.slice(styleCursor));
  scrubbedHtml = htmlPieces.join("");
  if (/<style\b|<\/style>/i.test(scrubbedHtml)) {
    return { ok: false, reasonCode: "um:reason:qdsdk:unsafe-panel", detail: "unclosed or nested <style> tag", rebuiltHtml: "", elements: 0, maxDepthSeen: 0 };
  }

  const VOID_TAGS = new Set(["br", "hr", "img", "input"]);
  const stack = [];
  const out = [...styleBlocks];
  let elements = 0;
  let maxDepthSeen = 0;
  let cursor = 0;
  const tagRe = /<\/?([a-zA-Z][a-zA-Z0-9-]*)\b([^>]*)>/g;
  let m;

  while ((m = tagRe.exec(scrubbedHtml)) !== null) {
    if (m.index > cursor) {
      out.push(escapeHtmlText(scrubbedHtml.slice(cursor, m.index)));
    }
    cursor = tagRe.lastIndex;
    const rawTag = m[0];
    const tag = m[1].toLowerCase();
    const attrPart = m[2] || "";
    const isClosing = rawTag.startsWith("</");
    const selfClosing = rawTag.endsWith("/>") || VOID_TAGS.has(tag);

    if (FORBIDDEN_PANEL_TAGS.has(tag) || !SAFE_PANEL_TAGS.has(tag)) {
      return {
        ok: false,
        reasonCode: "um:reason:qdsdk:unsafe-panel",
        detail: `forbidden panel element <${tag}>`,
        rebuiltHtml: "",
        elements,
        maxDepthSeen,
      };
    }

    if (isClosing) {
      if (stack.length && stack[stack.length - 1] === tag) {
        stack.pop();
      } else {
        return {
          ok: false,
          reasonCode: "um:reason:qdsdk:unsafe-panel",
          detail: `unmatched closing tag </${tag}>`,
          rebuiltHtml: "",
          elements,
          maxDepthSeen,
        };
      }
      out.push(`</${tag}>`);
      continue;
    }

    elements += 1;
    if (elements > maxElements) {
      return {
        ok: false,
        reasonCode: "um:reason:qdsdk:panel-element-limit",
        detail: `panel element count ${elements} exceeds limit ${maxElements}`,
        rebuiltHtml: "",
        elements,
        maxDepthSeen,
      };
    }
    const cleanAttrs = [];
    const parsedAttrs = parseAttributes(attrPart.replace(/\/$/, ""));
    if (tag === "form" && parsedAttrs.some(([k]) => k === "action" || k === "method")) {
      return { ok: false, reasonCode: "um:reason:qdsdk:unsafe-panel", detail: "external <form> submission attributes (action/method) are forbidden", rebuiltHtml: "", elements, maxDepthSeen };
    }
    if (tag === "input" && parsedAttrs.some(([k, v]) => k === "type" && v.trim().toLowerCase() === "password")) {
      return { ok: false, reasonCode: "um:reason:qdsdk:unsafe-panel", detail: "<input type='password'> is forbidden in extension panels", rebuiltHtml: "", elements, maxDepthSeen };
    }
    for (const [attrName, attrVal] of parsedAttrs) {
      if (attrName.startsWith("on") || attrName === "srcdoc" || attrName === "formaction" || attrName === "xlink:href") {
        return {
          ok: false,
          reasonCode: "um:reason:qdsdk:unsafe-panel",
          detail: `forbidden panel attribute ${attrName}`,
          rebuiltHtml: "",
          elements,
          maxDepthSeen,
        };
      }
      const allowedAttr = SAFE_PANEL_ATTRS.has(attrName) || /^aria-[a-z0-9-]+$/.test(attrName) || /^data-ue-[a-z0-9-]+$/.test(attrName);
      if (!allowedAttr) {
        return {
          ok: false,
          reasonCode: "um:reason:qdsdk:unsafe-panel",
          detail: `disallowed panel attribute ${attrName}`,
          rebuiltHtml: "",
          elements,
          maxDepthSeen,
        };
      }
      if (attrName === "style") {
        const css = validateSafeCssText(attrVal);
        if (!css.ok) {
          return { ok: false, reasonCode: "um:reason:qdsdk:unsafe-panel", detail: css.detail, rebuiltHtml: "", elements, maxDepthSeen };
        }
        cleanAttrs.push(`style="${escapeHtmlText(css.rebuilt)}"`);
        continue;
      }
      if (attrName === "src" || attrName === "href") {
        const trimmed = attrVal.trim();
        const lowerVal = trimmed.toLowerCase().replace(/[\x00-\x20]/g, "");
        if (/^(javascript|vbscript|file):/.test(lowerVal)) {
          return { ok: false, reasonCode: "um:reason:qdsdk:unsafe-panel", detail: `forbidden URL scheme in ${attrName}`, rebuiltHtml: "", elements, maxDepthSeen };
        }
        if (attrName === "src") {
          // Reject external network image URLs (beacon leaks!) and unsafe SVG/HTML data URLs
          if (/^https?:\/\//i.test(trimmed) || /^\/\//.test(trimmed)) {
            return { ok: false, reasonCode: "um:reason:qdsdk:unsafe-panel-network-src", detail: "panel <img src> cannot trigger external network fetches", rebuiltHtml: "", elements, maxDepthSeen };
          }
          if (/^data:/i.test(lowerVal) && !/^data:image\/(?:png|jpeg|webp|gif);base64,/i.test(lowerVal)) {
            return { ok: false, reasonCode: "um:reason:qdsdk:unsafe-panel", detail: "only raster base64 data:image/* allowed in panel src", rebuiltHtml: "", elements, maxDepthSeen };
          }
        } else if (attrName === "href" && /^data:/i.test(lowerVal)) {
          return { ok: false, reasonCode: "um:reason:qdsdk:unsafe-panel", detail: "data: links forbidden in panel href", rebuiltHtml: "", elements, maxDepthSeen };
        }
      }
      cleanAttrs.push(attrVal === "" ? attrName : `${attrName}="${escapeHtmlText(attrVal)}"`);
    }

    if (!selfClosing) {
      stack.push(tag);
      if (stack.length > maxDepth) {
        return {
          ok: false,
          reasonCode: "um:reason:qdsdk:panel-depth-limit",
          detail: `panel element nesting depth ${stack.length} exceeds limit ${maxDepth}`,
          rebuiltHtml: "",
          elements,
          maxDepthSeen: stack.length,
        };
      }
    }
    maxDepthSeen = Math.max(maxDepthSeen, stack.length);
    const attrStr = cleanAttrs.length ? ` ${cleanAttrs.join(" ")}` : "";
    out.push(`<${tag}${attrStr}>`);
  }

  if (cursor < scrubbedHtml.length) {
    out.push(escapeHtmlText(scrubbedHtml.slice(cursor)));
  }
  if (stack.length > 0) {
    return {
      ok: false,
      reasonCode: "um:reason:qdsdk:unsafe-panel",
      detail: `unclosed panel tag <${stack[stack.length - 1]}>`,
      rebuiltHtml: "",
      elements,
      maxDepthSeen,
    };
  }
  return {
    ok: true,
    reasonCode: null,
    detail: null,
    rebuiltHtml: out.join(""),
    elements,
    maxDepthSeen,
    byteLength,
  };
}

/**
 * Audit Quiet Discovery outbound telemetry, network trace, cookies, and persistent IDs.
 */
export function checkLeakSurface({
  placeOrigin = "",
  preEngageRequests = [],
  postEngageRequests = [],
  outboundPayloads = [],
  telemetryEvents = [],
  cookies = [],
  persistentIds = [],
  makerFetchApproved = false,
} = {}) {
  const violations = [];

  if (Array.isArray(cookies) && cookies.length > 0) {
    violations.push({ code: "um:reason:privacy:cookies-present", detail: "Quiet Discovery client must store 0 cookies" });
  }
  if (Array.isArray(persistentIds) && persistentIds.length > 0) {
    violations.push({ code: "um:reason:privacy:persistent-id-present", detail: "Quiet Discovery client must generate 0 cross-world persistent IDs" });
  }
  for (let i = 0; i < (telemetryEvents || []).length; i += 1) {
    const ev = telemetryEvents[i];
    const kind = String(ev?.kind || ev || "").toLowerCase();
    if (/hover|gaze|dwell|viewerpose|glance-view|view/.test(kind)) {
      violations.push({ code: "um:reason:privacy:telemetry-leak", detail: `forbidden passive telemetry event ${kind}` });
    } else {
      violations.push({ code: "um:reason:privacy:telemetry-leak", detail: `unexpected telemetry emission ${kind}` });
    }
  }

  const statusAudit = auditStatusNetworkTrace(
    (preEngageRequests || []).map((r) => ({ ...r, phase: "pre-engagement" })),
    { placeOrigin, engagementState: "pre-engagement" }
  );
  if (!statusAudit.ok) {
    violations.push(...statusAudit.violations);
  }

  for (const req of preEngageRequests || []) {
    if (!isPlainObject(req) || typeof req.url !== "string") continue;
    try {
      const origin = new URL(req.url).origin;
      if (placeOrigin && origin !== placeOrigin) {
        violations.push({
          code: "um:reason:qd:pre-engage-leak",
          detail: `pre-engagement request to non-place origin ${origin} (expected ${placeOrigin})`,
        });
      }
    } catch {
      violations.push({ code: "um:reason:structure:malformed", detail: `invalid request URL ${req.url}` });
    }
  }

  for (const req of postEngageRequests || []) {
    if (!isPlainObject(req)) continue;
    if (req.kind === "maker-code-fetch" && !makerFetchApproved) {
      violations.push({
        code: "um:reason:qd:maker-fetch-unprompted",
        detail: "maker code fetch attempted before visitor confirmation",
      });
    }
  }

  for (let i = 0; i < (outboundPayloads || []).length; i += 1) {
    const scan = scanGrantTrailProjection(outboundPayloads[i]);
    if (!scan.ok) {
      violations.push({ code: scan.reasonCode, detail: scan.detail });
    }
  }

  return {
    ok: violations.length === 0,
    telemetryEmissions: (telemetryEvents || []).length,
    violations,
  };
}

/**
 * Validate and pack a complete Quiet Discovery extension bundle completely offline.
 */
export function packQuietExtension({
  manifest,
  wasmBytes,
  declaredIntegrity = null,
  glance = null,
  panelHtml = "<section><p>Quiet Extension</p></section>",
  limits = {},
  observedBudgets = {},
  outboundPayloads = [],
  allowProvisionalOsl = false,
  requireO16Glance = true,
} = {}) {
  const wasmCheck = validateWasmBinary(wasmBytes);
  if (!wasmCheck.ok) return wasmCheck;

  const { integrity, storeCopyName } = computeSriAndStoreCopyName(wasmBytes);
  if (declaredIntegrity && declaredIntegrity !== integrity) {
    return {
      ok: false,
      reasonCode: "um:reason:qdsdk:sri-mismatch",
      detail: `declared integrity ${declaredIntegrity} mismatches computed ${integrity}`,
    };
  }

  if (manifest) {
    const wire = checkWireTypeDiscipline(manifest, { allowProvisionalOsl });
    if (!wire.ok) return wire;
    const trail = scanGrantTrailProjection(manifest);
    if (!trail.ok) return trail;
  }

  if (glance !== null) {
    const glanceCheck = validateGlanceO16(glance, { requireO16: requireO16Glance });
    if (!glanceCheck.ok) return glanceCheck;
  }

  const budgetCheck = validateRuntimeBudgets(limits, observedBudgets);
  if (!budgetCheck.ok) return budgetCheck;

  const panelCheck = parseAndRebuildSafePanel(panelHtml, limits);
  if (!panelCheck.ok) return panelCheck;

  for (const payload of outboundPayloads || []) {
    const scan = scanGrantTrailProjection(payload);
    if (!scan.ok) return scan;
  }

  return {
    ok: true,
    integrity,
    storeCopyName,
    wasmByteLength: wasmBytes.length,
    rebuiltPanelHtml: panelCheck.rebuiltHtml,
    panelStats: {
      bytes: panelCheck.byteLength,
      elements: panelCheck.elements,
      maxDepth: panelCheck.maxDepthSeen,
    },
    budgets: { ...QDSDK_BUDGET_CEILINGS, ...limits },
  };
}

export default {
  QDSDK_MAX_WASM_BYTES,
  QDSDK_MIN_WASM_BYTES,
  QDSDK_BUDGET_CEILINGS,
  SAFE_PANEL_TAGS,
  FORBIDDEN_PANEL_TAGS,
  computeSriAndStoreCopyName,
  validateWasmBinary,
  validateRuntimeBudgets,
  validateSafeCssText,
  parseAndRebuildSafePanel,
  checkLeakSurface,
  packQuietExtension,
};
