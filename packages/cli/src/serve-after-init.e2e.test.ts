// After `omega init`'s own printed next steps, `omega serve` answers (ready bar S4), on the CLI as a user installs it:
// `pnpm pack:cli --no-build` (this checkout's built dist, bundled and packed), `npm install -g --prefix` into a fresh
// folder and HOME, offline. Two paths:
//   (i)  the installed `omega init demo`, then each printed step, in order, up to its `omega serve`;
//   (ii) the checkout's `node packages/cli/dist/index.js init demo`, its printed `pnpm install` (offline, from this
//        checkout's own pnpm store), then the INSTALLED `omega serve`. The installed omega does not load the project's
//        @omega/core (a link into this checkout): it refuses with SERVE_PROJECT_CORE_MISMATCH, and the command in its
//        `next` field serves the project.
// Each path ends with a Ready block whose health line answers 200. Steps that need a terminal (`omega chat`, `omega dev`)
// or Docker (`omega deploy --local-docker`, `pnpm start`) are not run; `--sandbox none` keeps Docker out of the steps, and
// `--port 0` is added to each serve so parallel runs do not share a port. No model call: the projects use the echo model.
import { spawn, spawnSync, type SpawnSyncReturns } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

const CHECKOUT = realpathSync(fileURLToPath(new URL("../../..", import.meta.url)));
const CHECKOUT_CLI = path.join(CHECKOUT, "packages", "cli", "dist", "index.js");
const NODE_BIN = path.dirname(process.execPath);
let work: string;
let prefix: string;
let home: string;

/** The pnpm the runner reached (npm_execpath under `pnpm test`), else the one on PATH. */
function pnpmCommand(): readonly string[] {
  const execpath = process.env.npm_execpath;
  return execpath !== undefined && /pnpm\.c?js$/u.test(execpath) ? [process.execPath, execpath] : ["pnpm"];
}

/** The store this checkout's own install used (node_modules/.modules.yaml). */
function checkoutStore(): string {
  const store = /^storeDir: (.+)$/mu.exec(readFileSync(path.join(CHECKOUT, "node_modules", ".modules.yaml"), "utf8"))?.[1]?.trim();
  if (store === undefined) throw new Error("this checkout's node_modules/.modules.yaml names no pnpm store");
  return store.replace(/^['"]|['"]$/gu, "");
}

function env(): NodeJS.ProcessEnv {
  return {
    PATH: [path.join(prefix, "bin"), NODE_BIN, "/usr/local/bin", "/usr/bin", "/bin"].join(path.delimiter), HOME: home,
    npm_config_update_notifier: "false", npm_config_manage_package_manager_versions: "false", NO_COLOR: "1", OMEGA_NO_UPDATE_CHECK: "1"
  };
}

function run(command: string, args: readonly string[], cwd: string, timeout = 300_000): SpawnSyncReturns<string> {
  return spawnSync(command, [...args], { cwd, env: env(), encoding: "utf8", timeout });
}

function ok(result: SpawnSyncReturns<string>, what: string): string {
  expect(result.status, `${what}\n${result.stdout}\n${result.stderr}`).toBe(0);
  return result.stdout;
}

/** init's printed Next steps: each indented line under `Next:`, without its note (two or more spaces, then words). */
function nextSteps(stdout: string): string[] {
  const lines = stdout.split("\n");
  const steps: string[] = [];
  for (const line of lines.slice(lines.indexOf("Next:") + 1)) {
    if (!line.startsWith("  ")) break;
    steps.push(line.trim().split(/ {2,}/u)[0]!);
  }
  return steps;
}

/** A shell word, as POSIX sh reads it back: the printed `cd '<dir>'`. */
function unquote(word: string): string {
  return word.startsWith("'") ? word.slice(1, -1).split("'\\''").join("'") : word;
}

interface Served { readonly ready: string[]; readonly health: number; readonly output: string }

/** Starts `command` in bash (the user's shell, so a printed line runs as printed), waits for the Ready block, checks /health, stops it. */
async function serveUntilReady(command: string, cwd: string): Promise<Served> {
  const child = spawn("bash", ["-c", `exec ${command}`], { cwd, env: env(), stdio: ["ignore", "pipe", "pipe"] });
  let output = "";
  child.stdout.on("data", (chunk: Buffer) => { output += chunk.toString("utf8"); });
  child.stderr.on("data", (chunk: Buffer) => { output += chunk.toString("utf8"); });
  const exited = new Promise<number | null>((resolve) => child.on("exit", (code) => resolve(code)));
  let done = false;
  void exited.then(() => { done = true; });
  try {
    for (let attempt = 0; attempt < 1200 && !done && !/\n {2}Try {5}.*\n/u.test(output); attempt += 1) await new Promise((resolve) => setTimeout(resolve, 100));
    const lines = output.split("\n");
    const at = lines.findIndex((line) => line.startsWith("Ready: omega serve answers on "));
    const ready = at < 0 ? [] : lines.slice(at, at + 5);
    const url = /^ {2}Try {5}curl -fsS (\S+)$/u.exec(ready[4] ?? "")?.[1];
    const health = url === undefined ? 0 : (await fetch(url).catch(() => undefined))?.status ?? 0;
    return { ready, health, output };
  } finally {
    if (!done) { child.kill("SIGTERM"); await exited; }
  }
}

beforeAll(() => {
  work = realpathSync(mkdtempSync(path.join(tmpdir(), "omega-serve-after-init-")));
  prefix = path.join(work, "prefix");
  home = path.join(work, "home");
  mkdirSync(home, { recursive: true });
  const out = path.join(work, "pack");
  ok(run(process.execPath, [path.join(CHECKOUT, "scripts", "pack-cli.mjs"), "--no-build", "--out", out], CHECKOUT, 600_000), "pnpm pack:cli --no-build");
  const tarball = readdirSync(out).find((name) => name.endsWith(".tgz"));
  expect(tarball, "pack:cli wrote a tarball").toBeDefined();
  ok(run("npm", ["install", "-g", "--offline", "--no-audit", "--no-fund", "--prefix", prefix, path.join(out, tarball!)], work, 300_000), "npm install -g the packed CLI");
  expect(existsSync(path.join(prefix, "bin", "omega"))).toBe(true);
}, 900_000);

afterAll(() => { if (work !== undefined) rmSync(work, { recursive: true, force: true }); });

describe("omega serve after omega init's printed steps, on the packed and installed CLI", () => {
  it("(i) installed omega init, its printed steps, then omega serve: Ready block, and /health answers 200", { timeout: 600_000 }, async () => {
    const start = path.join(work, "i");
    mkdirSync(start, { recursive: true });
    const init = ok(run(path.join(prefix, "bin", "omega"), ["init", "demo", "--sandbox", "none"], start), "installed omega init demo");
    let cwd = start;
    const steps = nextSteps(init);
    expect(steps).toEqual(expect.arrayContaining(["npm install", "omega dev"]));
    for (const step of steps) {
      if (step.startsWith("cd ")) { cwd = unquote(step.slice(3)); continue; }
      // Studio stays up until it is stopped; what the steps around it leave behind is what omega serve needs.
      // The dependencies come from the registry, where a version that is not released yet is missing. omega serve needs none.
      if (step === "npm install" || step === "omega dev" || step === "omega chat" || step.startsWith("omega deploy") || step.startsWith("docker ")) continue;
      ok(run("bash", ["-c", step], cwd), step);
    }
    const served = await serveUntilReady("omega serve --token-file .omega/serve/token --create-token-file --port 0", cwd);
    expect(served.ready[0], served.output).toMatch(/^Ready: omega serve answers on http:\/\/127\.0\.0\.1:\d+$/u);
    expect(served.ready[3]).toBe("  Agents  workflow, agent");
    expect(served.health).toBe(200);
  });

  it("(ii) checkout omega init and its printed pnpm install: the installed serve refuses with SERVE_PROJECT_CORE_MISMATCH, and its next command serves the project", { timeout: 600_000 }, async () => {
    const start = path.join(work, "ii");
    mkdirSync(start, { recursive: true });
    const init = ok(run(process.execPath, [CHECKOUT_CLI, "init", "demo", "--sandbox", "none"], start), "checkout omega init demo");
    // init says which omega serves a project that links this checkout.
    expect(init).toContain("only that checkout's omega serves it");
    let cwd = start;
    const steps = nextSteps(init);
    expect(steps).toContain("pnpm install");
    for (const step of steps) {
      if (step.startsWith("cd ")) { cwd = unquote(step.slice(3)); continue; }
      if (step !== "pnpm install") continue;
      const [command, ...prefixArgs] = pnpmCommand();
      ok(spawnSync(command!, [...prefixArgs, "install", "--offline", "--store-dir", checkoutStore()], { cwd, env: { ...env(), CI: "1" }, encoding: "utf8", timeout: 300_000 }), "pnpm install");
    }
    expect(existsSync(path.join(cwd, "node_modules", "@omega", "core", "package.json"))).toBe(true);
    const refused = run("bash", ["-c", "omega serve --token-file .omega/serve/token --create-token-file --port 0"], cwd, 120_000);
    expect(refused.status, `${refused.stdout}\n${refused.stderr}`).toBe(1);
    expect(refused.stderr).toContain("omega serve refused this project: SERVE_PROJECT_CORE_MISMATCH (setup)");
    const cause = /^ {2}cause {2}(.+)$/mu.exec(refused.stderr)?.[1];
    const next = /^ {2}next {3}(.+)$/mu.exec(refused.stderr)?.[1];
    expect(cause, refused.stderr).toBeDefined();
    expect(cause).not.toContain(CHECKOUT);
    expect(next).toBe(`node ${CHECKOUT_CLI} serve --token-file .omega/serve/token --create-token-file --port 0`);
    const served = await serveUntilReady(next!, cwd);
    expect(served.ready[0], served.output).toMatch(/^Ready: omega serve answers on http:\/\/127\.0\.0\.1:\d+$/u);
    expect(served.health).toBe(200);
  });
});
