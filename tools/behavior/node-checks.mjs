// Named checks that run in Node, and the planted faults that prove each one can fail. A check file lists its checks with
// check(id, says, fn), then ends with finish({ checkFile, faults }). A failed check prints "FAIL id: message". A check that
// throws NotRun (tools/check-needs.mjs) prints "NOT RUN id: what is missing"; it is counted apart, and its faults do not run.
//
// A fault is { statement, name, expect, edits: [{ file, find, replace }] }. Each runs the check file's own copy inside a
// copy of the code with the edits applied (plantFaults), and counts as caught only when that copy exits non-zero and
// prints a FAIL line for `statement` whose message matches `expect`. `--only id,id` runs only the faults of those checks. A fault whose edit no longer applies, or that is
// caught only by another check, is a harness error (exit 2). Faults run after the checks, once, unless OSL_PLANTED is set.
// `--checks-only` runs the checks and no faults. A copy is told the check its fault is for in OSL_PLANTED_STATEMENT; a check
// file whose checks do not depend on each other passes nodeChecks(title, { alone: true }), and its copies run only that one.
//
// Parallel faults: a check file that passes finish({ ..., parallelPortEnv }) names the environment variable that holds its
// own port. When OSL_PLANTED_PORTS lists ports ("36501,36502"), the faults run that many at a time, each copy in its own
// folder with that variable set to its own port. Without OSL_PLANTED_PORTS they run one at a time, as before.
import { spawn } from "node:child_process";
import { join } from "node:path";
import { CODE, HarnessError, plantFaults } from "../arch-i4/main-demo/lab.mjs";
import { newTag, signalTagged } from "../process-sweep.mjs";
import { NotRun, runWith } from "../check-needs.mjs";

const FAULT_LIMIT_MS = 180000;

const oneLine = (error) => String((error && error.message) || error).replace(/\s+/g, " ").trim();

// The process groups of the copies still running, each with its copy's tag. When this process is stopped, it stops them
// first, so a stopped run leaves no copy holding a port. A copy's browser leads a group of its own, so each copy also runs
// with OSL_COPY_TAG set, and every signal to a copy also goes to the processes carrying its tag (tools/process-sweep.mjs).
const COPY_TAG = "OSL_COPY_TAG";
const runningCopies = new Map();
const signalCopy = (pid, tag, signal) => { try { process.kill(-pid, signal); } catch { /* gone */ } signalTagged(COPY_TAG, tag, signal); };
const stopCopies = (signal) => { for (const [pid, tag] of runningCopies) signalCopy(pid, tag, signal); };
let stopHandled = false;
function handleStop() {
  // Installed with the first copy, so a check file's own stop handling is untouched until the fault phase.
  if (stopHandled) return;
  stopHandled = true;
  for (const signal of ["SIGTERM", "SIGINT", "SIGHUP"]) {
    process.on(signal, () => {
      stopCopies("SIGKILL");
      process.exit(143);
    });
  }
}

// One copy of the code with the fault's edits, and the check file run in it. The copy runs in a process group of its own,
// so at FAULT_LIMIT_MS nothing it started is left running.
function runCopy(checkFile, edits, dir, env) {
  const code = plantFaults({ dir, edits });
  return new Promise((done) => {
    const tag = newTag();
    const child = spawn(process.execPath, [join(code, checkFile)], {
      cwd: code, env: { ...process.env, ...env, OSL_PLANTED: "1", [COPY_TAG]: tag }, stdio: ["ignore", "pipe", "pipe"], detached: true,
    });
    let output = "", timedOut = false;
    handleStop();
    runningCopies.set(child.pid, tag);
    const group = (signal) => signalCopy(child.pid, tag, signal);
    child.stdout.on("data", (chunk) => { output += chunk; });
    child.stderr.on("data", (chunk) => { output += chunk; });
    const timer = setTimeout(() => { timedOut = true; group("SIGTERM"); setTimeout(() => group("SIGKILL"), 5000).unref(); }, FAULT_LIMIT_MS);
    child.on("error", (error) => { clearTimeout(timer); done({ status: null, timedOut: false, output: String(error.message) }); });
    child.on("close", (status) => { clearTimeout(timer); group("SIGKILL"); runningCopies.delete(child.pid); done({ status: timedOut ? null : status, timedOut, output }); });
  });
}

function verdictOf(fault, run) {
  if (run.status === 0) return { verdict: "MISSED", detail: "every check still passed" };
  const failed = run.output.split("\n").filter((line) => line.startsWith("FAIL "));
  const own = failed.find((line) => line.startsWith(`FAIL ${fault.statement}:`));
  if (own && fault.expect.test(own)) return { verdict: "CAUGHT", detail: own.slice(5, 220) };
  return { verdict: "OTHER", detail: failed.length ? `caught for another reason: ${failed[0].slice(0, 200)}` : `no FAIL line: ${run.output.slice(-300)}` };
}

async function runFault(fault, dir, env) {
  env = { ...env, OSL_PLANTED_STATEMENT: fault.statement };
  let run = await runCopy(fault.checkFile, fault.edits, dir, env);
  if (run.timedOut) run = await runCopy(fault.checkFile, fault.edits, dir, env);
  return verdictOf(fault, run);
}

// The workers: one per port in OSL_PLANTED_PORTS when the check file names its port variable, else one worker as before.
function workersFor(parallelPortEnv) {
  const ports = String(process.env.OSL_PLANTED_PORTS || "").split(",").map((port) => port.trim()).filter(Boolean);
  if (!parallelPortEnv || ports.length < 2) return [{ suffix: "", env: {} }];
  return ports.map((port, i) => ({ suffix: `-${i + 1}`, env: { [parallelPortEnv]: port } }));
}

async function runFaults(checkFile, faults, title, parallelPortEnv) {
  const counts = { caught: 0, missed: 0, harness: 0 };
  const dir = join(CODE, ".runtime", "behavior", title);
  const queue = [...faults];
  const work = async ({ suffix, env }) => {
    for (let fault = queue.shift(); fault; fault = queue.shift()) {
      try {
        const { verdict, detail } = await runFault({ ...fault, checkFile }, `${dir}${suffix}`, env);
        if (verdict === "CAUGHT") counts.caught += 1;
        else if (verdict === "MISSED") counts.missed += 1;
        else counts.harness += 1;
        console.log(`${verdict === "OTHER" ? "HARNESS ERROR" : verdict}  ${fault.statement}: planted: ${fault.name} -> ${detail}`);
      } catch (error) {
        if (!(error instanceof HarnessError)) throw error;
        counts.harness += 1;
        console.log(`HARNESS ERROR  ${fault.statement}: planted: ${fault.name} -> ${error.message}`);
      }
    }
  };
  await Promise.all(workersFor(parallelPortEnv).map(work));
  return counts;
}

export function nodeChecks(title, { alone = false } = {}) {
  const single = alone ? process.env.OSL_PLANTED_STATEMENT : null;
  const ran = { passed: 0, failed: 0 };
  const notRun = new Map();
  const known = new Set();
  return {
    async check(id, says, fn) {
      known.add(id);
      if (single && id !== single) return;
      try {
        await fn();
        ran.passed += 1;
        console.log(`PASS  ${id}: ${says}`);
      } catch (error) {
        if (error instanceof NotRun) {
          notRun.set(id, error.message);
          console.log(`NOT RUN ${id}: ${oneLine(error)}`);
          return;
        }
        ran.failed += 1;
        console.log(`FAIL ${id}: ${oneLine(error)}`);
      }
    },
    async finish({ checkFile, faults = [], parallelPortEnv = null }) {
      const only = process.argv.includes("--only") ? process.argv[process.argv.indexOf("--only") + 1].split(",") : null;
      const chosen = faults.filter((fault) => (!only || only.includes(fault.statement)) && !notRun.has(fault.statement));
      const apart = notRun.size ? `, ${notRun.size} not run` : "";
      if (notRun.size && !ran.passed && !ran.failed) runWith([...new Set(notRun.values())].join("; "));
      let code = ran.failed ? 1 : 0;
      const planted = !process.env.OSL_PLANTED && !process.argv.includes("--checks-only") && !ran.failed;
      for (const fault of planted ? chosen : []) {
        if (!known.has(fault.statement)) { console.log(`HARNESS ERROR  a planted fault names no check: ${fault.statement}`); code = 2; }
      }
      if (planted && code === 0) {
        const counts = await runFaults(checkFile, chosen, title, parallelPortEnv);
        console.log(`${title}: ${ran.passed} checks pass${apart}; ${counts.caught} faults caught, ${counts.missed} missed, ${counts.harness} harness errors`);
        code = counts.harness ? 2 : counts.missed ? 1 : 0;
      } else if (!planted) {
        console.log(`${title}: ${ran.passed} checks pass, ${ran.failed} fail${apart}`);
      }
      // A module under test may leave a timer running, which would keep this process alive for ever.
      process.exit(code);
    },
  };
}
