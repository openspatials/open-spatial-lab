// What a check may leave out, and no more: a missing tool is "not run" only for the exact reason (tools/check-needs.mjs),
// and a quiet console leaves out only Chrome's two graphics notices (tools/graphics-notices.mjs).
// Run: node tools/behavior/check-honesty.node.check.mjs [--checks-only]
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CODE } from "../arch-i4/main-demo/lab.mjs";
import { NOT_RUN, missingCompiler, missingPillow, missingSandbox } from "../check-needs.mjs";
import { isGraphicsNotice } from "../graphics-notices.mjs";
import { nodeChecks } from "./node-checks.mjs";

const { check, finish } = nodeChecks("check-honesty");
const dir = mkdtempSync(join(tmpdir(), "check-honesty-"));
process.on("exit", () => rmSync(dir, { recursive: true, force: true }));

/** A program that prints `says` as an error and ends with `code`. */
function program(name, says, code) {
  const file = join(dir, name);
  writeFileSync(file, `#!/bin/sh\nprintf '%s\\n' "${says}" >&2\nexit ${code}\n`);
  chmodSync(file, 0o755);
  return file;
}

await check("missing-tool", "Pillow, Python, the compiler or Chrome's sandbox counts as missing only when the program says exactly that", async () => {
  assert.match(missingPillow(join(dir, "no-such-python")), /^Python with Pillow/, "Python is not there");
  assert.match(missingPillow(program("python-a", "ModuleNotFoundError: No module named 'PIL'", 1)), /^Pillow for/, "Pillow is not there");
  assert.match(missingPillow(program("python-b", "AssertionError: Pillow has no WebP support", 1)), /^WebP support/, "Pillow cannot read WebP");
  assert.equal(missingPillow(program("python-c", "MemoryError", 1)), null, "a Python that breaks counts as missing");
  assert.equal(missingPillow(program("python-d", "ModuleNotFoundError: No module named 'PILOT'", 1)), null, "another module counts as Pillow");
  assert.equal(missingPillow(program("python-g", "ModuleNotFoundError: No module named 'PIL._imaging'", 1)), null, "a Pillow that is there and broken counts as missing");
  assert.equal(missingPillow(program("python-e", "", 0)), null, "a Python that has it counts as missing");
  assert.match(missingCompiler({ PATH: dir }), /^the declarec compiler/, "there is no compiler");
  assert.equal(missingCompiler({ PATH: dir, OSL_DECLAREC: "/a/wrong/path" }), null, "a compiler that is named and not there counts as missing");
  program("declarec", "", 0);
  assert.equal(missingCompiler({ PATH: `/nowhere:${dir}` }), null, "a compiler on the PATH counts as missing");
  assert.match(await missingSandbox(program("chrome-a", "FATAL: No usable sandbox! If you are running on Ubuntu", 133)), /^a sandbox for Chrome/, "Chrome has no sandbox");
  assert.equal(await missingSandbox(program("chrome-b", "error while loading shared libraries", 127)), null, "a Chrome that does not start counts as missing");
});

await check("says-so", "A check file without its tool ends with its own exit code and says what is missing; with a tool that breaks, it fails", () => {
  const run = (python) => spawnSync(process.execPath, [join(CODE, "src", "catalog-equipment-parity-check.mjs")], { env: { ...process.env, PYTHON: python, OSL_PLANTED: "1" }, encoding: "utf8", timeout: 60000 });
  const without = run(join(dir, "no-such-python"));
  assert.deepEqual([without.status, /^not run: Python with Pillow/m.test(without.stdout)], [NOT_RUN, true], `without Python it ended with ${without.status}`);
  const broken = run(program("python-f", "MemoryError", 1));
  assert.ok(![0, NOT_RUN].includes(broken.status), `with a broken Python it ended with ${broken.status}`);
});

const FALLBACK = "[GroupMarkerNotSet(crbug.com/242999)!:84002B20A0]Automatic fallback to software WebGL has been deprecated. Please use the --enable-unsafe-swiftshader (about:flags#enable-unsafe-swiftshader) flag to opt in to lower security guarantees for trusted content.";
const STALL = "[.WebGL-0x3f4c0015d800]GL Driver Message (OpenGL, Performance, GL_CLOSE_PATH_NV, High): GPU stall due to ReadPixels";
await check("graphics-notices", "Only Chrome's two graphics notices are left out, by their whole text and as warnings", () => {
  for (const text of [FALLBACK, STALL, `${STALL} (this message will no longer repeat)`]) assert.equal(isGraphicsNotice({ type: "warn", text }), true, `not left out: ${text}`);
  const others = [
    ["warn", `${STALL} and something else`], ["warn", `Something else ${STALL}`], ["warn", `${FALLBACK} And more.`],
    ["warn", STALL.replace("Performance", "Error")], ["warn", STALL.replace("GPU stall due to ReadPixels", "GL_INVALID_OPERATION: no texture")],
    ["warn", "[.WebGL-0x3f4c0015d800]GL_INVALID_ENUM: Invalid enum provided."], ["warn", "WebGL: CONTEXT_LOST_WEBGL: loseContext: context lost"],
    ["warn", `${STALL}\nTypeError: x is undefined`], ["error", STALL], ["warn", ""],
  ];
  for (const [type, text] of others) assert.equal(isGraphicsNotice({ type, text }), false, `left out though it is another message (${type}): ${text}`);
});

const NEEDS = "tools/check-needs.mjs", NOTICES = "tools/graphics-notices.mjs";
const fault = (statement, name, expect, file, find, replace) => ({ statement, name, expect, edits: [{ file, find, replace }] });
await finish({ checkFile: "tools/behavior/check-honesty.node.check.mjs", faults: [
  fault("missing-tool", "any trouble with Python counts as missing", /a Python that breaks counts as missing/, NEEDS, "in the Pillow of ${python}`;\n  return null;", "in the Pillow of ${python}`;\n  return asked.status ? 'Pillow' : null;"),
  fault("missing-tool", "a broken Pillow counts as missing, as before", /a Pillow that is there and broken/, NEEDS, "No module named '?PIL'?\\s*$/m", "No module named '?PIL\\b/"),
  fault("missing-tool", "a compiler with a wrong path counts as missing", /a compiler that is named and not there/, NEEDS, "file && file.trim()", "false"),
  fault("missing-tool", "any trouble with Chrome counts as missing", /a Chrome that does not start counts as missing/, NEEDS, "if (/No usable sandbox!/.test(error.message)) return", "return"),
  fault("says-so", "a missing tool counts as a pass", /without Python it ended with 0/, NEEDS, "process.exit(NOT_RUN);", "process.exit(0);"),
  fault("graphics-notices", "a message that begins like a notice is left out", /left out though it is another message/, NOTICES, "( \\(this message will no longer repeat\\))?$/", "/"),
  fault("graphics-notices", "every driver message is left out", /left out though it is another message/, NOTICES, "\\(OpenGL, Performance, GL_CLOSE_PATH_NV, High\\): GPU stall due to ReadPixels( \\(this message will no longer repeat\\))?$/", "/"),
  fault("graphics-notices", "errors are left out too", /another message \(error\)/, NOTICES, '["warn", "warning"]', '["warn", "warning", "error"]'),
] });
