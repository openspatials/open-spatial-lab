#!/usr/bin/env node
// tools/ue-declare-kit.mjs
//
// Universal Extensions Declare Widget Maker Kit CLI.
// Four commands take a Declare v0.7.1 widget from scaffold to live local Lab preview:
//   node tools/ue-declare-kit.mjs new <dir> [--name <slug>] [--title <title>]
//   node tools/ue-declare-kit.mjs build <dir> [--declarec <path>]
//   node tools/ue-declare-kit.mjs sign <dir> [--key-mode test]
//   node tools/ue-declare-kit.mjs preview <dir> [--port <port>] [--ready-json]
//
// `build` compiles with Declare's DOM renderer (--render=dom --kernel=js) for screen-reader accessibility,
// resolving `declarec` via --declarec, OSL_DECLAREC, DECLAREC, local node_modules/.bin, or PATH, then packs
// the bundle via tools/ue-declare-pack.mjs.
// `sign` binds the built module into a Universal Manifest v0.6 carrier using a fresh ephemeral Ed25519 test key
// (TEST KEY ONLY — private key discarded immediately; not for production distribution).
// `preview` serves the local Lab test world and signed widget over 127.0.0.1 and exits cleanly on SIGINT/SIGTERM.
import { execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { basename, delimiter, dirname, extname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { carrierManifest, newCarrierKey } from "../src/fixtures/extension-host/carrier.mjs";
import { startServers, stopServer } from "../src/fixtures/extension-host/check-server.mjs";
import { isToken } from "../runtime/extension-host/capabilities.mjs";
import { checkSurfaces, keyFingerprint, readCarrierManifest } from "../web/wow-extension-manifest-adapter.mjs";
import { checkGlance, EXTENSION_GLANCE_LIMITS, EXTENSION_RUBBER_CANVAS_MEMBERS } from "../web/wow-scene.mjs";

const CODE_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const TEMPLATE_DIR = join(CODE_ROOT, "src", "fixtures", "extension-host", "declare", "template");
const PACK_SCRIPT = join(CODE_ROOT, "tools", "ue-declare-pack.mjs");
const DEFAULT_PREVIEW_PORT = 18392;
const RESERVED_PORT = 8742;
const SLUG_RE = /^[a-z][a-z0-9-]{0,31}$/;
const RUBBER_CANVAS_OBJECT_MEMBERS = ["levels", "sentences", "fillsView", "gestures"];
const RUBBER_CANVAS_ARRAY_MEMBERS = ["parts", "bindings", "people"];
const TEST_KEY_DISCLAIMER = "TEST KEY ONLY: signed with a fresh ephemeral Ed25519 key for local preview; private key discarded and not for production signing.";

const isPlainObject = (value) => Boolean(value) && typeof value === "object" && !Array.isArray(value);
const oneLine = (error) => String((error && error.message) || error).replace(/\s+/g, " ").trim();

function fail(message, code = 1) {
  console.error(`ue-declare-kit: ${message}`);
  process.exit(code);
}

function usage() {
  console.log([
    "Usage:",
    "  node tools/ue-declare-kit.mjs new <dir> [--name <slug>] [--title <title>]",
    "  node tools/ue-declare-kit.mjs build <dir> [--declarec <path>] [--shared-runtime]",
    "  node tools/ue-declare-kit.mjs sign <dir> [--key-mode test]",
    "  node tools/ue-declare-kit.mjs preview <dir> [--port <port>] [--ready-json]",
  ].join("\n"));
}

function parseArgs(argv) {
  const positionals = [];
  const flags = {};
  const booleanFlags = new Set(["ready-json", "shared-runtime", "help", "h"]);
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--") {
      positionals.push(...argv.slice(i + 1));
      break;
    }
    if (arg.startsWith("--")) {
      const eq = arg.indexOf("=");
      if (eq > 2) {
        flags[arg.slice(2, eq)] = arg.slice(eq + 1);
      } else {
        const key = arg.slice(2);
        if (booleanFlags.has(key)) {
          flags[key] = true;
        } else {
          if (i + 1 >= argv.length) fail(`missing value for --${key}`, 2);
          flags[key] = argv[++i];
        }
      }
    } else if (arg === "-h") {
      flags.help = true;
    } else {
      positionals.push(arg);
    }
  }
  return { positionals, flags };
}

function slugify(name) {
  let slug = String(name || "")
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .replace(/-{2,}/g, "-");
  if (!slug || !/^[a-z]/.test(slug)) slug = `w-${slug || "widget"}`;
  return slug.slice(0, 32).replace(/-+$/, "") || "widget";
}

function titleFromSlug(slug) {
  const words = slug.split("-").filter(Boolean);
  if (!words.length) return "Widget";
  words[0] = words[0][0].toUpperCase() + words[0].slice(1);
  return words.join(" ").slice(0, EXTENSION_GLANCE_LIMITS.line1);
}

function sha256Sri(bytes) {
  return `sha256-${createHash("sha256").update(bytes).digest("base64")}`;
}

function isFile(filePath) {
  try {
    return existsSync(filePath) && statSync(filePath).isFile();
  } catch {
    return false;
  }
}

function validateRubberCanvas(rc) {
  if (rc === undefined) return null;
  if (!isPlainObject(rc)) fail("widget.config.json: rubberCanvas must be a plain object");
  const unknown = Object.keys(rc).filter((key) => !EXTENSION_RUBBER_CANVAS_MEMBERS.includes(key));
  if (unknown.length) fail(`widget.config.json: unknown rubberCanvas member(s) [${unknown.join(", ")}]`);
  for (const key of RUBBER_CANVAS_OBJECT_MEMBERS) {
    if (rc[key] !== undefined && !isPlainObject(rc[key])) {
      fail(`widget.config.json: rubberCanvas.${key} must be a plain object`);
    }
  }
  for (const key of RUBBER_CANVAS_ARRAY_MEMBERS) {
    if (rc[key] !== undefined && (!Array.isArray(rc[key]) || !rc[key].every(isPlainObject))) {
      fail(`widget.config.json: rubberCanvas.${key} must be an array of objects`);
    }
  }
  return rc;
}

function validateConfig(raw) {
  if (!isPlainObject(raw)) fail("widget.config.json must be a JSON object");
  const id = raw.id;
  const name = raw.name;
  const title = raw.title;
  if (typeof id !== "string" || !SLUG_RE.test(id)) {
    fail(`widget.config.json: id must match ${SLUG_RE} (got ${JSON.stringify(id)})`);
  }
  if (typeof name !== "string" || !SLUG_RE.test(name)) {
    fail(`widget.config.json: name must match ${SLUG_RE} (got ${JSON.stringify(name)})`);
  }
  if (typeof title !== "string" || !title.trim() || [...title].length > 80) {
    fail("widget.config.json: title must be a non-empty string (at most 80 characters)");
  }
  const glanceInput = {
    line1: raw.line1,
    line2: raw.line2,
    icon: raw.icon,
    action: raw.action,
    ...(raw.hours !== undefined ? { hours: raw.hours } : {}),
  };
  const glanced = checkGlance(glanceInput);
  if (!glanced.ok) fail(`widget.config.json: ${glanced.detail}`);

  if (!Array.isArray(raw.requests) || !raw.requests.every((t) => typeof t === "string" && t) || new Set(raw.requests).size !== raw.requests.length) {
    fail("widget.config.json: requests must be an array of distinct non-empty capability token strings");
  }
  for (const token of raw.requests) {
    if (!isToken(token)) fail(`widget.config.json: unsupported capability token ${JSON.stringify(token)}`);
  }
  if (!isPlainObject(raw.purposes)) {
    fail("widget.config.json: purposes must be an object mapping each requested capability to a non-empty purpose");
  }
  for (const token of raw.requests) {
    const purpose = raw.purposes[token];
    if (typeof purpose !== "string" || !purpose.trim()) {
      fail(`widget.config.json: purposes[${JSON.stringify(token)}] must be a non-empty string`);
    }
  }
  for (const token of Object.keys(raw.purposes)) {
    if (!raw.requests.includes(token)) {
      fail(`widget.config.json: purposes names ${JSON.stringify(token)}, which is not listed in requests`);
    }
  }
  const rubberCanvas = validateRubberCanvas(raw.rubberCanvas);
  const rawSurfaces = raw.surfaces === undefined || (Array.isArray(raw.surfaces) && raw.surfaces.length === 0)
    ? undefined
    : raw.surfaces;
  const checkedSurfaces = checkSurfaces(rawSurfaces);
  if (!checkedSurfaces.ok) fail(`widget.config.json: ${checkedSurfaces.detail}`);

  return {
    id,
    name,
    title,
    glance: glanced.glance,
    requests: [...raw.requests],
    purposes: Object.fromEntries(raw.requests.map((token) => [token, raw.purposes[token].trim()])),
    rubberCanvas,
    surfaces: rawSurfaces ? rawSurfaces : [],
  };
}

function readConfig(dir) {
  const file = join(dir, "widget.config.json");
  if (!isFile(file)) fail(`missing ${file}; run "new" first or create widget.config.json`);
  let parsed;
  try {
    parsed = JSON.parse(readFileSync(file, "utf8"));
  } catch (error) {
    fail(`invalid JSON in ${file}: ${oneLine(error)}`);
  }
  return validateConfig(parsed);
}

function resolveDeclarec(flagPath, projectDir) {
  if (flagPath) {
    const candidate = resolve(flagPath);
    if (!isFile(candidate)) fail(`--declarec path not found: ${candidate}`);
    return candidate;
  }
  for (const envName of ["OSL_DECLAREC", "DECLAREC"]) {
    const fromEnv = process.env[envName];
    if (fromEnv && fromEnv.trim()) {
      const candidate = resolve(fromEnv.trim());
      if (!isFile(candidate)) fail(`${envName} path not found: ${candidate}`);
      return candidate;
    }
  }
  const localCandidates = [
    join(projectDir, "node_modules", ".bin", "declarec"),
    join(CODE_ROOT, "node_modules", ".bin", "declarec"),
  ];
  for (const candidate of localCandidates) {
    if (isFile(candidate)) return candidate;
  }
  for (const dir of String(process.env.PATH || "").split(delimiter)) {
    if (!dir) continue;
    for (const bin of ["declarec", "declarec.mjs"]) {
      const candidate = join(dir, bin);
      if (isFile(candidate)) return candidate;
    }
  }
  fail(
    "declarec compiler not found: pass --declarec <path>, set OSL_DECLAREC, or place declarec on PATH. " +
      "declarec is tools/declarec.mjs in declarelang v0.7.1 (MIT, github.com/davidtemkin/declarelang) at commit " +
      "66b451acaee5514426668e9f314f9ef4c2c42987; in that checkout run `npm ci`, then `npx tsc -b`.",
  );
}

function runDeclarec(declarecPath, sourceFile, rawDir) {
  const args = [sourceFile, "-o", rawDir, "--render=dom", "--kernel=js"];
  const isNodeScript = [".mjs", ".js", ".cjs"].includes(extname(declarecPath).toLowerCase());
  const command = isNodeScript ? process.execPath : declarecPath;
  const cmdArgs = isNodeScript ? [declarecPath, ...args] : args;
  try {
    return execFileSync(command, cmdArgs, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
  } catch (error) {
    const detail = [error.stderr, error.stdout, oneLine(error)].filter(Boolean).join("\n").trim();
    fail(`declarec failed:\n${detail}`);
  }
}

async function cmdNew(dirArg, flags) {
  if (!dirArg) fail("usage: node tools/ue-declare-kit.mjs new <dir> [--name <slug>] [--title <title>]", 2);
  const dir = resolve(dirArg);
  const slug = flags.name !== undefined ? String(flags.name) : slugify(basename(dir));
  if (!SLUG_RE.test(slug)) {
    fail(`invalid --name ${JSON.stringify(slug)}: must start with a lower-case letter and use only a-z, 0-9, and hyphens (max 32 chars)`);
  }
  const title = flags.title !== undefined ? String(flags.title).trim() : titleFromSlug(slug);
  if (!title) fail("--title must be a non-empty string");
  if ([...title].length > EXTENSION_GLANCE_LIMITS.line1) {
    fail(`--title is longer than glance line1 limit (${EXTENSION_GLANCE_LIMITS.line1} characters)`);
  }
  const targetDeclare = join(dir, "widget.declare");
  const targetConfig = join(dir, "widget.config.json");
  if (existsSync(targetDeclare) || existsSync(targetConfig)) {
    fail(`refusing to overwrite existing widget files in ${dir}`);
  }

  const templateDeclare = readFileSync(join(TEMPLATE_DIR, "widget.declare"), "utf8");
  const templateConfig = JSON.parse(readFileSync(join(TEMPLATE_DIR, "widget.config.json"), "utf8"));
  const nextDeclare = templateDeclare.replace('text = "Starter widget"', `text = ${JSON.stringify(title)}`);
  const nextConfig = {
    ...templateConfig,
    id: slug,
    name: slug,
    title,
    line1: title,
    purposes: {
      ...templateConfig.purposes,
      "ue.ui.panel": `show the ${title} widget panel`,
    },
  };
  validateConfig(nextConfig);

  mkdirSync(dir, { recursive: true });
  writeFileSync(targetDeclare, nextDeclare);
  writeFileSync(targetConfig, `${JSON.stringify(nextConfig, null, 2)}\n`);
  console.log(JSON.stringify({
    ok: true,
    command: "new",
    dir,
    id: slug,
    name: slug,
    title,
    files: [targetDeclare, targetConfig],
  }, null, 2));
}

async function cmdBuild(dirArg, flags) {
  if (!dirArg) fail("usage: node tools/ue-declare-kit.mjs build <dir> [--declarec <path>]", 2);
  const dir = resolve(dirArg);
  const config = readConfig(dir);
  const sourceFile = join(dir, "widget.declare");
  if (!isFile(sourceFile)) fail(`missing ${sourceFile}`);
  const declarecPath = resolveDeclarec(flags.declarec, dir);

  const distDir = join(dir, "dist");
  const rawDir = join(distDir, "raw");
  rmSync(rawDir, { recursive: true, force: true });
  mkdirSync(rawDir, { recursive: true });

  runDeclarec(declarecPath, sourceFile, rawDir);

  const useSharedRuntime = Boolean(flags["shared-runtime"]);
  const sharedRuntimeId = typeof flags["shared-runtime"] === "string" && flags["shared-runtime"].trim()
    ? flags["shared-runtime"].trim()
    : (useSharedRuntime ? "declare-host-runtime/0.7.1" : null);
  const bundleName = useSharedRuntime ? `${config.name}.shared.declare-ui.js` : `${config.name}.declare-ui.js`;
  const bundlePath = join(distDir, bundleName);
  let packed;
  try {
    const packArgs = sharedRuntimeId ? [PACK_SCRIPT, `--shared-runtime=${sharedRuntimeId}`, rawDir, bundlePath] : [PACK_SCRIPT, rawDir, bundlePath];
    const out = execFileSync(process.execPath, packArgs, {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    });
    packed = JSON.parse(out);
  } catch (error) {
    const detail = [error.stderr, error.stdout, oneLine(error)].filter(Boolean).join("\n").trim();
    fail(`ue-declare-pack failed:\n${detail}`);
  }

  const compiledAt = new Date().toISOString();
  const buildMeta = {
    schema: "ue-declare-kit.build.v1",
    id: config.id,
    name: config.name,
    entry: "widget.declare",
    renderer: "dom",
    kernel: "js",
    binding: "declare-ui/0",
    ...(sharedRuntimeId ? { runtime: sharedRuntimeId } : {}),
    bundle: bundleName,
    bytes: packed.bytes,
    integrity: packed.integrity,
    reported: Array.isArray(packed.reported) ? packed.reported : [],
    compiledAt,
  };
  const buildJsonPath = join(distDir, "build.json");
  writeFileSync(buildJsonPath, `${JSON.stringify(buildMeta, null, 2)}\n`);
  console.log(JSON.stringify({
    ok: true,
    command: "build",
    dir,
    bundle: bundlePath,
    buildJson: buildJsonPath,
    bytes: buildMeta.bytes,
    integrity: buildMeta.integrity,
    compiledAt: buildMeta.compiledAt,
    reported: buildMeta.reported,
  }, null, 2));
}

async function cmdSign(dirArg, flags) {
  if (!dirArg) fail("usage: node tools/ue-declare-kit.mjs sign <dir> [--key-mode test]", 2);
  const keyMode = flags["key-mode"] !== undefined ? String(flags["key-mode"]) : "test";
  if (keyMode !== "test") {
    fail(`unsupported --key-mode ${JSON.stringify(keyMode)}; only --key-mode test is supported by the local maker kit`, 2);
  }
  const dir = resolve(dirArg);
  const config = readConfig(dir);
  const distDir = join(dir, "dist");
  const buildJsonPath = join(distDir, "build.json");
  if (!isFile(buildJsonPath)) fail(`missing ${buildJsonPath}; run "build" first`);
  const build = JSON.parse(readFileSync(buildJsonPath, "utf8"));
  const bundlePath = join(distDir, build.bundle || `${config.name}.declare-ui.js`);
  if (!isFile(bundlePath)) fail(`missing built bundle ${bundlePath}; run "build" first`);
  const bundleBytes = readFileSync(bundlePath);
  const integrity = sha256Sri(bundleBytes);
  if (integrity !== build.integrity) {
    fail(`bundle digest ${integrity} does not match dist/build.json integrity ${build.integrity}; rebuild before signing`);
  }

  const key = newCarrierKey();
  const now = Date.now();
  const issuedAt = new Date(now - 60_000).toISOString();
  const expiresAt = new Date(now + 365 * 24 * 60 * 60 * 1000).toISOString();
  const carrierRequests = config.requests.map((capability) => ({
    capability,
    purpose: config.purposes[capability],
  }));

  const manifest = carrierManifest({
    key,
    id: `urn:uuid:${randomUUID()}`,
    facetId: `urn:osl:declare-kit:facet:${config.id}`,
    subject: `urn:osl:declare-kit:world-node:${config.id}`,
    module: {
      url: build.bundle,
      integrity,
      binding: "declare-ui/0",
      ...(build.runtime ? { runtime: build.runtime } : {}),
    },
    attach: { kind: "world-node" },
    requests: carrierRequests,
    issuedAt,
    expiresAt,
    glance: config.glance,
    ...(config.surfaces.length ? { surfaces: config.surfaces } : {}),
    ...(config.rubberCanvas ? { rubberCanvas: config.rubberCanvas } : {}),
  });

  const manifestText = `${JSON.stringify(manifest, null, 2)}\n`;
  const check = await readCarrierManifest({
    manifestUrl: "http://127.0.0.1/__kit/carrier.json",
    nodeId: 1,
    fetch: async () => ({ ok: true, status: 200, text: async () => manifestText }),
  });
  if (!check.ok || !check.extensions.length || !check.extensions[0].ok) {
    const detail = !check.ok ? `${check.stage}: ${check.detail}` : `${check.extensions[0]?.stage}: ${check.extensions[0]?.detail}`;
    fail(`signed carrier failed adapter validation (${detail})`);
  }

  const carrierPath = join(distDir, "carrier.json");
  writeFileSync(carrierPath, manifestText);

  const identity = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];
  const world = {
    spatialID: `declare-kit-${config.id}`,
    title: `${config.title} (local test world)`,
    _note: `Local preview test world generated by tools/ue-declare-kit.mjs. ${TEST_KEY_DISCLAIMER}`,
    root: 0,
    nodes: [
      {
        id: 0,
        label: `declare-kit-${config.id}`,
        children: [1],
        localTransform: identity,
      },
      {
        id: 1,
        label: config.name,
        parent: 0,
        children: [],
        localTransform: [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, -1.5, 0, -2, 1],
        webofworlds_extension: {
          universal_extension_manifests: [{ url: "carrier.json" }],
        },
      },
    ],
  };
  const worldPath = join(distDir, "world.json");
  writeFileSync(worldPath, `${JSON.stringify(world, null, 2)}\n`);

  const fingerprint = await keyFingerprint(manifest.signature.publicKeySpkiB64);
  console.log(JSON.stringify({
    ok: true,
    command: "sign",
    dir,
    keyMode,
    disclaimer: TEST_KEY_DISCLAIMER,
    carrier: carrierPath,
    world: worldPath,
    bundle: bundlePath,
    integrity,
    keyFingerprint: fingerprint,
    testKeySpki: manifest.signature.publicKeySpkiB64,
    surfaces: config.surfaces.length,
  }, null, 2));
}

async function cmdPreview(dirArg, flags) {
  if (!dirArg) fail("usage: node tools/ue-declare-kit.mjs preview <dir> [--port <port>] [--ready-json]", 2);
  const dir = resolve(dirArg);
  const config = readConfig(dir);
  const distDir = join(dir, "dist");
  const buildJsonPath = join(distDir, "build.json");
  const carrierPath = join(distDir, "carrier.json");
  const worldPath = join(distDir, "world.json");
  if (!isFile(buildJsonPath) || !isFile(carrierPath) || !isFile(worldPath)) {
    fail(`missing dist/build.json, dist/carrier.json, or dist/world.json in ${dir}; run "build" and "sign" first`);
  }
  const build = JSON.parse(readFileSync(buildJsonPath, "utf8"));
  const bundleName = build.bundle || `${config.name}.declare-ui.js`;
  if (!isFile(join(distDir, bundleName))) fail(`missing built bundle ${join(distDir, bundleName)}`);

  const rawPort = flags.port !== undefined ? Number(flags.port) : DEFAULT_PREVIEW_PORT;
  if (!Number.isInteger(rawPort) || rawPort < 0 || rawPort > 65535) {
    fail(`invalid --port ${JSON.stringify(flags.port)}: expected an integer 0..65535`, 2);
  }
  if (rawPort === RESERVED_PORT) fail(`port ${RESERVED_PORT} is reserved`, 2);

  const { loadWorlds, publicWorlds } = createRequire(import.meta.url)("../src/worlds-config.js");
  const servers = await startServers({
    port: rawPort,
    netOrigin: `http://127.0.0.1:${rawPort}`,
    routes: [["/__kit/", distDir]],
    pages: {
      "/worlds.json": { type: ".json", body: JSON.stringify(publicWorlds(loadWorlds())) },
      "/favicon.ico": { type: ".html", body: "" },
    },
  });
  const actualPort = servers[0].address().port;
  const url = `http://127.0.0.1:${actualPort}/index.html?role=source&intro=bypass&wow=/__kit/world.json`;

  if (flags["ready-json"]) {
    console.log(JSON.stringify({
      ready: true,
      port: actualPort,
      url,
      worldPath: "/__kit/world.json",
      carrierPath: "/__kit/carrier.json",
      modulePath: `/__kit/${bundleName}`,
      keyMode: "test",
      disclaimer: TEST_KEY_DISCLAIMER,
    }));
  } else {
    console.log(`Preview: ${url}`);
    console.log(`Widget:  ${config.title} (${config.name})`);
    console.log(`Notice:  ${TEST_KEY_DISCLAIMER}`);
    console.log("Ctrl-C stops the server.");
  }

  let stopping = false;
  const stop = async () => {
    if (stopping) return;
    stopping = true;
    for (const server of servers) await stopServer(server);
    process.exit(0);
  };
  process.on("SIGINT", stop);
  process.on("SIGTERM", stop);
}

const { positionals, flags } = parseArgs(process.argv.slice(2));
const [command, dirArg] = positionals;
if (flags.help || !command) {
  usage();
  process.exit(flags.help ? 0 : 2);
}

if (command === "new") await cmdNew(dirArg, flags);
else if (command === "build") await cmdBuild(dirArg, flags);
else if (command === "sign") await cmdSign(dirArg, flags);
else if (command === "preview") await cmdPreview(dirArg, flags);
else fail(`unknown command ${JSON.stringify(command)} (expected new, build, sign, or preview)`, 2);
