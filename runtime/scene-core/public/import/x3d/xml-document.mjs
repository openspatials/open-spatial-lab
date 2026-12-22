// X3D XML (.x3d) parser for outside worlds (docs/engine/importers-and-assets/OUTSIDE-WORLDS-AND-COMPRESSED-GLTF-V0.md,
// docs/engine/X3D-REQUIREMENTS.md R1, AC1, AC8). Pure JavaScript with zero DOM dependency and zero drawing imports.
// Refuses DTD ENTITY expansion bombs before parsing, decodes standard and numeric character entities, resolves DEF/USE
// references with cycle checking, and preserves source paths for every element and ROUTE statement.
import { sealX3dValue } from "./profile.mjs";

const MAX_XML_CHARS = 16 * 1024 * 1024;
const MAX_XML_DEPTH = 128;
const MAX_XML_ELEMENTS = 20000;
const NAMED_ENTITIES = Object.freeze({
    amp: "&",
    lt: "<",
    gt: ">",
    quot: "\"",
    apos: "'",
});

export function decodeXmlEntities(raw) {
    return String(raw ?? "").replace(/&(#x[0-9a-fA-F]+|#\d+|[a-zA-Z]+);/g, (full, body) => {
        if (body[0] === "#") {
            const code = body[1] === "x" || body[1] === "X"
                ? Number.parseInt(body.slice(2), 16)
                : Number.parseInt(body.slice(1), 10);
            if (!Number.isFinite(code) || code < 0 || code > 0x10ffff) return full;
            return String.fromCodePoint(code);
        }
        return Object.hasOwn(NAMED_ENTITIES, body) ? NAMED_ENTITIES[body] : full;
    });
}

/** Parses an X3D MFString attribute value (`'"hello" "X3D!"'` or `'plain'`) into an array of strings. */
export function parseMfString(raw) {
    const decoded = decodeXmlEntities(raw).trim();
    if (!decoded) return [];
    const quoted = [];
    const re = /"((?:\\.|[^"\\])*)"/g;
    let m;
    while ((m = re.exec(decoded)) !== null) {
        quoted.push(m[1].replace(/\\(["\\])/g, "$1"));
    }
    if (quoted.length > 0) return quoted;
    return [decoded];
}

export function parseNumbers(raw) {
    const text = decodeXmlEntities(raw).trim();
    if (!text) return [];
    const parts = text.split(/[\s,]+/).filter(Boolean);
    return parts.map((p) => {
        const n = Number(p);
        if (!Number.isFinite(n)) throw new TypeError(`X3D XML: invalid numeric token ${JSON.stringify(p)}`);
        return n;
    });
}

export function parseIntegers(raw) {
    const text = decodeXmlEntities(raw).trim();
    if (!text) return [];
    return text.split(/[\s,]+/).filter(Boolean).map((p) => {
        const n = /^0x/i.test(p) ? Number.parseInt(p, 16) : Number.parseInt(p, 10);
        if (!Number.isFinite(n)) throw new TypeError(`X3D XML: invalid integer token ${JSON.stringify(p)}`);
        return n;
    });
}

export function parseBoolean(raw, fallback = false) {
    if (raw === undefined || raw === null) return fallback;
    const v = String(raw).trim().toLowerCase();
    if (v === "true" || v === "1") return true;
    if (v === "false" || v === "0") return false;
    throw new TypeError(`X3D XML: expected boolean, got ${JSON.stringify(raw)}`);
}

function parseAttributes(attrText) {
    const attrs = Object.create(null);
    const re = /([A-Za-z_][A-Za-z0-9_.:-]*)\s*=\s*(?:"([^"]*)"|'([^']*)')/g;
    let match;
    while ((match = re.exec(attrText)) !== null) {
        const key = match[1];
        const rawVal = match[2] !== undefined ? match[2] : match[3];
        attrs[key] = rawVal;
    }
    return attrs;
}

function tokenizeXml(xmlText) {
    if (/<!ENTITY\b/i.test(xmlText)) {
        throw new TypeError("X3D XML: DTD ENTITY expansion is forbidden by security policy");
    }
    const tokens = [];
    let i = 0;
    const len = xmlText.length;
    while (i < len) {
        const lt = xmlText.indexOf("<", i);
        if (lt < 0) {
            const trailing = xmlText.slice(i);
            if (trailing.trim()) tokens.push({ kind: "text", text: trailing });
            break;
        }
        if (lt > i) {
            const chunk = xmlText.slice(i, lt);
            if (chunk.trim()) tokens.push({ kind: "text", text: chunk });
        }
        if (xmlText.startsWith("<!--", lt)) {
            const end = xmlText.indexOf("-->", lt + 4);
            if (end < 0) throw new TypeError("X3D XML: unterminated comment");
            i = end + 3;
            continue;
        }
        if (xmlText.startsWith("<![CDATA[", lt)) {
            const end = xmlText.indexOf("]]>", lt + 9);
            if (end < 0) throw new TypeError("X3D XML: unterminated CDATA section");
            tokens.push({ kind: "cdata", text: xmlText.slice(lt + 9, end) });
            i = end + 3;
            continue;
        }
        if (xmlText.startsWith("<?", lt)) {
            const end = xmlText.indexOf("?>", lt + 2);
            if (end < 0) throw new TypeError("X3D XML: unterminated processing instruction");
            i = end + 2;
            continue;
        }
        if (xmlText.startsWith("<!DOCTYPE", lt)) {
            let cur = lt + 9, bracketDepth = 0, quote = null;
            while (cur < len) {
                const ch = xmlText[cur];
                if (quote) {
                    if (ch === quote) quote = null;
                } else if (ch === "\"" || ch === "'") {
                    quote = ch;
                } else if (ch === "[") {
                    bracketDepth += 1;
                } else if (ch === "]") {
                    bracketDepth = Math.max(0, bracketDepth - 1);
                } else if (ch === ">" && bracketDepth === 0) {
                    break;
                }
                cur += 1;
            }
            if (cur >= len) throw new TypeError("X3D XML: unterminated DOCTYPE declaration");
            i = cur + 1;
            continue;
        }
        // Scan tag close '>' respecting quoted attribute values
        let cur = lt + 1, quote = null;
        while (cur < len) {
            const ch = xmlText[cur];
            if (quote) {
                if (ch === quote) quote = null;
            } else if (ch === "\"" || ch === "'") {
                quote = ch;
            } else if (ch === ">") {
                break;
            }
            cur += 1;
        }
        if (cur >= len) throw new TypeError(`X3D XML: unterminated tag at offset ${lt}`);
        const inside = xmlText.slice(lt + 1, cur).trim();
        if (inside.startsWith("/")) {
            const tag = inside.slice(1).trim();
            tokens.push({ kind: "close", tag });
        } else {
            const selfClose = inside.endsWith("/");
            const core = selfClose ? inside.slice(0, -1).trim() : inside;
            const nameMatch = /^([A-Za-z_][A-Za-z0-9_.:-]*)/.exec(core);
            if (!nameMatch) throw new TypeError(`X3D XML: malformed element tag <${inside.slice(0, 32)}>`);
            const tag = nameMatch[1];
            const attrText = core.slice(tag.length);
            tokens.push({ kind: selfClose ? "self" : "open", tag, attrs: parseAttributes(attrText) });
        }
        i = cur + 1;
    }
    return tokens;
}

/**
 * Parses an X3D XML (`.x3d`) source into an immutable outside-X3D AST (`schema: "x3d-outside/1"`).
 */
export async function parseX3dXmlDocument(text, { signal } = {}) {
    signal?.throwIfAborted();
    if (typeof text !== "string" || text.length === 0 || text.length > MAX_XML_CHARS) {
        throw new TypeError(`$: expected X3D XML text of 1..${MAX_XML_CHARS} characters`);
    }
    const cleaned = text.replace(/^\uFEFF/, "");
    const tokens = tokenizeXml(cleaned);
    const rootFrame = { tag: "__root__", attrs: {}, children: [], textChunks: [] };
    const stack = [rootFrame];
    let elementCount = 0;

    for (const tok of tokens) {
        if (tok.kind === "text" || tok.kind === "cdata") {
            stack[stack.length - 1].textChunks.push(tok.text);
            continue;
        }
        if (tok.kind === "open" || tok.kind === "self") {
            if (++elementCount > MAX_XML_ELEMENTS) {
                throw new TypeError("X3D XML: element count exceeds maximum 20000");
            }
            if (stack.length > MAX_XML_DEPTH) {
                throw new TypeError("X3D XML: nesting depth exceeds maximum 128");
            }
            const elem = { tag: tok.tag, attrs: tok.attrs, children: [], textChunks: [] };
            stack[stack.length - 1].children.push(elem);
            if (tok.kind === "open") stack.push(elem);
            continue;
        }
        if (tok.kind === "close") {
            const top = stack[stack.length - 1];
            if (stack.length <= 1 || top.tag !== tok.tag) {
                throw new TypeError(`X3D XML: mismatched closing tag </${tok.tag}> (expected </${top.tag}>)`);
            }
            stack.pop();
        }
    }
    if (stack.length !== 1) {
        throw new TypeError(`X3D XML: unclosed element <${stack[stack.length - 1].tag}>`);
    }
    const x3dElem = rootFrame.children.find((c) => c.tag === "X3D");
    if (!x3dElem || rootFrame.children.length !== 1) {
        throw new TypeError("$: expected a single root <X3D> element");
    }

    const version = decodeXmlEntities(x3dElem.attrs.version ?? "3.3");
    const profile = decodeXmlEntities(x3dElem.attrs.profile ?? "Interchange");
    if (!/^(?:3\.[0-3]|4\.[01])$/.test(version)) {
        throw new TypeError(`$.X3D.@version: unsupported X3D version ${JSON.stringify(version)}`);
    }

    const headElem = x3dElem.children.find((c) => c.tag === "head") ?? null;
    const sceneElem = x3dElem.children.find((c) => c.tag === "Scene") ?? null;
    if (!sceneElem) throw new TypeError("$.X3D: missing <Scene> element");

    const head = { meta: [], component: [], unit: [] };
    if (headElem) {
        for (const hChild of headElem.children) {
            if (hChild.tag === "meta") {
                head.meta.push({
                    "@name": decodeXmlEntities(hChild.attrs.name ?? ""),
                    "@content": decodeXmlEntities(hChild.attrs.content ?? ""),
                });
            } else if (hChild.tag === "component") {
                head.component.push({
                    "@name": decodeXmlEntities(hChild.attrs.name ?? ""),
                    "@level": Number.parseInt(hChild.attrs.level ?? "1", 10) || 1,
                });
            } else if (hChild.tag === "unit") {
                head.unit.push({
                    "@category": decodeXmlEntities(hChild.attrs.category ?? ""),
                    "@name": decodeXmlEntities(hChild.attrs.name ?? ""),
                    "@conversionFactor": Number(hChild.attrs.conversionFactor ?? 1),
                });
            }
        }
    }

    const definitions = Object.create(null);
    const allElements = [];
    const routes = [];
    const activeDefs = new Set();

    function buildNode(elem, parentPath, indexInParent) {
        const path = `${parentPath}[${indexInParent}].${elem.tag}`;
        if (elem.tag === "ROUTE") {
            const route = {
                type: "ROUTE",
                path,
                fromNode: decodeXmlEntities(elem.attrs.fromNode ?? ""),
                fromField: decodeXmlEntities(elem.attrs.fromField ?? ""),
                toNode: decodeXmlEntities(elem.attrs.toNode ?? ""),
                toField: decodeXmlEntities(elem.attrs.toField ?? ""),
            };
            routes.push(route);
            allElements.push({ path, type: "ROUTE", isUse: false });
            return route;
        }

        const rawAttrs = Object.create(null);
        for (const [k, v] of Object.entries(elem.attrs)) {
            if (k === "DEF" || k === "USE" || k === "containerField") continue;
            rawAttrs[k] = v;
        }

        if (Object.hasOwn(elem.attrs, "USE")) {
            const useName = decodeXmlEntities(elem.attrs.USE).trim();
            if (!useName) throw new TypeError(`${path}.@USE: expected non-empty DEF name`);
            const target = definitions[useName];
            if (!target) throw new TypeError(`${path}.@USE: unknown DEF ${JSON.stringify(useName)}`);
            if (target.type !== elem.tag) {
                throw new TypeError(`${path}.@USE: type ${elem.tag} does not match DEF ${useName} (${target.type})`);
            }
            if (activeDefs.has(useName)) {
                throw new TypeError(`${path}.@USE: cyclic DEF/USE containment on ${JSON.stringify(useName)}`);
            }
            allElements.push({ path, type: elem.tag, isUse: true, use: useName, targetPath: target.path });
            return {
                type: target.type,
                id: target.id,
                def: target.def,
                use: useName,
                path,
                target,
                attrs: target.attrs,
                inlineText: target.inlineText,
                children: target.children,
            };
        }

        const def = Object.hasOwn(elem.attrs, "DEF") ? decodeXmlEntities(elem.attrs.DEF).trim() : null;
        if (def) activeDefs.add(def);
        const childNodes = elem.children.map((child, idx) => buildNode(child, `${path}.children`, idx));
        if (def) activeDefs.delete(def);

        const node = {
            type: elem.tag,
            id: def ? `DEF:${def}` : path,
            def,
            use: null,
            containerField: elem.attrs.containerField ? decodeXmlEntities(elem.attrs.containerField) : null,
            path,
            attrs: rawAttrs,
            inlineText: elem.textChunks.join("\n").trim(),
            children: childNodes,
        };
        if (def) definitions[def] = node;
        allElements.push({ path, type: elem.tag, isUse: false, def });
        return node;
    }

    const roots = sceneElem.children.map((child, idx) => buildNode(child, "$.X3D.Scene.children", idx));
    signal?.throwIfAborted();
    return sealX3dValue({
        schema: "x3d-outside/1",
        encoding: "x3d-xml",
        header: { version, profile, head },
        roots,
        elements: allElements,
        routes,
        definitions,
    });
}
