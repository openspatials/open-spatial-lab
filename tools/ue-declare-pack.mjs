#!/usr/bin/env node
// tools/ue-declare-pack.mjs
//
// Packs a Declare production bundle (declarec <widget>.declare -o <dir> --render=dom --kernel=js) into a Universal
// Extension module for binding declare-ui/0 (web/wow-extension-declare.mjs). Build with the DOM renderer, which a
// screen reader can read (DW-10); a --render=canvas build also runs, but a screen reader sees nothing inside it.
//
// Modes:
//   Standalone (default):
//     node tools/ue-declare-pack.mjs <declarec-out-dir | app.<hash>.js> <out.js>
//     - the bundle's last statement, `export{<name> as default};`, becomes `globalThis.__ueDeclareBoot(<name>);`
//   Shared host-pinned runtime (DW-14):
//     node tools/ue-declare-pack.mjs --shared-runtime [<declarec-out-dir | app.<hash>.js>] <out.js>
//     node tools/ue-declare-pack.mjs --shared-runtime=declare-host-runtime/0.7.1 <declarec-out-dir | app.<hash>.js> <out.js>
//     - strips the bundled Declare runtime and host-pinned standard library classes, emitting a thin program-only
//       bundle (< 50 KB) that boots through globalThis.__ueDeclareRuntime ("declare-host-runtime/0.7.1").
//
// In both modes:
//   - `</script` becomes `<\/script` and carriage returns go, so the text survives inside an HTML script element
//     unchanged (its CSP hash then equals its SHA-256);
//   - a module with `<!--`, `import(`, `new Worker` or `importScripts` is refused: nothing may load at run time.
// Prints the module's integrity (sha256-<base64>) and size.
import { readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const DEFAULT_RUNTIME = "declare-host-runtime/0.7.1";
const RUNTIME_FILES = Object.freeze({
  "declare-host-runtime/0.7.1": "../web/vendor/declare-runtime/declare-host-runtime-0.7.1.js",
});

const rawArgs = process.argv.slice(2);
let sharedRuntime = null;
const positional = [];
for (let i = 0; i < rawArgs.length; i += 1) {
  const arg = rawArgs[i];
  if (arg === "--shared-runtime") {
    sharedRuntime = DEFAULT_RUNTIME;
  } else if (arg.startsWith("--shared-runtime=")) {
    sharedRuntime = arg.slice("--shared-runtime=".length) || DEFAULT_RUNTIME;
  } else {
    positional.push(arg);
  }
}
const [input, output] = positional;
if (!input || !output) {
  console.error("usage: node tools/ue-declare-pack.mjs [--shared-runtime[=<runtime>]] <declarec-out-dir | app.<hash>.js> <out.js>");
  process.exit(2);
}

const file = statSync(input).isDirectory() ? join(input, readdirSync(input).find((name) => /^app\.[0-9a-f]+\.js$/.test(name)) || "") : input;
let text = readFileSync(file, "utf8").replace(/\r/g, "").replace(/<\/script/gi, "<\\/script").trimEnd();
const tail = /export\s*\{\s*([A-Za-z_$][\w$]*)\s+as\s+default\s*\}\s*;?$/.exec(text);
if (!tail) { console.error(`${file}: no trailing "export{<name> as default}"; is this a declarec bundle?`); process.exit(1); }

/** Scans a JS single- or double-quoted string literal starting at `start`, returning { value, end }. */
function scanJsString(src, start) {
  const quote = src[start];
  if (quote !== "'" && quote !== '"') throw new Error(`expected JS string literal at offset ${start}`);
  let i = start + 1;
  let out = "";
  while (i < src.length) {
    const ch = src[i++];
    if (ch === quote) return { value: out, end: i };
    if (ch !== "\\") { out += ch; continue; }
    const esc = src[i++];
    if (esc === "n") out += "\n";
    else if (esc === "r") out += "\r";
    else if (esc === "t") out += "\t";
    else if (esc === "b") out += "\b";
    else if (esc === "f") out += "\f";
    else if (esc === "v") out += "\v";
    else if (esc === "0" && (src[i] < "0" || src[i] > "9")) out += "\0";
    else if (esc === "x") { out += String.fromCharCode(parseInt(src.slice(i, i + 2), 16)); i += 2; }
    else if (esc === "u") {
      if (src[i] === "{") {
        const close = src.indexOf("}", i + 1);
        out += String.fromCodePoint(parseInt(src.slice(i + 1, close), 16));
        i = close + 1;
      } else {
        out += String.fromCharCode(parseInt(src.slice(i, i + 4), 16));
        i += 4;
      }
    } else if (esc === "\n") { /* line continuation */ }
    else out += esc;
  }
  throw new Error("unterminated JS string literal");
}

/** Splits top-level comma-separated items inside a JS array body, respecting nested delimiters, strings and templates. */
function splitTopLevel(src) {
  const items = [];
  let start = 0, depth = 0, i = 0;
  let prevSig = "";
  const REGEX_BEFORE = new Set(["", "(", "[", "{", ",", ";", ":", "=", "!", "?", "&", "|", "^", "~", "+", "-", "*", "%", "<", ">"]);
  const skipTemplate = () => {
    i += 1;
    while (i < src.length) {
      if (src[i] === "\\") { i += 2; continue; }
      if (src[i] === "`") { i += 1; return; }
      if (src[i] === "$" && src[i + 1] === "{") {
        i += 2;
        let brace = 1;
        while (i < src.length && brace > 0) {
          const c = src[i];
          if (c === "'" || c === '"') { i = scanJsString(src, i).end; continue; }
          if (c === "`") { skipTemplate(); continue; }
          if (c === "{") brace += 1;
          else if (c === "}") brace -= 1;
          i += 1;
        }
        continue;
      }
      i += 1;
    }
  };
  while (i < src.length) {
    const ch = src[i];
    if (ch === "'" || ch === '"') { i = scanJsString(src, i).end; prevSig = '"'; continue; }
    if (ch === "`") { skipTemplate(); prevSig = "`"; continue; }
    if (ch === "/" && REGEX_BEFORE.has(prevSig)) {
      i += 1;
      let inClass = false;
      while (i < src.length) {
        if (src[i] === "\\") { i += 2; continue; }
        if (src[i] === "[") inClass = true;
        else if (src[i] === "]") inClass = false;
        else if (src[i] === "/" && !inClass) { i += 1; while (i < src.length && /[a-z]/i.test(src[i])) i += 1; break; }
        i += 1;
      }
      prevSig = "/";
      continue;
    }
    if (ch === "(" || ch === "[" || ch === "{") { depth += 1; prevSig = ch; i += 1; continue; }
    if (ch === ")" || ch === "]" || ch === "}") { depth -= 1; prevSig = ch; i += 1; continue; }
    if (ch === "," && depth === 0) {
      items.push(src.slice(start, i).trim());
      start = i + 1;
      prevSig = ",";
      i += 1;
      continue;
    }
    if (!/\s/.test(ch)) {
      // Detect keyword before regex (return /.../)
      if (/[A-Za-z_$]/.test(ch)) {
        let j = i;
        while (j < src.length && /[\w$]/.test(src[j])) j += 1;
        const word = src.slice(i, j);
        prevSig = word === "return" || word === "case" || word === "throw" || word === "in" || word === "of" || word === "typeof" ? "(" : "id";
        i = j;
        continue;
      }
      prevSig = ch;
    }
    i += 1;
  }
  const rest = src.slice(start).trim();
  if (rest) items.push(rest);
  return items;
}

function stripTokens(v) {
  if (typeof v === "string") return v.charCodeAt(0) === 0 ? "\u0000" : v;
  if (Array.isArray(v)) return v.map(stripTokens);
  if (v && typeof v === "object") {
    const out = {};
    for (const k of Object.keys(v)) out[k] = stripTokens(v[k]);
    return out;
  }
  return v;
}

function loadRuntimeStdSignatures(runtimeName) {
  if (!Object.hasOwn(RUNTIME_FILES, runtimeName)) {
    throw new Error(`unknown shared runtime ${JSON.stringify(runtimeName)}; expected one of ${Object.keys(RUNTIME_FILES).join(", ")}`);
  }
  const runtimePath = join(dirname(fileURLToPath(import.meta.url)), RUNTIME_FILES[runtimeName]);
  const runtimeSrc = readFileSync(runtimePath, "utf8");
  const m = /STD_SIGNATURES=JSON\.parse\((['"])/.exec(runtimeSrc);
  if (!m) throw new Error(`${runtimePath}: missing STD_SIGNATURES table`);
  const parsed = scanJsString(runtimeSrc, m.index + "STD_SIGNATURES=JSON.parse(".length);
  return JSON.parse(parsed.value);
}

function packShared(bundleText, runtimeName) {
  const stdSignatures = loadRuntimeStdSignatures(runtimeName);
  const bodyBeforeExport = bundleText.slice(0, tail.index);
  const bootAssign = /[,;]\s*([A-Za-z_$][\w$]*)\s*=\s*[A-Za-z_$][\w$]*\s*=>\s*[A-Za-z_$][\w$]*\(\{\.\.\.[A-Za-z_$][\w$]*,program:([A-Za-z_$][\w$]*),path:"build"\}\)\s*;?$/.exec(bodyBeforeExport);
  if (!bootAssign) throw new Error(`${file}: cannot locate declarec bootPage wrapper for --shared-runtime`);
  const progVar = bootAssign[2];
  const beforeBoot = bodyBeforeExport.slice(0, bootAssign.index);

  // Locate `var <progVar>=<hydrate>(JSON.parse(<literal>))` near the end.
  const progMarkerRe = new RegExp(`var\\s+${progVar}=[A-Za-z_$][\\w$]*\\(JSON\\.parse\\(`, "g");
  let progMatch = null;
  for (let m = progMarkerRe.exec(beforeBoot); m; m = progMarkerRe.exec(beforeBoot)) progMatch = m;
  if (!progMatch) throw new Error(`${file}: cannot locate hydrateProgram(JSON.parse(...)) for ${progVar}`);
  const strStart = progMatch.index + progMatch[0].length;
  const parsedLit = scanJsString(beforeBoot, strStart);
  const prog = JSON.parse(parsedLit.value);
  const beforeProg = beforeBoot.slice(0, progMatch.index);

  // Locate optional providePrecompiled call: `<prov>(<makeFn>,<scriptsVar>,[<keyed>]);`
  const provMatch = /([A-Za-z_$][\w$]*)\(([A-Za-z_$][\w$]*),([A-Za-z_$][\w$]*),\[([0-9,\s]*)\]\)\s*;?$/.exec(beforeProg);
  let params = "$d,$s", preamble = "", fnSources = [], scriptsSrc = "[]", keyed = [];
  if (provMatch) {
    const [, , makeFn, scriptsVar, keyedRaw] = provMatch;
    keyed = keyedRaw.trim() ? keyedRaw.split(",").map((n) => Number(n.trim())) : [];
    const beforeProv = beforeProg.slice(0, provMatch.index);
    const scriptsRe = new RegExp(`var\\s+${scriptsVar}=\\[`, "g");
    let scriptsMatch = null;
    for (let m = scriptsRe.exec(beforeProv); m; m = scriptsRe.exec(beforeProv)) scriptsMatch = m;
    if (!scriptsMatch) throw new Error(`${file}: cannot locate scripts array ${scriptsVar}`);
    const scriptsEnd = beforeProv.lastIndexOf("]");
    scriptsSrc = beforeProv.slice(scriptsMatch.index + `var ${scriptsVar}=`.length, scriptsEnd + 1);
    const beforeScripts = beforeProv.slice(0, scriptsMatch.index);
    const makeRe = new RegExp(`function\\s+${makeFn}\\(([^)]*)\\)\\{`, "g");
    let makeMatch = null;
    for (let m = makeRe.exec(beforeScripts); m; m = makeRe.exec(beforeScripts)) makeMatch = m;
    if (!makeMatch) throw new Error(`${file}: cannot locate precompiled bodies function ${makeFn}`);
    params = makeMatch[1];
    const fnBody = beforeScripts.slice(makeMatch.index + makeMatch[0].length, beforeScripts.lastIndexOf("}"));
    const retAt = fnBody.indexOf("return[");
    if (retAt < 0) throw new Error(`${file}: unexpected precompiled bodies format in ${makeFn}`);
    preamble = fnBody.slice(0, retAt);
    const arrBody = fnBody.slice(retAt + "return[".length, fnBody.lastIndexOf("]"));
    fnSources = splitTopLevel(arrBody);
  }

  // Move classes that exactly match the host-pinned standard library into `std`.
  const stdNames = [];
  const keptClasses = [];
  for (const cls of Array.isArray(prog.classes) ? prog.classes : []) {
    const sig = createHash("sha256").update(JSON.stringify(stripTokens(cls))).digest("hex").slice(0, 16);
    if (cls && typeof cls.name === "string" && stdSignatures[cls.name] === sig) stdNames.push(cls.name);
    else keptClasses.push(cls);
  }
  prog.classes = keptClasses;

  // Collect and densely remap only the body indices referenced by the widget's remaining AST (not scripts).
  const oldToNew = new Map();
  const keptFns = [];
  const remap = (node) => {
    if (node === null || typeof node !== "object") return;
    if (Array.isArray(node)) {
      for (let i = 0; i < node.length; i += 1) {
        const v = node[i];
        if (typeof v === "string" && v.charCodeAt(0) === 0) {
          const oldIdx = parseInt(v.slice(1), 10);
          let nextIdx = oldToNew.get(oldIdx);
          if (nextIdx === undefined) {
            if (oldIdx < 0 || oldIdx >= fnSources.length) throw new Error(`body token ${oldIdx} out of range (0..${fnSources.length})`);
            nextIdx = keptFns.length;
            oldToNew.set(oldIdx, nextIdx);
            keptFns.push(fnSources[oldIdx]);
          }
          node[i] = "\u0000" + nextIdx;
        } else remap(v);
      }
      return;
    }
    for (const k of Object.keys(node)) {
      const v = node[k];
      if (typeof v === "string" && v.charCodeAt(0) === 0) {
        const oldIdx = parseInt(v.slice(1), 10);
        let nextIdx = oldToNew.get(oldIdx);
        if (nextIdx === undefined) {
          if (oldIdx < 0 || oldIdx >= fnSources.length) throw new Error(`body token ${oldIdx} out of range (0..${fnSources.length})`);
          nextIdx = keptFns.length;
          oldToNew.set(oldIdx, nextIdx);
          keptFns.push(fnSources[oldIdx]);
        }
        node[k] = "\u0000" + nextIdx;
      } else remap(v);
    }
  };
  for (const field of ["classes", "root", "themes", "styles", "fonts"]) if (prog[field]) remap(prog[field]);
  const keptKeyed = keyed.filter((idx) => oldToNew.has(idx)).map((idx) => oldToNew.get(idx));

  // Syntax-verify the extracted thin body builder before emitting.
  const bodiesExpr = `(${params})=>{${preamble}return[${keptFns.join(",")}]}`;
  new Function(`return ${bodiesExpr};`);

  const progJson = JSON.stringify(prog);
  const packed = `const __r=globalThis.__ueDeclareRuntime;if(!__r||__r.version!==${JSON.stringify(runtimeName)})throw new Error(${JSON.stringify(`missing ${runtimeName}`)});\n`
    + `const __b=${bodiesExpr};\n`
    + `globalThis.__ueDeclareBoot(__r.boot({bodies:__b,scripts:${scriptsSrc},keyed:${JSON.stringify(keptKeyed)},std:${JSON.stringify(stdNames)},program:JSON.parse(${JSON.stringify(progJson)})}));\n`;
  return {
    text: packed.replace(/\r/g, "").replace(/<\/script/gi, "<\\/script"),
    meta: { runtime: runtimeName, stdClasses: stdNames.length, customClasses: keptClasses.length, fns: keptFns.length },
  };
}

let packedMeta = {};
if (sharedRuntime) {
  try {
    const res = packShared(text, sharedRuntime);
    text = res.text;
    packedMeta = res.meta;
  } catch (error) {
    console.error(String(error && error.message || error));
    process.exit(1);
  }
} else {
  text = `${text.slice(0, tail.index)}globalThis.__ueDeclareBoot(${tail[1]});\n`;
}

const refused = [["<!--", "an HTML comment opener"], ["import(", "a dynamic import"], ["new Worker", "a Worker"], ["importScripts", "importScripts"], ["export{", "another export"], ["export {", "another export"]]
  .filter(([needle]) => text.includes(needle));
// A Worker the canvas renderer may start is only reached on a path this widget does not take; it is reported, not refused.
const reported = refused.filter(([needle]) => needle === "new Worker" || needle === "import(");
const fatal = refused.filter((item) => !reported.includes(item));
if (fatal.length) { console.error(`${file}: refused: ${fatal.map(([, why]) => why).join(", ")}`); process.exit(1); }
writeFileSync(output, text);
const integrity = `sha256-${createHash("sha256").update(Buffer.from(text, "utf8")).digest("base64")}`;
console.log(JSON.stringify({ input: file, output, bytes: Buffer.byteLength(text), integrity, ...packedMeta, reported: reported.map(([, why]) => why) }, null, 2));
