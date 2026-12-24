/** A second program at work in a memory file: beside this one, or killed at each step it takes on the disk. */
import { spawn } from "node:child_process";
import { cpSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

/** What `source` exports (its paths are read from the folder of this package), as one module that a program of its own can load. */
function built(dir: string, source: string): string {
  const outfile = join(dir, "built", "memory.mjs");
  const vitest = createRequire(import.meta.url).resolve("vitest");
  const { buildSync } = createRequire(createRequire(vitest).resolve("vite"))(
    "esbuild",
  ) as typeof import("esbuild");
  buildSync({
    stdin: { contents: source, resolveDir: fileURLToPath(new URL("..", import.meta.url)) },
    outfile,
    bundle: true,
    platform: "node",
    format: "esm",
    logLevel: "silent",
    packages: "external",
  });
  return pathToFileURL(outfile).href;
}

/** Run `work` in a program of its own, and kill it at step `dieAt` (0: never). Answers how many steps it took, or undefined when it was killed. */
function program(
  module: string,
  file: string,
  work: string,
  given: unknown,
  dieAt: number,
): Promise<number | undefined> {
  const script = `
    import fs from "node:fs"; import { syncBuiltinESMExports } from "node:module";
    const [url, file, text, dieAt] = process.argv.slice(1); let calls = 0, armed = false;
    const step = () => { if (armed && (calls += 1) === Number(dieAt)) process.kill(process.pid, "SIGKILL"); };
    for (const from of [fs, fs.promises]) for (const name of ["open", "openSync", "rename", "renameSync", "link", "linkSync", "unlink", "unlinkSync", "rm", "rmSync", "symlink", "symlinkSync", "write", "writeSync", "writeFile", "writeFileSync", "fsync", "fsyncSync", "mkdir", "mkdirSync", "rmdir", "rmdirSync"]) {
      const real = from[name]; if (typeof real === "function") from[name] = function (...args) { step(); return real.apply(this, args); }; }
    syncBuiltinESMExports();
    const memory = await import(url), store = new memory.FileMemoryStore(file), given = JSON.parse(text); armed = true;
    ${work}
    armed = false; fs.writeSync(1, String(calls));`;
  return new Promise((resolve, reject) => {
    const args = [module, file, JSON.stringify(given), String(dieAt)];
    const run = spawn(process.execPath, ["--input-type=module", "-e", script, ...args]);
    let out = "";
    let err = "";
    run.stdout.on("data", (part) => (out += part));
    run.stderr.on("data", (part) => (err += part));
    run.on("close", (code, signal) => {
      if (code !== 0 && signal !== "SIGKILL") return reject(new Error(err.slice(0, 600)));
      resolve(signal === "SIGKILL" ? undefined : Number(out));
    });
  });
}

/**
 * Run `work` in another program, on the memory file `file`. `work` is JavaScript that has `memory` (what `source` exports), `store` (the `FileMemoryStore`
 * of the file) and `given`.
 */
export async function inAnotherProgram(
  dir: string,
  source: string,
  file: string,
  work: string,
  given: unknown,
): Promise<void> {
  await program(built(dir, source), file, work, given, 0);
}

/**
 * Run `work` (see {@link inAnotherProgram}) on a copy of the folder `dir/start`, once for every step (a call that opens or changes a file) it takes, and
 * kill it at that step. Answers what `look` finds in the file each kill left, and in the file of the run that was not killed.
 */
export async function killedAtEachStep<T>(
  dir: string,
  source: string,
  work: string,
  given: unknown,
  look: (file: string) => Promise<T>,
): Promise<{ readonly killed: T[]; readonly whole: T }> {
  const module = built(dir, source);
  const run = async (dieAt: number) => {
    const place = join(dir, `killed-${dieAt}`);
    const file = join(place, "memory.json");
    cpSync(join(dir, "start"), place, { recursive: true });
    const steps = await program(module, file, work, given, dieAt);
    return { steps, found: await look(file) };
  };
  const { steps = 0, found: whole } = await run(0);
  const killed: T[] = [];
  const at = Array.from({ length: steps }, (_, step) => step + 1);
  while (at.length > 0)
    for (const one of await Promise.all(at.splice(0, 4).map(run)))
      if (one.steps === undefined) killed.push(one.found);
  return { killed, whole };
}
