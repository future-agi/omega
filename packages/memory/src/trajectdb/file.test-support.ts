/** For the tests of a memory in TrajectDB files: a look into every file of a folder, and processes that write to it. */
import { type ChildProcess, spawn } from "node:child_process";
import { createDecipheriv } from "node:crypto";
import { closeSync, openSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { withTrajectDbEngine } from "./engine.js";
import type { TrajectDbRow } from "./engine-worker.js";

export const TEST_KEY = Buffer.alloc(32, 7);
const START_BYTES = 26;

/**
 * Which files hold a text, looked for as somebody would who has the folder and the key: every file is opened, also the
 * temporary and the damaged ones. The sealed bytes themselves would never show it.
 */
export async function filesWith(folder: string, text: string, key = TEST_KEY): Promise<string[]> {
  const found: string[] = [];
  for (const name of readdirSync(folder).sort()) {
    const file = readFileSync(path.join(folder, name));
    const start = file.subarray(0, START_BYTES);
    let rows: TrajectDbRow[] = [];
    if (start.toString("latin1").startsWith("OMTEDGE1FULL")) {
      const fd = openSync(path.join(folder, name), "r");
      await withTrajectDbEngine(async (ask) => {
        if (!(await ask("read", { fd, key, start }))) return;
        for (let part = await ask("next"); part.length > 0; part = await ask("next"))
          rows.push(...part);
      }).finally(() => closeSync(fd));
    } else if (file.length > START_BYTES + 28) {
      const iv = file.subarray(START_BYTES, START_BYTES + 12);
      const decipher = createDecipheriv("aes-256-gcm", key, iv, { authTagLength: 16 });
      decipher.setAAD(start);
      decipher.setAuthTag(file.subarray(START_BYTES + 12, START_BYTES + 28));
      const plain = Buffer.concat([
        decipher.update(file.subarray(START_BYTES + 28)),
        decipher.final(),
      ]);
      rows = JSON.parse(plain.toString("utf8")) as TrajectDbRow[];
    }
    if (rows.some((row) => row.some((part) => part.includes(text)))) found.push(name);
  }
  return found;
}

/**
 * Loaded into a writer process before anything else, also into the engine's thread. It counts what is done to files, and
 * after step `STEP_AT` ("12", or "w2.1" in the second thread), or after the first one named `STEP_WHAT`, the process kills
 * or stops itself, as `STEP_SIGNAL` says. When it goes on, the next step named `STEP_THEN` kills it. With `STEP_FAIL`,
 * "link EPERM" for example, every call with that name fails with that code.
 */
const STEPS = `
const fs = require("node:fs"), threads = require("node:worker_threads");
const { isMainThread } = threads, at = process.env.STEP_AT;
let count = 0, started = 0;
const name = isMainThread ? "" : process.env.STEP_THREAD + ".";
if (isMainThread) {
  const { Worker } = threads;
  threads.Worker = class extends Worker {
    constructor(source, options) {
      const env = { ...process.env, STEP_THREAD: "w" + ++started };
      super("require(" + JSON.stringify(__filename) + ");" + source, { ...options, env });
    }
  };
}
const did = (what) => {
  count += 1;
  if (process.env.STEP_LOG) fs.appendFileSync(process.env.STEP_LOG, name + count + " " + what + "\\n");
  if (globalThis.stepped && process.env.STEP_THEN === what) process.kill(process.pid, "SIGKILL");
  const now = at === name + count || (process.env.STEP_WHAT === what && !globalThis.stepped);
  if (!now) return;
  globalThis.stepped = true;
  process.kill(process.pid, process.env.STEP_SIGNAL || "SIGKILL");
};
const ours = (...values) => values.some((value) => /\\d{12}$|\\.tmp$|damaged-/.test(String(value)));
const [fails, code] = (process.env.STEP_FAIL || "").split(" ");
const wrap = (object, key, counts) => {
  const real = object[key];
  object[key] = function (...input) {
    if (key === fails && counts(input)) return Promise.reject(Object.assign(new Error(code), { code }));
    const what = key === "open" && /\\.tmp$/.test(input[0]) ? "create" : key;
    if (what === "create") did("before create");
    const result = real.apply(this, input);
    const done = () => { if (counts(input)) did(what); };
    if (typeof result?.then !== "function") { done(); return result; }
    return result.then((value) => { done(); return value; });
  };
};
for (const key of ["open", "link", "rm", "rename"]) wrap(fs.promises, key, (input) => ours(...input));
fs.promises.open(__filename).then((handle) => {
  for (const key of ["writeFile", "sync"]) wrap(Object.getPrototypeOf(handle), key, () => true);
  return handle.close();
});
if (!isMainThread) wrap(fs, "writeSync", () => true);
require("node:module").syncBuiltinESMExports();
`;

const WRITER = `
import { existsSync, writeSync } from "node:fs";
await new Promise((resolve) => setTimeout(resolve, 20));
const [module, folder, ...plan] = process.argv.slice(2);
const { TrajectDbFile } = await import(module);
const say = (line) => writeSync(1, line + "\\n");
process.on("warning", (warning) => { if (warning.code === "OMEGA_MEMORY_FILE_DAMAGED") say("damaged"); });
const memory = await TrajectDbFile.open(folder, { key: "${TEST_KEY.toString("base64")}" });
for (const step of plan) {
  if (step.startsWith("?")) {
    while (!existsSync(step.slice(1))) await new Promise((resolve) => setTimeout(resolve, 20));
    continue;
  }
  try {
    if (step.startsWith("-")) await memory.erase(step === "-" ? [] : [step.slice(1)]);
    else await memory.put([[step, "text of " + step]]);
    say("ok " + step);
  } catch (error) { say("no " + step + " " + (error.code ?? error.message)); }
}
say("end");
`;

/** Writes the current source for processes to run, so that they never run an older `dist`. */
export function writerOf(
  scratch: string,
  { entry, script: program } = { entry: new URL("./file.ts", import.meta.url), script: WRITER },
): Writer {
  // esbuild is not a direct dependency; take the copy vite (vitest's bundler) resolves.
  const viteRequire = createRequire(createRequire(import.meta.url).resolve("vite"));
  const { buildSync } = viteRequire("esbuild") as typeof import("esbuild");
  const outfile = path.join(scratch, "file.mjs");
  buildSync({
    entryPoints: [fileURLToPath(entry)],
    outfile,
    bundle: true,
    platform: "node",
    format: "esm",
    logLevel: "silent",
  });
  const [steps, script] = [path.join(scratch, "steps.cjs"), path.join(scratch, "writer.mjs")];
  writeFileSync(steps, STEPS);
  writeFileSync(script, program);
  return (folder, plan, env = {}) => {
    const args = [script, pathToFileURL(outfile).href, folder, ...plan];
    const child = spawn(process.execPath, args, {
      env: { ...process.env, NODE_OPTIONS: `--require=${JSON.stringify(steps)}`, ...env },
      stdio: ["ignore", "pipe", "pipe"],
    });
    const run: WriterRun = {
      child,
      output: "",
      ended: new Promise((resolve) => child.on("close", () => resolve())),
    };
    for (const stream of [child.stdout, child.stderr])
      stream.on("data", (data) => {
        run.output += String(data);
      });
    return run;
  };
}

export interface WriterRun {
  readonly child: ChildProcess;
  output: string;
  readonly ended: Promise<void>;
}

/** Starts a process that does `plan`: "a" saves the row a, "-a" removes it, "-" only writes a new full file, "?f" waits for the file f. */
export type Writer = (
  folder: string,
  plan: readonly string[],
  env?: Readonly<Record<string, string>>,
) => WriterRun;
