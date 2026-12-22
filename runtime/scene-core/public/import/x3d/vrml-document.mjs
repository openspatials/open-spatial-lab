// ClassicVRML (.x3dv / .wrl) parser for outside worlds (OUTSIDE-WORLDS-AND-COMPRESSED-GLTF-V0.md; X3D-REQUIREMENTS.md).
// Produces the same immutable `schema: "x3d-outside/1"` AST as `xml-document.mjs` so `outside-to-scene.mjs` translates
// XML, ClassicVRML, and report-mode JSON through one shared translation pipeline with zero duplicate scene builders.
import { sealX3dValue } from "./profile.mjs";

const MAX_VRML_CHARS = 16 * 1024 * 1024;
const MAX_VRML_NODES = 20000;
const NODE_START_RE = /^[A-Z][A-Za-z0-9_]*$/;
const IDENT_RE = /^[A-Za-z_][A-Za-z0-9_.-]*$/;

function tokenizeVrml(sourceText) {
    const tokens = [];
    let i = 0;
    const len = sourceText.length;
    while (i < len) {
        const ch = sourceText[i];
        if (ch === " " || ch === "\t" || ch === "\r" || ch === "\n" || ch === ",") {
            i += 1;
            continue;
        }
        if (ch === "#") {
            const nl = sourceText.indexOf("\n", i);
            if (nl < 0) break;
            i = nl + 1;
            continue;
        }
        if (ch === "{" || ch === "}" || ch === "[" || ch === "]") {
            tokens.push({ kind: ch, value: ch });
            i += 1;
            continue;
        }
        if (ch === "\"") {
            let cur = i + 1, out = "";
            while (cur < len) {
                const c = sourceText[cur];
                if (c === "\\" && cur + 1 < len) {
                    out += sourceText[cur + 1];
                    cur += 2;
                    continue;
                }
                if (c === "\"") break;
                out += c;
                cur += 1;
            }
            if (cur >= len) throw new TypeError("ClassicVRML: unterminated string literal");
            tokens.push({ kind: "string", value: out });
            i = cur + 1;
            continue;
        }
        let end = i;
        while (end < len && !/[\s,{}\[\]#"]/.test(sourceText[end])) end += 1;
        tokens.push({ kind: "word", value: sourceText.slice(i, end) });
        i = end;
    }
    return tokens;
}

/**
 * Parses `#X3D V3.x utf8` / `#X3D V4.x utf8` / `#VRML V2.0 utf8` text into `schema: "x3d-outside/1"`.
 */
export async function parseClassicVrmlDocument(text, { signal } = {}) {
    signal?.throwIfAborted();
    if (typeof text !== "string" || text.length === 0 || text.length > MAX_VRML_CHARS) {
        throw new TypeError(`$: expected ClassicVRML text of 1..${MAX_VRML_CHARS} characters`);
    }
    const cleaned = text.replace(/^\uFEFF/, "");
    const firstLine = cleaned.split(/\r?\n/, 1)[0].trim();
    const headerMatch = /^#(X3D\s+V(\d+\.\d+)|VRML\s+V(2\.0))\s+utf8\b/.exec(firstLine);
    if (!headerMatch) {
        throw new TypeError("$: expected #X3D V3.x utf8 or #VRML V2.0 utf8 header");
    }
    const version = headerMatch[2] ?? headerMatch[3] ?? "3.3";
    const tokens = tokenizeVrml(cleaned);
    let pos = 0;
    let profile = "Interactive";
    const head = { meta: [], component: [], unit: [] };
    const definitions = Object.create(null);
    const activeDefs = new Set();
    const allElements = [];
    const routes = [];
    let nodeCount = 0;

    const peek = (offset = 0) => tokens[pos + offset] ?? null;
    const next = () => tokens[pos++] ?? null;

    function isNodeStartAt(at) {
        const t0 = tokens[at];
        if (!t0 || t0.kind !== "word") return false;
        if (t0.value === "USE") return tokens[at + 1]?.kind === "word";
        if (t0.value === "DEF") return tokens[at + 1]?.kind === "word" && tokens[at + 2]?.kind === "word" && tokens[at + 3]?.kind === "{";
        return NODE_START_RE.test(t0.value) && tokens[at + 1]?.kind === "{";
    }

    function parseRoute(parentPath, idx) {
        next(); // ROUTE
        const fromPair = next()?.value ?? "";
        const toWord = next()?.value ?? "";
        const toPair = next()?.value ?? "";
        if (toWord !== "TO" || !fromPair.includes(".") || !toPair.includes(".")) {
            throw new TypeError("ClassicVRML: malformed ROUTE statement");
        }
        const [fromNode, fromField] = fromPair.split(".");
        const [toNode, toField] = toPair.split(".");
        const path = `${parentPath}[${idx}].ROUTE`;
        const route = { type: "ROUTE", path, fromNode, fromField, toNode, toField };
        routes.push(route);
        allElements.push({ path, type: "ROUTE", isUse: false });
        return route;
    }

    function parseNode(parentPath, idx) {
        if (++nodeCount > MAX_VRML_NODES) throw new TypeError("ClassicVRML: node count exceeds maximum 20000");
        const first = peek();
        if (first?.kind === "word" && first.value === "USE") {
            next();
            const useName = next()?.value ?? "";
            const target = definitions[useName];
            const path = `${parentPath}[${idx}].USE(${useName})`;
            if (!target) throw new TypeError(`${path}: unknown DEF ${JSON.stringify(useName)}`);
            if (activeDefs.has(useName)) throw new TypeError(`${path}: cyclic DEF/USE reference`);
            allElements.push({ path, type: target.type, isUse: true, use: useName, targetPath: target.path });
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

        let def = null;
        if (first?.kind === "word" && first.value === "DEF") {
            next();
            def = next()?.value ?? "";
            if (!IDENT_RE.test(def)) throw new TypeError(`ClassicVRML: invalid DEF identifier ${JSON.stringify(def)}`);
        }
        const typeTok = next();
        const openBrace = next();
        if (!typeTok || typeTok.kind !== "word" || !openBrace || openBrace.kind !== "{") {
            throw new TypeError(`ClassicVRML: expected NodeType { ... } near ${JSON.stringify(typeTok?.value)}`);
        }
        const type = typeTok.value;
        const path = `${parentPath}[${idx}].${type}`;
        if (def) activeDefs.add(def);

        const attrs = Object.create(null);
        const childNodes = [];
        let inlineScript = "";

        while (pos < tokens.length && peek()?.kind !== "}") {
            if (peek()?.kind === "word" && peek().value === "ROUTE") {
                childNodes.push(parseRoute(`${path}.children`, childNodes.length));
                continue;
            }
            // Handle Script field declarations (`inputOnly`, `outputOnly`, `initializeOnly`, `field`, `eventIn`, `eventOut`)
            if (type === "Script" && ["field", "eventIn", "eventOut", "exposedField", "inputOnly", "outputOnly", "initializeOnly", "inputOutput"].includes(peek()?.value)) {
                next(); // accessType
                next(); // fieldType
                const fName = next()?.value ?? "field";
                if (peek()?.value === "IS") { next(); next(); continue; }
                // Consume initial value if initializeOnly / field / inputOutput
                if (peek()?.kind === "[") {
                    next();
                    while (pos < tokens.length && peek()?.kind !== "]") next();
                    next();
                } else if (isNodeStartAt(pos)) {
                    parseNode(`${path}.${fName}`, 0);
                } else if (peek() && peek().kind !== "}") {
                    const v = next();
                    if (v?.kind === "string" && /^(?:ecmascript|javascript):/i.test(v.value)) inlineScript = v.value;
                }
                continue;
            }

            const fieldTok = next();
            if (!fieldTok || fieldTok.kind !== "word") {
                throw new TypeError(`${path}: expected field name, got ${JSON.stringify(fieldTok?.value)}`);
            }
            const fieldName = fieldTok.value;
            if (peek()?.kind === "word" && peek().value === "NULL") {
                next();
                continue;
            }
            if (peek()?.kind === "[") {
                next(); // '['
                if (isNodeStartAt(pos)) {
                    while (pos < tokens.length && peek()?.kind !== "]") {
                        if (peek()?.kind === "word" && peek().value === "ROUTE") {
                            childNodes.push(parseRoute(`${path}.children`, childNodes.length));
                        } else {
                            const child = parseNode(`${path}.${fieldName}`, childNodes.length);
                            child.containerField = fieldName;
                            childNodes.push(child);
                        }
                    }
                    if (next()?.kind !== "]") throw new TypeError(`${path}.${fieldName}: expected closing ']'`);
                } else {
                    const scalarItems = [];
                    let sawString = false;
                    while (pos < tokens.length && peek()?.kind !== "]") {
                        const item = next();
                        if (item.kind === "string") {
                            sawString = true;
                            scalarItems.push(`"${item.value}"`);
                            if (type === "Script" && fieldName === "url") inlineScript = item.value;
                        } else {
                            scalarItems.push(item.value === "TRUE" ? "true" : item.value === "FALSE" ? "false" : item.value);
                        }
                    }
                    if (next()?.kind !== "]") throw new TypeError(`${path}.${fieldName}: expected closing ']'`);
                    attrs[fieldName] = sawString ? scalarItems.join(" ") : scalarItems.join(" ");
                }
                continue;
            }
            if (isNodeStartAt(pos)) {
                const child = parseNode(`${path}.${fieldName}`, childNodes.length);
                child.containerField = fieldName;
                childNodes.push(child);
                continue;
            }
            // Scalar field: string, boolean, or sequence of numbers (SFVec3f, SFRotation, SFColor, SFImage)
            const firstVal = next();
            if (!firstVal) throw new TypeError(`${path}.${fieldName}: missing value`);
            if (firstVal.kind === "string") {
                attrs[fieldName] = `"${firstVal.value}"`;
                if (type === "Script" && fieldName === "url") inlineScript = firstVal.value;
                continue;
            }
            if (firstVal.value === "TRUE" || firstVal.value === "FALSE" || firstVal.value === "true" || firstVal.value === "false") {
                attrs[fieldName] = firstVal.value.toLowerCase();
                continue;
            }
            // Collect consecutive numeric tokens belonging to this SFVec/SFRotation/SFImage field!
            const nums = [firstVal.value];
            while (pos < tokens.length && peek()?.kind === "word" && /^(?:[-+]?(?:\d+\.?\d*|\.\d+)(?:[eE][-+]?\d+)?|0x[0-9a-fA-F]+)$/.test(peek().value)) {
                nums.push(next().value);
            }
            attrs[fieldName] = nums.join(" ");
        }
        if (next()?.kind !== "}") throw new TypeError(`${path}: expected closing '}'`);
        if (def) activeDefs.delete(def);

        const node = {
            type,
            id: def ? `DEF:${def}` : path,
            def,
            use: null,
            containerField: null,
            path,
            attrs,
            inlineText: inlineScript,
            children: childNodes,
        };
        if (def) definitions[def] = node;
        allElements.push({ path, type, isUse: false, def });
        return node;
    }

    const roots = [];
    while (pos < tokens.length) {
        const cur = peek();
        if (cur?.kind === "word" && cur.value === "PROFILE") {
            next();
            profile = next()?.value ?? "Interactive";
            continue;
        }
        if (cur?.kind === "word" && cur.value === "COMPONENT") {
            next();
            const rawComp = next()?.value ?? "";
            const [cName, cLevel] = rawComp.split(":");
            head.component.push({ "@name": cName, "@level": Number.parseInt(cLevel ?? "1", 10) || 1 });
            continue;
        }
        if (cur?.kind === "word" && cur.value === "META") {
            next();
            const k = next()?.value ?? "";
            const v = next()?.value ?? "";
            head.meta.push({ "@name": k, "@content": v });
            continue;
        }
        if (cur?.kind === "word" && cur.value === "UNIT") {
            next();
            const cat = next()?.value ?? "";
            const uName = next()?.value ?? "";
            const factor = Number(next()?.value ?? 1);
            head.unit.push({ "@category": cat, "@name": uName, "@conversionFactor": factor });
            continue;
        }
        if (cur?.kind === "word" && cur.value === "ROUTE") {
            roots.push(parseRoute("$.X3D.Scene.children", roots.length));
            continue;
        }
        roots.push(parseNode("$.X3D.Scene.children", roots.length));
    }

    signal?.throwIfAborted();
    return sealX3dValue({
        schema: "x3d-outside/1",
        encoding: "x3d-vrml",
        header: { version, profile, head },
        roots,
        elements: allElements,
        routes,
        definitions,
    });
}
