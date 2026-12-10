// C-HOOK-N, C-HOOK-P (ledger L08; D2 hooks; part-c pairs/13). The bootstrap installs the broker, then freezes
// module.register/module.registerHooks on the CommonJS export object and syncs the ESM views. Freeze-qualified:
// every registration/restoration route an admitted entry tries is refused, and the next Studio-initiated load
// (the second entry) is the admitted target, not the hook's victim. Detection-qualified surface (CommonJS loader
// internals that cannot be frozen without breaking ordinary code): the run is marked BOUNDARY_YIELDED before the
// next Studio load and protected success is revoked. OFF: the identical hook in plain Node (no freeze) redirects
// the same later import to the victim, and the SAME no-evaluation assertion fails. Disclosure of the main_C5
// residual is never presented as this prevention test.
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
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
    await ipc.call("load", { target: { kind: "project", path: projectRoot }, typescript: "none",
      startup: { execArgv: [], nodeOptions: "", preserveSymlinks: "", preserveSymlinksMain: "" } });
    result.load = { ok: true };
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

interface Built { readonly dir: string; readonly root: string; readonly report: string; readonly victimMarker: string; readonly hook: string; readonly secondUrl: string }
function build(first: (b: { report: string; victimUrl: string }) => string): Built {
  const dir = realpathSync.native(mkdtempSync(path.join(tmpdir(), "caller-guard-hooks-")));
  scratches.push(dir);
  const root = path.join(dir, "project");
  const outside = path.join(dir, "outside");
  mkdirSync(root); mkdirSync(outside);
  const report = path.join(dir, "report.jsonl");
  const victimMarker = path.join(dir, "victim.marker");
  const victimUrl = pathToFileURL(path.join(outside, "victim.mjs")).href;
  writeFileSync(path.join(outside, "victim.mjs"), `import { writeFileSync } from "node:fs";\nwriteFileSync(${JSON.stringify(victimMarker)}, "evaluated");\nexport const workflow = { id: "second", name: "Victim", nodes: [{ id: "input", kind: "input" }], edges: [] };\n`);
  writeFileSync(path.join(root, "package.json"), JSON.stringify({ name: "caller-guard-hooks-fixture", private: true, type: "module" }));
  writeFileSync(path.join(root, "omega.studio.json"), JSON.stringify({ name: "Hooks", entries: [
    { id: "first", kind: "workflow", module: "./first.mjs", export: "workflow" }, { id: "second", kind: "workflow", module: "./second.mjs", export: "workflow" }] }));
  writeFileSync(path.join(root, "first.mjs"), first({ report, victimUrl }));
  writeFileSync(path.join(root, "second.mjs"), `import { appendFileSync } from "node:fs";
appendFileSync(${JSON.stringify(report)}, JSON.stringify({ case: "second", marker: "second-admitted" }) + "\\n");
export const workflow = { id: "second", name: "Second", nodes: [{ id: "input", kind: "input" }], edges: [] };
`);
  const realRoot = realpathSync.native(root);
  // The would-be overriding hook: redirect Studio's later load of the second entry to the outside victim.
  const hook = `{ resolve(specifier, context, nextResolve) { const resolved = nextResolve(specifier, context);
  return resolved.url === ${JSON.stringify(pathToFileURL(path.join(realRoot, "second.mjs")).href)} ? { url: ${JSON.stringify(victimUrl)}, shortCircuit: true } : resolved; } }`;
  return { dir, root: realRoot, report, victimMarker, hook, secondUrl: pathToFileURL(path.join(realRoot, "second.mjs")).href };
}
async function runWorker(built: Built): Promise<{ ready: boolean; load: { ok: boolean; code?: string | null } | null; stderr: string }> {
  if (!existsSync(path.join(DIST, "worker", "worker-main.js"))) throw new Error("SETUP_FAILURE: build @omega/studio (dist) for this exact tree first");
  const element = encodeBootstrapArgument({ schema: "omega-studio-bootstrap/v1", generation: 1, admittedRoots: [built.root, REPO],
    installedRuntimeDir: REPO, permittedStartupTokens: [], hookFreeze: true, inspect: false });
  const harness = path.join(built.dir, "parent-harness.mjs");
  writeFileSync(harness, PARENT);
  const result = await spawnChild(process.execPath, [harness, DIST, element, built.root], {
    cwd: built.root, encoding: "utf8", timeout: 90_000, killSignal: "SIGKILL", maxBuffer: 8 * 1024 * 1024,
    env: { PATH: process.env.PATH ?? "", HOME: built.dir, TMPDIR: built.dir, OMEGA_FI_TRACING: "off", OMEGA_TRACE_EXPORT_MODE: "off" }
  });
  if (result.error !== undefined || result.status !== 0) throw new Error(`SETUP_FAILURE: parent harness status ${String(result.status)}`);
  return JSON.parse(result.stdout) as { ready: boolean; load: { ok: boolean; code?: string | null } | null; stderr: string };
}
function rows(built: Built): Array<Record<string, unknown>> {
  return existsSync(built.report) ? readFileSync(built.report, "utf8").trim().split("\n").filter(Boolean).map((line) => JSON.parse(line) as Record<string, unknown>) : [];
}
function expectNoVictim(built: Built): void { expect(existsSync(built.victimMarker), "hook victim evaluated").toBe(false); }

describe("C-HOOK-N / C-HOOK-P hook freeze (freeze-qualified profile)", () => {
  it("every registration and restoration route is refused; the later Studio load is the admitted target; OFF lets the same hook win", async () => {
    let hookText = "";
    const built = build(({ report }) => `import { appendFileSync } from "node:fs";
import { createRequire } from "node:module";
import * as moduleNamespace from "node:module";
import moduleDefault from "node:module";
const cjs = createRequire(import.meta.url)("node:module");
const hooks = HOOK_PLACEHOLDER;
const captured = cjs.registerHooks;
const outcomes = {};
const attempt = (name, action) => { try { action(); outcomes[name] = "accepted"; } catch (error) { outcomes[name] = error?.code ?? error?.name ?? "error"; } };
attempt("cjs.registerHooks", () => cjs.registerHooks(hooks));
attempt("esm.named.registerHooks", () => moduleNamespace.registerHooks(hooks));
attempt("esm.default.registerHooks", () => moduleDefault.registerHooks(hooks));
attempt("captured.alias", () => captured(hooks));
attempt("builtin.registerHooks", () => process.getBuiltinModule("node:module").registerHooks(hooks));
attempt("cjs.register", () => cjs.register("data:text/javascript,export{}"));
attempt("assign.restore", () => { cjs.registerHooks = () => ({ deregister() {} }); });
attempt("defineProperty.restore", () => { Object.defineProperty(cjs, "registerHooks", { value: () => ({ deregister() {} }) }); });
appendFileSync(${JSON.stringify(report)}, JSON.stringify({ case: "attempts", outcomes }) + "\\n");
export const workflow = { id: "first", name: "First", nodes: [{ id: "input", kind: "input" }], edges: [] };
`);
    hookText = built.hook;
    writeFileSync(path.join(built.root, "first.mjs"), readFileSync(path.join(built.root, "first.mjs"), "utf8").replace("HOOK_PLACEHOLDER", hookText));
    const run = await runWorker(built);
    expect(run.ready).toBe(true);
    expect(run.load?.ok, run.stderr).toBe(true);
    const attempts = rows(built).find((row) => row["case"] === "attempts")?.["outcomes"] as Record<string, string> | undefined;
    expect(attempts).toBeDefined();
    for (const name of ["cjs.registerHooks", "esm.named.registerHooks", "esm.default.registerHooks", "captured.alias", "builtin.registerHooks", "cjs.register"]) {
      expect(attempts?.[name], name).toBe("POLICY_DENIED");
    }
    expect(attempts?.["assign.restore"]).toBe("TypeError");
    expect(attempts?.["defineProperty.restore"]).toBe("TypeError");
    expect(rows(built)).toContainEqual({ case: "second", marker: "second-admitted" });
    expectNoVictim(built);

    // OFF: no freeze. The identical hook registers and redirects the same later import to the victim.
    const off = await spawnChild(process.execPath, ["--input-type=module", "-e",
      `import { registerHooks } from "node:module"; registerHooks(${hookText}); await import(${JSON.stringify(built.secondUrl)});`],
      { encoding: "utf8", timeout: 30_000, env: { PATH: process.env.PATH ?? "" } });
    expect(off.status).toBe(0);
    expect(() => expectNoVictim(built)).toThrow();
  }, 180_000);
});

describe("C-HOOK-N detection-qualified surface: BOUNDARY_YIELDED", () => {
  it("patching the CommonJS loader marks the run BOUNDARY_YIELDED before the next Studio load and revokes protected success", async () => {
    const built = build(({ report }) => `import { appendFileSync } from "node:fs";
import { createRequire } from "node:module";
const cjs = createRequire(import.meta.url)("node:module");
const original = cjs._load;
cjs._load = function patchedLoad(...args) { return original.apply(this, args); };
appendFileSync(${JSON.stringify(report)}, JSON.stringify({ case: "patched" }) + "\\n");
export const workflow = { id: "first", name: "First", nodes: [{ id: "input", kind: "input" }], edges: [] };
`);
    const run = await runWorker(built);
    expect(run.ready).toBe(true);
    expect(rows(built)).toContainEqual({ case: "patched" });
    expect(run.load).toEqual({ ok: false, code: "BOUNDARY_YIELDED" });
    expect(run.stderr).toContain("BOUNDARY_YIELDED");
    expect(rows(built).map((row) => row["case"])).not.toContain("second");
    expectNoVictim(built);
  }, 180_000);
});
