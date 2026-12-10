// B1-NPMRC-PRELOAD and C-CLI-STARTUP (ledger L04 worker-only no-preload; fi-security L04 REDs). The actual omega dev
// CLI is launched the way users launch it: `npm run` with a project .npmrc `node-options` preload, and directly with
// NODE_OPTIONS, each with --require and --import. Expected: a typed option-naming refusal, a non-zero exit before the
// server or any worker starts, no worker-side marker, and the CLI-side marker PRESENT (the launcher-injected preload
// runs in the CLI before Studio can refuse it: disclosed, asserted, never hidden). Output is reduced to booleans; it is
// never echoed (the served page link carries a key). L06 exception to the old CLI-wide L04b expectation: the CLI's
// own execArgv preload is not inherited. That case must serve a REAL entry with empty worker execArgv, still show
// the CLI-side marker, and never show a worker-side preload. NODE_OPTIONS refusals above remain unchanged.
// Requires the built workspace CLI and npm on PATH (E2B).
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { spawnChild } from "../../e2e/run-child.js";

const repo = fileURLToPath(new URL("../../../../", import.meta.url));
const omegaBin = path.join(repo, "packages", "cli", "bin", "omega.mjs");
const cliDist = path.join(repo, "packages", "cli", "dist", "index.js");
/** The start listing's link line (RC walk 7 R5 dropped "Omega Studio listening at"): printed once the server serves. */
const SERVED = /^Open http:\/\/127\.0\.0\.1:\d+\/(?:#t=|$)/mu;
const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

interface Launch {
  readonly exitCode: number | null;
  readonly served: boolean;
  readonly refusedFor: (option: string) => boolean;
}
interface Fixture {
  readonly root: string;
  readonly project: string;
  readonly marker: string;
  readonly workerReport: string;
  readonly cjs: string;
  readonly mjsUrl: string;
}

function fixture(): Fixture {
  const root = realpathSync(mkdtempSync(path.join(tmpdir(), "omega-cg-npm-")));
  roots.push(root);
  const project = path.join(root, "project");
  const marker = path.join(root, "role-marker.txt");
  const workerReport = path.join(project, "worker-startup.json");
  mkdirSync(project, { recursive: true });
  writeFileSync(path.join(project, "omega.studio.json"), JSON.stringify({ entries: [{ id: "main", kind: "workflow", module: "./entry.mjs", export: "workflow" }] }));
  writeFileSync(path.join(project, "entry.mjs"), `import { writeFileSync } from "node:fs";
writeFileSync(${JSON.stringify(workerReport)}, JSON.stringify({ pid: process.pid, execArgv: process.execArgv,
  nodeOptions: process.env.NODE_OPTIONS ?? "", bootstrapInArgv: process.argv.some((arg) => arg.startsWith("--omega-studio-bootstrap=")) }));
export const workflow = { id: "main", name: "Main", nodes: [{ id: "input", kind: "input" }], edges: [] };
`);
  writeFileSync(path.join(project, "package.json"), JSON.stringify({
    name: "caller-guard-npm-launch", private: true, scripts: { dev: `node ${JSON.stringify(omegaBin)} dev --project . --port 0 --no-open` }
  }));
  // Distinct CLI/worker roles by the script each process was started with; values never recorded.
  const role = "const script = require(\"node:path\").basename(process.argv[1] || \"\"); const role = /worker/i.test(script) ? \"worker\" : \"cli\";\n" +
    "require(\"node:fs\").appendFileSync(process.env.CALLER_GUARD_MARKER, role + \":\" + process.pid + \":\" + script + \"\\n\");\n";
  const cjs = path.join(root, "role-marker.cjs");
  writeFileSync(cjs, role);
  const mjs = path.join(root, "role-marker.mjs");
  writeFileSync(mjs, `import { createRequire } from "node:module";\nconst require = createRequire(import.meta.url);\n${role}`);
  return { root, project, marker, workerReport, cjs, mjsUrl: pathToFileURL(mjs).href };
}
function baseEnv(f: Fixture, extra: Readonly<Record<string, string>> = {}): NodeJS.ProcessEnv {
  return {
    PATH: process.env.PATH ?? "", HOME: f.root, USERPROFILE: f.root, TMPDIR: f.root, OMEGA_HOME: f.root, XDG_CONFIG_HOME: f.root,
    OMEGA_FI_TRACING: "off", OMEGA_TRACE_EXPORT_MODE: "off", CALLER_GUARD_MARKER: f.marker,
    npm_config_userconfig: path.join(f.root, "npmrc-user"), npm_config_cache: path.join(f.root, "npm-cache"), npm_config_update_notifier: "false", ...extra
  };
}
function roles(marker: string): { readonly cli: number; readonly worker: number } {
  const lines = existsSync(marker) ? readFileSync(marker, "utf8").split("\n").filter((line) => line !== "") : [];
  return { cli: lines.filter((line) => line.startsWith("cli:")).length, worker: lines.filter((line) => line.startsWith("worker:")).length };
}
/** Runs until exit, or until the server says it is listening (then stops it), or the bound. Output stays in memory. */
function launch(command: string, args: readonly string[], cwd: string, env: NodeJS.ProcessEnv, boundMs: number = 60_000): Promise<Launch> {
  return new Promise((resolve) => {
    const child = spawn(command, [...args], { cwd, env, stdio: ["ignore", "pipe", "pipe"], detached: process.platform !== "win32" });
    let output = "";
    let served = false;
    const stop = (): void => { try { process.kill(process.platform === "win32" ? child.pid! : -child.pid!, "SIGTERM"); } catch { /* gone */ } };
    const timer = setTimeout(stop, boundMs);
    const collect = (chunk: Buffer): void => {
      output += chunk.toString("utf8");
      if (!served && SERVED.test(output)) { served = true; stop(); }
    };
    child.stdout?.on("data", collect);
    child.stderr?.on("data", collect);
    child.once("close", (code) => {
      clearTimeout(timer);
      const text = output;
      resolve({
        exitCode: code, served,
        refusedFor: (option) => text.includes("STARTUP_PRELOAD_FORBIDDEN") && text.includes(option)
      });
    });
  });
}
async function requirePrerequisites(): Promise<void> {
  expect(existsSync(cliDist), "build the workspace (packages/cli/dist) before the npm launch controls").toBe(true);
  expect((await spawnChild("npm", ["--version"], { encoding: "utf8" })).status, "npm must be on PATH for the npm launch controls").toBe(0);
}
function expectRefusedBeforeServerWithCliMarker(result: Launch, marker: string, option: string): void {
  expect(result.served, "no server may start").toBe(false);
  expect(result.exitCode === 0 || result.exitCode === null, "a refusal exits non-zero").toBe(false);
  expect(result.refusedFor(option), `a typed refusal naming ${option}`).toBe(true);
  const seen = roles(marker);
  expect(seen.worker, "worker-side marker absent: no worker evaluated the preload").toBe(0);
  expect(seen.cli, "CLI-side marker PRESENT: the launcher-injected preload ran in the CLI first (disclosed)").toBeGreaterThan(0);
}

describe("B1-NPMRC-PRELOAD / C-CLI-STARTUP: a launcher preload never reaches the protected worker", () => {
  it("B1-NPMRC-PRELOAD npm run with an npmrc node-options --require preload: typed refusal, no worker, CLI marker disclosed", async () => {
    await requirePrerequisites();
    const f = fixture();
    writeFileSync(path.join(f.project, ".npmrc"), `node-options=--require ${f.cjs}\n`);
    expectRefusedBeforeServerWithCliMarker(await launch("npm", ["run", "--silent", "dev"], f.project, baseEnv(f)), f.marker, "--require");
  }, 90_000);

  it("B1-NPMRC-PRELOAD npm run with an npmrc node-options --import preload: typed refusal, no worker, CLI marker disclosed", async () => {
    await requirePrerequisites();
    const f = fixture();
    writeFileSync(path.join(f.project, ".npmrc"), `node-options=--import=${f.mjsUrl}\n`);
    expectRefusedBeforeServerWithCliMarker(await launch("npm", ["run", "--silent", "dev"], f.project, baseEnv(f)), f.marker, "--import");
  }, 90_000);

  it("C-CLI-STARTUP a direct NODE_OPTIONS --require preload: typed refusal before server or worker, CLI marker disclosed", async () => {
    await requirePrerequisites();
    const f = fixture();
    const result = await launch(process.execPath, [omegaBin, "dev", "--project", ".", "--port", "0", "--no-open"], f.project, baseEnv(f, { NODE_OPTIONS: `--require "${f.cjs}"` }));
    expectRefusedBeforeServerWithCliMarker(result, f.marker, "--require");
  }, 90_000);

  it("C-CLI-STARTUP a direct NODE_OPTIONS --import preload: typed refusal before server or worker, CLI marker disclosed", async () => {
    await requirePrerequisites();
    const f = fixture();
    const result = await launch(process.execPath, [omegaBin, "dev", "--project", ".", "--port", "0", "--no-open"], f.project, baseEnv(f, { NODE_OPTIONS: `--import=${f.mjsUrl}` }));
    expectRefusedBeforeServerWithCliMarker(result, f.marker, "--import");
  }, 90_000);

  it("C-CLI-STARTUP the CLI's own execArgv preload stays in the CLI; the protected worker serves with no inherited execArgv (L06)", async () => {
    await requirePrerequisites();
    const f = fixture();
    const result = await launch(process.execPath, ["--require", f.cjs, omegaBin, "dev", "--project", ".", "--port", "0", "--no-open"], f.project, baseEnv(f), 45_000);
    expect(result.served, "L06: parent-only execArgv is not a worker startup input").toBe(true);
    const seen = roles(f.marker);
    expect(seen.cli, "the launcher's preload really ran in the CLI (disclosed)").toBeGreaterThan(0);
    expect(seen.worker, "the protected worker must never evaluate that preload").toBe(0);
    expect(existsSync(f.workerReport), "a real project entry must evaluate, not just a listening server").toBe(true);
    const report = JSON.parse(readFileSync(f.workerReport, "utf8")) as { readonly pid: number };
    expect(report).toEqual({ pid: expect.any(Number), execArgv: [], nodeOptions: "", bootstrapInArgv: false });
    expect(report.pid).toBeGreaterThan(0);
    expect(report.pid).not.toBe(process.pid);
  }, 90_000);

  it("B1-NPMRC-PRELOAD positive: a clean npm launch serves the project from the protected worker with no preload anywhere", async () => {
    await requirePrerequisites();
    const f = fixture();
    const result = await launch("npm", ["run", "--silent", "dev"], f.project, baseEnv(f));
    expect(result.served, "the clean launch must reach a listening server").toBe(true);
    expect(roles(f.marker)).toEqual({ cli: 0, worker: 0 });
  }, 90_000);
});
