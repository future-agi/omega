/**
 * How `omega hub` starts entry code: the checkout's paths (the runner preload, tsx), the argv each run
 * uses, and a spawn that captures stdout and stderr interleaved by arrival, with a timeout.
 *
 * Every test and every recording runs as
 *   node --import <tsx> --import <checkout>/scripts/hub/preload.mjs [--test] <file>
 * The preload installs the repository's sign-in guard unchanged and the network guard; a keyless
 * `omega hub run` loads it too. A live run loads scripts/hub/live-preload.mjs: the same sign-in guard
 * and workspace resolution, without the network guard, because it reaches the vendor on purpose.
 */
import { spawn } from "node:child_process";
import { existsSync, realpathSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { checkoutNodeCommand, omegaCheckoutRoot, resolveProjectDependency } from "@omega/studio";

export interface HubCheckout {
  /** The repository root: holds packages/hub, scripts/hub and the default hub/ folder. */
  readonly repoRoot: string;
  /** The folder of entries (`<repoRoot>/hub`, or OMEGA_HUB_DIR). */
  readonly hubDir: string;
  readonly preload: string;
  /** The live-run preload: the sign-in guard and workspace resolution, no network guard. */
  readonly livePreload: string;
  /** tsx's loader as a file URL, so `--import` works from any working directory. */
  readonly tsx: string;
}

/**
 * The Omega checkout this CLI is built in, or undefined for a built or installed omega: a positive signal
 * from omega's own package (module-scope.ts), never a fixed number of levels up, which from an installed
 * copy lands in the user's own directories.
 */
export function defaultRepoRoot(): string | undefined {
  return omegaCheckoutRoot(import.meta.url);
}

/**
 * The checkout and its runner files, or an error message. `OMEGA_HUB_DIR` names another folder of
 * entries; the runner files still come from this checkout.
 */
export function findCheckout(env: NodeJS.ProcessEnv, repoRoot: string | undefined = defaultRepoRoot()): HubCheckout | { error: string } {
  const preload = repoRoot === undefined ? undefined : path.join(repoRoot, "scripts", "hub", "preload.mjs");
  const livePreload = repoRoot === undefined ? undefined : path.join(repoRoot, "scripts", "hub", "live-preload.mjs");
  if (repoRoot === undefined || preload === undefined || livePreload === undefined || !existsSync(preload) || !existsSync(livePreload)) {
    return { error: "The Hub runner files scripts/hub/preload.mjs and scripts/hub/live-preload.mjs are not available in this CLI's checkout." };
  }
  const tsxFile = resolveProjectDependency(path.join(repoRoot, "package.json"), "tsx");
  if (tsxFile === undefined) {
    return { error: "tsx is not installed in the checkout; run pnpm install at its root." };
  }
  const tsx = pathToFileURL(tsxFile).href;
  const hubDir = env.OMEGA_HUB_DIR ? path.resolve(env.OMEGA_HUB_DIR) : path.join(repoRoot, "hub");
  return { repoRoot, hubDir, preload, livePreload, tsx };
}

/** Command-specific checkout refusal without implying registry reads or copies need a checkout. */
export function checkoutRequired(sub: string, detail: string): string {
  return `omega hub ${sub}: this form requires an Omega checkout. ${detail}\nRegistry forms without a checkout: omega hub list; omega hub search <words>; omega hub show hub:<publisher>/<name>; omega hub add hub:<publisher>/<name>; omega hub new <id> --from hub:<publisher>/<name>.\n`;
}

/** "keyless": sign-in guard + network guard; "live": sign-in guard only (the vendor is reached on purpose). */
export type GuardMode = "keyless" | "live";

/**
 * The argv of a run: `node` becomes this Node, `--import tsx` points at the checkout's tsx, and the
 * runner preload (for live runs, the live preload) is imported first.
 */
export function runnerArgv(argv: readonly string[], checkout: HubCheckout, guard: GuardMode, extra: readonly string[] = []): string[] {
  const rest: string[] = [];
  for (let index = 1; index < argv.length; index += 1) {
    const arg = argv[index] ?? "";
    if ((arg === "--import" || arg === "--loader") && argv[index + 1] === "tsx") {
      rest.push("--import", checkout.tsx);
      index += 1;
    } else if (arg === "--import=tsx") rest.push(`--import=${checkout.tsx}`);
    else rest.push(arg);
  }
  const hook = pathToFileURL(guard === "keyless" ? checkout.preload : checkout.livePreload).href;
  return ["--import", hook, ...rest, ...extra];
}

/** The argv of an entry's test: `node --import <tsx> --import <preload> --test <file>`. */
export function testArgv(testFile: string, checkout: HubCheckout): string[] {
  return ["--import", checkout.tsx, "--import", pathToFileURL(checkout.preload).href, "--test", "--test-reporter=tap", testFile];
}

const SECRET_NAME = /(_API_KEY|_TOKEN|_SECRET|_SECRET_KEY|_PASSWORD)$|^AWS_/;
const SECRET_EXACT = new Set(["OMEGA_VERTEX_CREDS", "GOOGLE_APPLICATION_CREDENTIALS"]);

/** Add `--import <preload>` to NODE_OPTIONS, so every Node child inherits workspace resolution and the guards. */
export function withPreload(env: NodeJS.ProcessEnv, preload: string): NodeJS.ProcessEnv {
  const flag = `--import ${pathToFileURL(preload).href}`;
  const current = env.NODE_OPTIONS ?? "";
  return current.includes(flag) ? env : { ...env, NODE_OPTIONS: `${current} ${flag}`.trim() };
}

/**
 * The environment of a keyless child: no live-model switch, so the scripted model always plays, and no
 * secrets (the manifest's key names, *_API_KEY, *_TOKEN, cloud credentials), so entry code cannot read
 * your keys. With a checkout, NODE_OPTIONS carries the keyless preload, so Node children of the entry
 * also resolve `@omega/*` and sit behind the same network guard.
 */
export function keylessEnv(env: NodeJS.ProcessEnv, extra: Record<string, string> = {}, checkout?: HubCheckout, keyNames: readonly string[] = []): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = { ...env, ...extra };
  delete out.OMEGA_LIVE_MODEL;
  delete out.OMEGA_LIVE_VERTEX;
  delete out.NODE_TEST_CONTEXT;
  for (const name of Object.keys(out)) {
    if (SECRET_EXACT.has(name) || regExpTest(SECRET_NAME, name) || keyNames.includes(name)) delete out[name];
  }
  return checkout ? withPreload(out, checkout.preload) : out;
}

export interface CapturedRun {
  readonly code: number | null;
  readonly signal: NodeJS.Signals | null;
  readonly timedOut: boolean;
  /** Output chunks in arrival order, `at` in seconds since the start. */
  readonly chunks: readonly { readonly at: number; readonly text: string }[];
  readonly output: string;
}

/** Spawn `node <args>` in `cwd`, capturing stdout and stderr interleaved, killed after `timeoutMs`. */
export function spawnCapture(args: readonly string[], options: { cwd: string; env: NodeJS.ProcessEnv; timeoutMs: number }): Promise<CapturedRun> {
  return new Promise((resolve) => {
    const started = process.hrtime.bigint();
    const chunks: { at: number; text: string }[] = [];
    let child: ReturnType<typeof spawn>;
    try {
      const node = checkoutNodeCommand(import.meta.url, args);
      child = spawn(node.command, [...node.args], { cwd: options.cwd, env: options.env, stdio: ["ignore", "pipe", "pipe"] });
    } catch (error) {
      resolve({ code: 1, signal: null, timedOut: false, chunks: [{ at: 0, text: `${error instanceof Error ? error.message : String(error)}\n` }], output: `${error instanceof Error ? error.message : String(error)}\n` });
      return;
    }
    const take = (data: Buffer) => chunks.push({ at: Number(process.hrtime.bigint() - started) / 1e9, text: data.toString("utf8") });
    child.stdout?.on("data", take);
    child.stderr?.on("data", take);
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill("SIGKILL");
    }, options.timeoutMs);
    const finish = (code: number | null, signal: NodeJS.Signals | null) => {
      clearTimeout(timer);
      resolve({ code, signal, timedOut, chunks, output: chunks.map((chunk) => chunk.text).join("") });
    };
    child.on("error", (error) => {
      chunks.push({ at: 0, text: `${maskCaughtErrorText(error, error.message)}\n` });
      finish(1, null);
    });
    child.on("close", finish);
  });
}

/** Spawn `node <args>` with the terminal attached; resolves to the exit code. */
export function spawnAttached(args: readonly string[], options: { cwd: string; env: NodeJS.ProcessEnv }): Promise<number> {
  return new Promise((resolve) => {
    let child: ReturnType<typeof spawn>;
    try {
      const node = checkoutNodeCommand(import.meta.url, args);
      child = spawn(node.command, [...node.args], { cwd: options.cwd, env: options.env, stdio: "inherit" });
    } catch (error) {
      process.stderr.write(`${maskCaughtErrorText(error, error instanceof Error ? error.message : String(error))}\n`);
      resolve(1);
      return;
    }
    child.on("error", () => resolve(1));
    child.on("close", (code) => resolve(code ?? 1));
  });
}

const real = (value: string) => {
  try {
    return realpathSync(value);
  } catch {
    return value;
  }
};

/** The scrub options for a recording made in `dirs`: those paths, the temp dir and home, both as given and resolved. */
export function scrubOptions(dirs: readonly string[], env: NodeJS.ProcessEnv): { entryDirs: string[]; tmpDirs: string[]; home?: string } {
  const tmp = os.tmpdir();
  const home = env.HOME ?? os.homedir();
  return {
    entryDirs: [...new Set(dirs.flatMap((dir) => [dir, real(dir)]))],
    tmpDirs: [...new Set([tmp, real(tmp)])],
    ...(home ? { home } : {})
  };
}

// Imported last (imports are hoisted) so the line numbers above are unchanged.
import { maskCaughtErrorText } from "../environment-variable-name.js";

// Imported last (imports are hoisted) so the line numbers above are unchanged.
import { regExpTest } from "../own-fields.js";
