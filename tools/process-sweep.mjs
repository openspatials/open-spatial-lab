// Finds and stops every process that carries a run's tag in its environment, wherever it now sits in the process tree.
//
// Why a tag and not only a process group: Puppeteer starts Chrome as the leader of a process group of its own
// (@puppeteer/browsers, launch.js: `detached: process.platform !== 'win32'`). A signal to the step's group misses Chrome,
// and when the step's Node process is killed, Chrome is left running under systemd or launchd. Chrome and every helper
// it starts inherit the environment, so the tag still finds them.
//
// Used by tools/run-step-group.mjs (one tag per check step) and tools/behavior/node-checks.mjs (one tag per planted-fault
// copy). Linux reads /proc/<pid>/environ; other systems read `ps -E`. Only this user's processes can be read or signalled.
import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";

/** A tag no other run shares. */
export const newTag = () => `${process.pid}-${randomBytes(6).toString("hex")}`;

/** The pids, other than this process, whose environment holds `name=value` exactly. */
export function taggedPids(name, value) {
  const entry = `${name}=${value}`;
  const found = [];
  if (process.platform === "linux") {
    for (const item of readdirSync("/proc")) {
      if (!/^\d+$/.test(item) || Number(item) === process.pid) continue;
      let environ;
      try {
        environ = readFileSync(`/proc/${item}/environ`, "latin1");
      } catch {
        continue; // gone, or another user's
      }
      if (environ.split("\0").includes(entry)) found.push(Number(item));
    }
    return found;
  }
  let listing = "";
  try {
    listing = execFileSync("ps", ["-axEww", "-o", "pid=,command="], { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
  } catch {
    return found;
  }
  for (const line of listing.split("\n")) {
    const match = line.match(/^\s*(\d+)\s(.*)$/);
    if (match && Number(match[1]) !== process.pid && match[2].split(/\s/).includes(entry)) found.push(Number(match[1]));
  }
  return found;
}

/** Signal every tagged process and the group it leads, if it leads one. Returns the pids it found. */
export function signalTagged(name, value, signal) {
  const pids = taggedPids(name, value);
  for (const pid of pids) {
    try {
      process.kill(-pid, signal);
    } catch {
      // not a group leader, or gone
    }
    try {
      process.kill(pid, signal);
    } catch {
      // gone
    }
  }
  return pids;
}
