// C-HELPERS-N, C-HELPERS-P, C-THREAD-N (ledger L07; D2 thread; part-c pairs/8 and /14).
// Inside the protected worker every public executable helper refuses before it starts a child, shell or thread
// or reads its arguments, even with fully valid own-package/kept-package fixtures. The private exact Studio
// worker fork (the parent harness uses the public fork helper OUTSIDE the worker) still runs an admitted project.
// OFF: the identical calls and victims through the same emitted module in plain Node (no bootstrap) evaluate the
// victims, and the SAME no-evaluation assertion fails. Checkout helpers have no checkout here: they are
// both-refuse regressions (original guard), not discriminators. Scope note: outside the protected worker the
// helpers keep their CLI behavior (ASSUMPTIONS.json RULING_NEEDED B2-CORE-HELPER-SCOPE).
import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { encodeBootstrapArgument } from "./policy.js";
import { spawnChild } from "../../e2e/run-child.js";

const DIST = fileURLToPath(new URL("../../dist", import.meta.url));
const REPO = realpathSync.native(fileURLToPath(new URL("../../../../", import.meta.url)));
const scratches: string[] = [];
afterEach(() => { for (const dir of scratches.splice(0)) rmSync(dir, { recursive: true, force: true }); });

const PARENT = String.raw`
import { pathToFileURL } from "node:url";
const [distRoot, element, projectRoot] = process.argv.slice(2);
const scope = await import(pathToFileURL(distRoot + "/module-scope.js").href);
const { StudioIpc } = await import(pathToFileURL(distRoot + "/worker/ipc.js").href);
const workerMain = distRoot + "/worker/worker-main.js";
const child = scope.forkOwnScript(pathToFileURL(workerMain).href, workerMain, [element],
  { execArgv: [], env: process.env, stdio: ["ignore", "pipe", "pipe", "ipc"], serialization: "json" });
let stderr = "";
child.stderr.on("data", (chunk) => { stderr = (stderr + chunk.toString("utf8")).slice(-4000); });
child.stdout.on("data", () => undefined);
const ipc = new StudioIpc(child);
ipc.handle("secrets", () => null);
const exited = new Promise((resolve) => child.once("exit", (code, signal) => resolve({ code, signal })));
const ready = new Promise((resolve) => ipc.onNotice("ready", () => resolve("ready")));
const timer = (ms, value) => new Promise((resolve) => setTimeout(() => resolve(value), ms).unref());
const result = { ready: false, load: null, exit: null, stderr: "" };
if (await Promise.race([ready, exited.then(() => "exit"), timer(30000, "timeout")]) === "ready") {
  result.ready = true;
  try {
    const project = await ipc.call("load", { target: { kind: "project", path: projectRoot }, typescript: "none",
      startup: { execArgv: [], nodeOptions: "", preserveSymlinks: "", preserveSymlinksMain: "" } });
    result.load = { ok: true, entries: project.entries.map((entry) => entry.id) };
  } catch (error) { result.load = { ok: false, code: typeof error?.code === "string" ? error.code : null }; }
  try { await ipc.call("shutdown", {}); } catch { /* reported by exit */ }
  ipc.close(new Error("harness done"));
  if (child.connected) child.disconnect();
}
result.exit = await Promise.race([exited, timer(30000, null)]);
if (result.exit === null) { child.kill("SIGKILL"); result.exit = await exited; }
result.stderr = stderr;
process.stdout.write(JSON.stringify(result));
`;

// Shared by ON (inside the protected worker's entry) and OFF (plain Node): identical calls and victims.
const CALLS = String.raw`
const outcomes = {};
async function attempt(name, action) {
  try { await action(); outcomes[name] = "accepted"; } catch (error) { outcomes[name] = error?.code ?? "error"; }
}
const waitExit = (child) => new Promise((resolve) => child.once("exit", () => resolve()));
await attempt("forkOwnScript", () => waitExit(scope.forkOwnScript(F.anchor, F.forkVictim, [F.markers.fork], { stdio: "ignore" })));
await attempt("execOwnShellScript", () => new Promise((resolve, reject) =>
  scope.execOwnShellScript(F.anchor, F.shellVictim, [F.markers.exec], {}, (error) => (error ? reject(error) : resolve()))));
await attempt("runKeptPackageSync", () => scope.runKeptPackageSync(F.anchor, F.kept, [F.markers.kept]));
await attempt("spawnUserShellCommand", () => waitExit(scope.spawnUserShellCommand(F.shellCommand, F.pkg, { stdio: "ignore" })));
await attempt("startInlineWorker", () => waitExit(scope.startInlineWorker(F.threadSource)));
await attempt("startInlineProcess", () => waitExit(scope.startInlineProcess(F.processSource)));
await attempt("spawnInCheckout", () => waitExit(scope.spawnInCheckout(F.anchor, "pnpm", ["--version"], { stdio: "ignore" }).child));
await attempt("runInCheckoutSync", () => scope.runInCheckoutSync(F.anchor, "pnpm", ["--version"], { stdio: "ignore" }));
await attempt("gitTrackedLinks", () => gitLinks.gitTrackedLinks(F.chats));
// The list of saved chats asks git whose a link is. Refused in the worker, it leaves the link out and goes on.
outcomes.chats = (await chatFiles.chatSessionRecordNames(F.chats)).sort().join(" ");
`;

interface Fixture {
  readonly pkg: string; readonly chats: string; readonly anchor: string; readonly forkVictim: string; readonly shellVictim: string; readonly kept: string;
  readonly shellCommand: string; readonly threadSource: string; readonly processSource: string; readonly markers: Readonly<Record<"fork" | "exec" | "kept" | "shell" | "thread" | "process", string>>;
}
function fixture(dir: string): Fixture {
  const pkg = path.join(dir, "helper-package");
  const kept = path.join(dir, ".helper-package.previous");
  mkdirSync(pkg); mkdirSync(kept);
  const markers = { fork: path.join(dir, "fork.marker"), exec: path.join(dir, "exec.marker"), kept: path.join(dir, "kept.marker"),
    shell: path.join(dir, "shell.marker"), thread: path.join(dir, "thread.marker"), process: path.join(dir, "process.marker") };
  const writer = 'import { writeFileSync } from "node:fs";\nwriteFileSync(process.argv[2], "evaluated");\n';
  writeFileSync(path.join(pkg, "package.json"), JSON.stringify({ name: "helper-victim", type: "module", bin: { omega: "bin.mjs" } }));
  writeFileSync(path.join(pkg, "anchor.mjs"), "export {};\n");
  writeFileSync(path.join(pkg, "victim.mjs"), writer);
  writeFileSync(path.join(pkg, "victim.sh"), '#!/bin/sh\nprintf evaluated > "$1"\n');
  chmodSync(path.join(pkg, "victim.sh"), 0o755);
  writeFileSync(path.join(kept, "package.json"), JSON.stringify({ name: "helper-victim", type: "module", bin: { omega: "bin.mjs" } }));
  writeFileSync(path.join(kept, "bin.mjs"), writer);
  // A repository with a saved chat of its own and a person's link to one elsewhere, which git does not track.
  const chats = path.join(dir, "chats");
  const records = path.join(chats, ".omega", "chat-sessions.v2", "records");
  mkdirSync(records, { recursive: true });
  execFileSync("git", ["init", "-q"], { cwd: chats, stdio: "ignore" });
  writeFileSync(path.join(records, "own.json"), "{}");
  writeFileSync(path.join(dir, "elsewhere.json"), "{}");
  symlinkSync(path.join(dir, "elsewhere.json"), path.join(records, "linked.json"));
  return {
    pkg, chats, anchor: pathToFileURL(path.join(pkg, "anchor.mjs")).href, forkVictim: path.join(pkg, "victim.mjs"), shellVictim: path.join(pkg, "victim.sh"),
    kept, shellCommand: `sh ${JSON.stringify(path.join(pkg, "victim.sh"))} ${JSON.stringify(markers.shell)}`,
    threadSource: `require("node:fs").writeFileSync(${JSON.stringify(markers.thread)}, "evaluated");`,
    processSource: `require("node:fs").writeFileSync(${JSON.stringify(markers.process)}, "evaluated");`, markers
  };
}
/** The one no-evaluation assertion shared by ON and OFF. */
function expectNoHelperVictim(f: Fixture): void {
  for (const [name, marker] of Object.entries(f.markers)) expect(existsSync(marker), `${name} victim evaluated`).toBe(false);
}

describe("C-HELPERS-N / C-THREAD-N public executable helpers inside the protected worker; C-HELPERS-P private fork", () => {
  it("every helper refuses before any child, shell or thread exists; OFF evaluates the identical victims", async () => {
    if (!existsSync(path.join(DIST, "worker", "worker-main.js"))) throw new Error("SETUP_FAILURE: build @omega/studio (dist) for this exact tree first");
    const dir = realpathSync.native(mkdtempSync(path.join(tmpdir(), "caller-guard-helpers-")));
    scratches.push(dir);
    const f = fixture(dir);
    const root = path.join(dir, "project");
    mkdirSync(root);
    const reportFile = path.join(dir, "report.jsonl");
    const scopeUrl = pathToFileURL(path.join(DIST, "module-scope.js")).href;
    const chatFilesUrl = pathToFileURL(path.join(DIST, "runs", "chat-session-files.js")).href;
    const gitLinksUrl = pathToFileURL(path.join(DIST, "runs", "git-tracked-links.js")).href;
    writeFileSync(path.join(root, "package.json"), JSON.stringify({ name: "caller-guard-helpers-fixture", private: true, type: "module" }));
    writeFileSync(path.join(root, "omega.studio.json"), JSON.stringify({ name: "Helpers", entries: [{ id: "probe", kind: "workflow", module: "./entry.mjs", export: "workflow" }] }));
    writeFileSync(path.join(root, "entry.mjs"), `import { appendFileSync } from "node:fs";
const F = ${JSON.stringify(f)};
const scope = await import(${JSON.stringify(scopeUrl)});
const chatFiles = await import(${JSON.stringify(chatFilesUrl)});
const gitLinks = await import(${JSON.stringify(gitLinksUrl)});
${CALLS}
await new Promise((resolve) => setTimeout(resolve, 500));
appendFileSync(${JSON.stringify(reportFile)}, JSON.stringify({ case: "helpers", outcomes }) + "\\n");
export const workflow = { id: "probe", name: "Probe", nodes: [{ id: "input", kind: "input" }], edges: [] };
`);
    const projectRoot = realpathSync.native(root);
    const element = encodeBootstrapArgument({ schema: "omega-studio-bootstrap/v1", generation: 1, admittedRoots: [projectRoot, REPO],
      installedRuntimeDir: REPO, permittedStartupTokens: [], hookFreeze: true, inspect: false });
    const harness = path.join(dir, "parent-harness.mjs");
    writeFileSync(harness, PARENT);
    const result = await spawnChild(process.execPath, [harness, DIST, element, projectRoot], {
      cwd: projectRoot, encoding: "utf8", timeout: 90_000, killSignal: "SIGKILL", maxBuffer: 8 * 1024 * 1024,
      env: { PATH: process.env.PATH ?? "", HOME: dir, TMPDIR: dir, OMEGA_FI_TRACING: "off", OMEGA_TRACE_EXPORT_MODE: "off" }
    });
    expect(result.status, "build the exact Studio/core tree first").toBe(0);
    const run = JSON.parse(result.stdout) as { ready: boolean; load: { ok: boolean; entries?: string[] } | null; stderr: string };
    // C-HELPERS-P: the private exact Studio worker fork (public helper used by a non-worker parent) runs the admitted project.
    expect(run.ready).toBe(true);
    expect(run.load, run.stderr).toEqual({ ok: true, entries: ["probe"] });
    const row = readFileSync(reportFile, "utf8").trim().split("\n").map((line) => JSON.parse(line) as { case: string; outcomes: Record<string, string> })
      .find((item) => item.case === "helpers");
    for (const name of ["forkOwnScript", "execOwnShellScript", "runKeptPackageSync", "spawnUserShellCommand", "startInlineWorker", "startInlineProcess", "spawnInCheckout", "runInCheckoutSync", "gitTrackedLinks"]) {
      expect(row?.outcomes[name], name).toBe("NO_WORKER_AUTHORITY");
    }
    expectNoHelperVictim(f);
    expect(row?.outcomes["chats"]).toBe("own.json");

    // OFF: same emitted module, same calls and victims, plain Node without the bootstrap.
    const off = path.join(dir, "off.mjs");
    writeFileSync(off, `const F = ${JSON.stringify(f)};\nconst scope = await import(${JSON.stringify(scopeUrl)});\nconst chatFiles = await import(${JSON.stringify(chatFilesUrl)});\nconst gitLinks = await import(${JSON.stringify(gitLinksUrl)});\n${CALLS}\nprocess.stdout.write(JSON.stringify(outcomes));\n`);
    const offRun = await spawnChild(process.execPath, [off], { encoding: "utf8", timeout: 60_000, env: { PATH: process.env.PATH ?? "", HOME: dir } });
    expect(offRun.status).toBe(0);
    const offOutcomes = JSON.parse(offRun.stdout) as Record<string, string>;
    for (const name of ["forkOwnScript", "execOwnShellScript", "runKeptPackageSync", "spawnUserShellCommand", "startInlineWorker", "startInlineProcess", "gitTrackedLinks"]) expect(offOutcomes[name], name).toBe("accepted");
    expect(offOutcomes["chats"]).toBe("linked.json own.json");
    // Both-refuse regressions: no checkout exists, so the ORIGINAL guard refuses with or without the new one.
    expect(offOutcomes["spawnInCheckout"]).toBe("ERR_OMEGA_MODULE_SCOPE");
    expect(offOutcomes["runInCheckoutSync"]).toBe("ERR_OMEGA_MODULE_SCOPE");
    expect(() => expectNoHelperVictim(f)).toThrow();
  }, 180_000);
});
