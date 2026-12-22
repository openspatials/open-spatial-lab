#!/usr/bin/env node
// The Lab repository's own copies of the published engine contract fixtures that four conformance kits read.
// The published fixtures live in the container's docs/engine/<folder>/, outside this repository, so a clone of the
// Lab repository alone could not run those kits. Each kit now reads its copy in src/fixtures/<kit>/, which holds
// every *.json file of its docs/engine folder byte for byte, apart from the pinned lines below. docs/engine stays the
// reference: whenever a kit can reach it (the container layout, or a copy whose node_modules link leads back there),
// the kit first checks that its copy still matches, file set and bytes, and fails if it drifted.
//
// Usage:
//   node tools/engine-fixture-copies.mjs            check every kit copy against docs/engine (exit 1 on drift)
//   node tools/engine-fixture-copies.mjs --write    refresh every kit copy from docs/engine
//   node tools/engine-fixture-copies.mjs --docs <docs/engine path> [--write]
//
// A kit's environment variable (below) still points it at another folder, for example a draft of the contract;
// the copy check is then skipped, since the kit is not reading its copy.
import { existsSync, mkdirSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const CODE = resolve(dirname(fileURLToPath(import.meta.url)), "..");

// kit: the folder under src/fixtures/; docs: the folder under docs/engine/; marker: a file every copy must hold;
// env: the variable that points the kit at another folder.
export const ENGINE_FIXTURE_COPIES = {
  "input-expression-kit": { docs: "input-and-expressions", marker: "input-intent-1.schema.json", env: "OSL_INPUT_EXPR_DOCS_DIR" },
  "presence-sync-kit": { docs: "presence-and-networking", marker: "presence-sync-1.schema.json", env: "PRESENCE_SPEC_DIR" },
  "solver-pipeline-kit": { docs: "avatar-methods", marker: "mover-solvers-1.schema.json", env: "OSL_AVATAR_METHODS_DIR" },
  "body-provider-kit": { docs: "modular-avatar", marker: "avatar-outer-mesh-0.schema.json", env: "OSL_MODULAR_AVATAR_DOCS_DIR" },
};

const jsonFiles = (dir) => readdirSync(dir).filter((name) => name.endsWith(".json")).sort();

// Lines of a published fixture that name an internal project id, which this public repository must not hold
// (npm run trace-check). Each is pinned by its kit, its file and the SHA-256 of the published line, and the copy
// holds the public wording instead. Any other change to such a line, or a pinned line that is gone, is drift.
const PUBLIC_LINES = {
  "solver-pipeline-kit": {
    "fixture-solver-pipeline-humanoid.json": [{
      sha256: "4c91051dfa095ac38e139812f57f55f4d7413d3939ad8690860134d0aa1379e4",
      line: '            "reason": "Hook slot defined in MOVER-CONTRACTS-V1; concrete clothing solver selection is evaluated separately."',
    }],
  },
};

// The bytes the copy of one published file must hold: the published bytes, with each pinned line replaced by its
// public wording. Throws when a pinned line is not in the published file once.
export function expectedCopy(kit, name, published) {
  const pins = PUBLIC_LINES[kit]?.[name];
  if (!pins) return published;
  const lines = published.toString("utf8").split("\n");
  for (const { sha256, line } of pins) {
    const at = lines.flatMap((text, i) => (createHash("sha256").update(text).digest("hex") === sha256 ? [i] : []));
    if (at.length !== 1) throw new Error(`pinned line ${sha256.slice(0, 12)} found ${at.length} times in ${name}, not once`);
    lines[at[0]] = line;
  }
  return Buffer.from(lines.join("\n"), "utf8");
}

// The container's docs/engine/<folder>/ seen from a code folder, or null when it is out of reach (a clone of the
// Lab repository alone). The places are the ones the kits searched before they had copies.
export function referenceDir(code, docs, marker) {
  const places = [
    resolve(code, "docs", "engine", docs),
    resolve(code, "..", "..", "..", "docs", "engine", docs),
  ];
  const nm = join(code, "node_modules");
  if (existsSync(nm)) places.push(resolve(realpathSync(nm), "..", "..", "..", "..", "docs", "engine", docs));
  return places.find((dir) => existsSync(join(dir, marker))) ?? null;
}

// The differences between a kit copy and its reference: files missing from the copy, files only in the copy, and
// files whose bytes differ from the published ones (pinned lines aside). Empty when they match.
export function copyDrift(kit, copy, reference) {
  const have = new Set(jsonFiles(copy));
  const want = jsonFiles(reference);
  const drift = [];
  for (const name of want) {
    if (!have.has(name)) drift.push(`missing from the copy: ${name}`);
    else {
      let expected;
      try {
        expected = expectedCopy(kit, name, readFileSync(join(reference, name)));
      } catch (error) {
        drift.push(`differs: ${name}: ${error.message}`);
      }
      if (expected && !readFileSync(join(copy, name)).equals(expected)) drift.push(`differs: ${name}`);
    }
    have.delete(name);
  }
  for (const name of have) drift.push(`only in the copy: ${name}`);
  return drift;
}

// The folder a kit reads its fixtures from: the folder its environment variable names, or else its copy in
// src/fixtures/<kit>/, checked against docs/engine when that is reachable. Throws when the folder lacks the kit's
// marker file or the copy drifted, so a kit can never pass without its fixtures.
export function kitFixtureDir(code, kit) {
  const entry = ENGINE_FIXTURE_COPIES[kit];
  if (!entry) throw new Error(`no engine fixture copy is registered for ${kit}`);
  const override = process.env[entry.env];
  const dir = override ? resolve(override) : join(code, "src", "fixtures", kit);
  if (!existsSync(join(dir, entry.marker))) {
    throw new Error(`${kit}: fixtures not found: ${join(dir, entry.marker)} is missing${override ? ` (from ${entry.env})` : ""}`);
  }
  if (override) return dir;
  const reference = referenceDir(code, entry.docs, entry.marker);
  if (reference) {
    const drift = copyDrift(kit, dir, reference);
    if (drift.length) {
      throw new Error(`${kit}: src/fixtures/${kit}/ drifted from ${reference} (${drift.join("; ")}); ` +
        `refresh it with node tools/engine-fixture-copies.mjs --write`);
    }
  }
  return dir;
}

function argValue(flag) {
  const index = process.argv.indexOf(flag);
  return index >= 0 && index + 1 < process.argv.length ? process.argv[index + 1] : null;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const write = process.argv.includes("--write");
  const docsRoot = argValue("--docs");
  let failed = 0;
  for (const [kit, { docs, marker }] of Object.entries(ENGINE_FIXTURE_COPIES)) {
    const reference = docsRoot ? resolve(docsRoot, docs) : referenceDir(CODE, docs, marker);
    const copy = join(CODE, "src", "fixtures", kit);
    if (!reference || !existsSync(join(reference, marker))) {
      console.log(`FAIL ${kit}: docs/engine/${docs}/ not found${docsRoot ? ` under ${resolve(docsRoot)}` : "; pass --docs <docs/engine path>"}`);
      failed += 1;
      continue;
    }
    if (write) {
      rmSync(copy, { recursive: true, force: true });
      mkdirSync(copy, { recursive: true });
      for (const name of jsonFiles(reference)) writeFileSync(join(copy, name), expectedCopy(kit, name, readFileSync(join(reference, name))));
      console.log(`WROTE ${kit}: ${jsonFiles(copy).length} files from ${reference}`);
      continue;
    }
    const drift = existsSync(copy) ? copyDrift(kit, copy, reference) : [`src/fixtures/${kit}/ is missing`];
    if (drift.length) {
      console.log(`FAIL ${kit}: ${drift.join("; ")}`);
      failed += 1;
    } else {
      console.log(`PASS ${kit}: ${jsonFiles(copy).length} files match ${reference}`);
    }
  }
  process.exit(failed ? 1 : 0);
}
