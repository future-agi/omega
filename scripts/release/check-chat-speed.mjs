#!/usr/bin/env node
// Fails when the packed chat sends more to the terminal than it may, for a typed letter or a row of an answer, asks the model more than once
// for a message, holds the event loop at its start, or has a part that does not load alone. All but `stall` are counts: a slow or shared
// machine changes nothing about them.
// It also prints the work of a start and of Enter, the memory and the wake-ups at rest beside the number each should stay under. They move
// with the machine and the version of Node, so they stop nothing. See measure-chat.py for how each one is taken.
//
//   node scripts/release/check-chat-speed.mjs    (the bundle in packages/cli/dist-bundle)
//
// Linux only (it reads /proc) and about a minute long. CI runs it on the bundle that the job `cli-bundle-update` has built.
// Over a limit? Find what your change made every start or every key do, and do it later or once. Raise a limit only when the cost is wanted,
// and say in the commit what a person gets for it.
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { brokenParts } from "../../packages/cli/scripts/check-bundle-parts.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));

/** The most that each number may be, with what it says to a person. A watched one is only printed. */
export const LIMITS = {
  start: {
    most: 2.5,
    isWatched: true,
    says: "processor time of a later start, in multiples of a fixed piece of work",
  },
  enter: {
    most: 0.3,
    isWatched: true,
    says: "processor time from Enter to the request, in the same multiples",
  },
  memory: { most: 270, isWatched: true, says: "MB of memory of an open chat" },
  key: { most: 400, says: "bytes to the terminal for a typed letter" }, // the box stands on a ground of its own, so its row has colours; whole frames took 1,130
  answer: { most: 900, says: "bytes to the terminal for a row of an answer" },
  wakeups: {
    most: 2.5,
    isWatched: true,
    says: "wake-ups in a second of a chat that nobody touches",
  },
  requests: { most: 1, says: "requests to the model for a message" },
  stall: {
    most: 50,
    says: "ms at the longest in which a chat reads no key, from its launch to its first answer",
  }, // a time, so of five starts the middle one counts, for less on a slower machine, and the better one of two runs
  stallWithKey: {
    most: 50,
    says: "ms, the same in a shell that has a provider's key in it",
  }, // a key in the environment once made a start load most of the program before its first screen
  waited: { most: 1, says: "programs that a start waited for with the event loop held" }, // `stty`: the terminal has to stop writing what is typed at once
  json: { most: 1000, says: "KB of the largest JSON text that a start read or wrote in one piece" },
};

/** One line for each number, and the names of those that stop a change. A number that is missing always does: then nothing was measured. */
export function judge(measured, limits = LIMITS) {
  const lines = [];
  const over = [];
  for (const [name, { most, says, isWatched = false }] of Object.entries(limits)) {
    const value = measured[name];
    const isNumber = typeof value === "number" && value >= 0;
    const isFine = isNumber && value <= most;
    if (!isNumber || (!isFine && !isWatched)) over.push(name);
    lines.push(
      `${isFine ? "ok  " : isNumber && isWatched ? "HIGH" : "OVER"} ${name}: ${value ?? "not measured"} of at most ${most} (${says})`,
    );
  }
  return { lines, over };
}

/** The lower one of two runs: other work on the machine can only add. */
export function lower(first, second) {
  return Object.fromEntries(
    Object.entries(first).map(([name, one]) => [
      name,
      typeof one === "number" ? Math.min(one, second[name] ?? one) : (second[name] ?? one),
    ]),
  );
}

function measure() {
  const run = spawnSync("python3", [path.join(HERE, "measure-chat.py")], {
    encoding: "utf8",
    timeout: 300_000,
  });
  if (run.status !== 0)
    throw new Error(`the chat could not be measured: ${run.stderr || run.error || run.signal}`);
  return JSON.parse(run.stdout);
}

async function main() {
  const bundle = path.resolve(HERE, "../../packages/cli/dist-bundle");
  if (!existsSync(path.join(bundle, "omega-launch.cjs")))
    throw new Error(`no bundle in ${bundle}; run node packages/cli/scripts/bundle.mjs first`);
  const { count, broken } = await brokenParts(bundle);
  for (const [name, said] of broken)
    console.error(`${name} cannot be loaded alone: ${said.slice(0, 800)}`);
  console.log(`${count - broken.size} of ${count} parts of the bundle can be loaded alone`);
  if (broken.size > 0) process.exitCode = 1;
  if (process.platform !== "linux") {
    console.log("the chat is measured on Linux only");
    return;
  }
  let measured = measure();
  let result = judge(measured);
  if (result.over.length > 0) {
    measured = lower(measured, measure());
    result = judge(measured);
  }
  console.log(result.lines.join("\n"));
  if (result.over.includes("waited"))
    console.log(`  it waited for: ${(measured.waitedFor ?? []).join("; ")}`);
  if (result.over.length > 0) process.exitCode = 1;
}

if (
  process.argv[1] !== undefined &&
  path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)
)
  await main();
