// The Project structure page, end to end the way a new user runs it: `omega init greeter` in a directory outside the
// checkout, `pnpm install` there, then `omega dev`. Studio loads every entry of the scaffold (no refusal of the
// project's @omega/core). Slow: it installs the scaffold's dependencies from the registry and starts Studio. It
// skips when pnpm is not on PATH.
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { lstatSync, rmSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { CLI, freshDir, omega } from "./omega-cli.ts";

const pnpm = spawnSync("pnpm", ["--version"], { encoding: "utf8" });
const noPnpm = pnpm.status !== 0 ? "pnpm is not on PATH" : false;

/** Start `omega dev` in `cwd` and resolve with what it printed once it lists its entries or refuses (or after 90 s). */
function devOutput(cwd: string, home: string): Promise<string> {
  const env: Record<string, string> = {};
  // NODE_OPTIONS is dropped too: the test runner's --import preloads (tsx) would reach Studio's worker, which refuses them (STARTUP_PRELOAD_FORBIDDEN).
  // The CLI is built JavaScript and needs no preload; a new user's shell has none.
  for (const [key, value] of Object.entries(process.env)) if (value !== undefined && !/^OMEGA_(?!STORE_KEY$)|_API_KEY$|^NODE_OPTIONS$/.test(key)) env[key] = value;
  Object.assign(env, { HOME: home, OMEGA_NO_UPDATE_CHECK: "1", OMEGA_FI_TRACING: "off", BROWSER: "none", NO_COLOR: "1" });
  const port = String(43_000 + (process.pid % 2_000));
  const child = spawn(process.execPath, [CLI, "dev", "--no-open", "--port", port], { cwd, env, stdio: ["ignore", "pipe", "pipe"] });
  let output = "";
  return new Promise((resolve) => {
    const done = () => { clearTimeout(timer); child.kill("SIGTERM"); resolve(output); };
    const timer = setTimeout(done, 90_000);
    const read = (chunk: Buffer) => {
      output += chunk.toString("utf8");
      if (/Entries: .*ready\)|refused/i.test(output)) done();
    };
    child.stdout.on("data", read);
    child.stderr.on("data", read);
    child.on("exit", () => { clearTimeout(timer); resolve(output); });
  });
}

test("omega init, pnpm install and omega dev outside the checkout: Studio loads every entry", { skip: noPnpm, timeout: 300_000 }, async (t) => {
  const home = freshDir("omega-get-started-dev-");
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const init = omega(["init", "greeter"], { cwd: home });
  assert.equal(init.status, 0, init.stderr);
  const project = join(home, "greeter");
  // pnpm keeps the user's own HOME (its store and version); corepack keeps its last known good pnpm. A runner's own npm_config_frozen_lockfile (a CI VM's, not a new user's shell) beats the scaffold's .npmrc frozen-lockfile=false, and a project with no lockfile then fails.
  const install = spawnSync("pnpm", ["install"], {
    cwd: project, encoding: "utf8", timeout: 240_000, env: { ...Object.fromEntries(Object.entries(process.env).filter(([key]) => key.toLowerCase() !== "npm_config_frozen_lockfile")), COREPACK_DEFAULT_TO_LATEST: "0" }
  });
  assert.equal(install.status, 0, `${install.stdout}\n${install.stderr}`);
  assert.ok(lstatSync(join(project, "node_modules", "@omega", "core")).isSymbolicLink());
  const output = await devOutput(project, home);
  assert.doesNotMatch(output, /refused/i, output);
  const entries = /Entries: .*\((\d+) of (\d+) ready\)/.exec(output);
  assert.ok(entries !== null, output);
  assert.equal(entries[1], entries[2], output);
});
