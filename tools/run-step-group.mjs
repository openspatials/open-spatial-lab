// Runs one check step in a process group of its own, so that nothing the step starts outlives it.
// Usage: node tools/run-step-group.mjs <limit in ms> -- <command> [args...]
//
// tools/run-checks.mjs runs every step through this file. At the time limit, or when this process is stopped, the whole
// group gets SIGTERM and, 5 s later, SIGKILL: a planted-fault copy, a lab or a server the step started cannot keep its
// port for the next step. When the step ends by itself, whatever it left running in the group is stopped as well.
//
// A browser escapes the group: Puppeteer starts Chrome as the leader of its own group (see tools/process-sweep.mjs).
// So the step also runs with OSL_STEP_TAG set to a tag of its own, and every signal above also goes to each process
// whose environment carries that tag, including a Chrome left under systemd after its Node parent was killed.
// Exit code: the step's own; 124 when the time limit stopped it; 143 when this process was stopped.
import { spawn } from "node:child_process";
import { newTag, signalTagged } from "./process-sweep.mjs";

const TAG_NAME = "OSL_STEP_TAG";
const GRACE_MS = 5000;

const [limitText, separator, ...command] = process.argv.slice(2);
const limitMs = Number(limitText);
if (!(limitMs > 0) || separator !== "--" || !command.length) {
  console.error("usage: node tools/run-step-group.mjs <limit in ms> -- <command> [args...]");
  process.exit(2);
}

const tag = newTag();
const child = spawn(command[0], command.slice(1), { stdio: "inherit", detached: true, env: { ...process.env, [TAG_NAME]: tag } });
let timedOut = false;
let stopped = false;

function signalGroup(signal) {
  try {
    process.kill(-child.pid, signal);
  } catch {
    // the group is already gone
  }
}

/** The step's group and every process carrying its tag. Returns how many tagged processes were found. */
function signalAll(signal) {
  signalGroup(signal);
  return signalTagged(TAG_NAME, tag, signal).length;
}

function stopGroup() {
  signalAll("SIGTERM");
  setTimeout(() => signalAll("SIGKILL"), GRACE_MS).unref();
}

const timer = setTimeout(() => {
  timedOut = true;
  stopGroup();
}, limitMs);

for (const signal of ["SIGTERM", "SIGINT", "SIGHUP"]) {
  process.on(signal, () => {
    stopped = true;
    clearTimeout(timer);
    stopGroup();
  });
}

child.on("error", (error) => {
  clearTimeout(timer);
  console.error(`run-step-group: ${error.message}`);
  process.exit(127);
});

child.on("exit", (code, signal) => {
  clearTimeout(timer);
  // The step's own process has ended; anything it left, in its group or carrying its tag, goes now.
  const left = signalAll("SIGKILL");
  if (left) console.error(`run-step-group: stopped ${left} process(es) the step left running`);
  if (stopped) process.exit(143);
  if (timedOut) process.exit(124);
  process.exit(code ?? (signal ? 1 : 0));
});
