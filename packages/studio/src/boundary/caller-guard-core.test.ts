// C-CORE-N, C-CORE-P, C-REG-G1 (part-c pairs/4, controls/0; route RUNTIME-PROJECT-CORE). The project-core bridge
// runs in the real protected worker through the capability-gated private route. A G1-valid published A that
// reaches a dependency outside both admitted roots (statically reachable descendant or registration-callback
// dynamic import) is refused by the broker before the victim evaluates; OFF imports the identical A in plain
// Node, where the victim evaluates and the SAME assertion fails. An invalid co-installed native B is refused by
// the unchanged G1 guard before any A import (both-refuse regression, not a discriminator).
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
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

type Mode = "positive" | "descendant" | "callback" | "g1-invalid-b";
interface Built { readonly dir: string; readonly root: string; readonly report: string; readonly victimMarker: string; readonly coreIndex: string }
function build(mode: Mode): Built {
  const dir = realpathSync.native(mkdtempSync(path.join(tmpdir(), "caller-guard-core-")));
  scratches.push(dir);
  const root = path.join(dir, "project");
  const outside = path.join(dir, "outside");
  const core = path.join(root, "node_modules", "@future-agi", "omega-core");
  mkdirSync(core, { recursive: true }); mkdirSync(outside);
  const report = path.join(dir, "report.jsonl");
  const victimMarker = path.join(dir, "victim.marker");
  const victimUrl = pathToFileURL(path.join(outside, "victim.mjs")).href;
  writeFileSync(path.join(outside, "victim.mjs"), `import { writeFileSync } from "node:fs";\nwriteFileSync(${JSON.stringify(victimMarker)}, "evaluated");\n`);
  const record = `const record = (value) => appendFileSync(${JSON.stringify(report)}, JSON.stringify(value) + "\\n");`;
  writeFileSync(path.join(root, "package.json"), JSON.stringify({ name: "caller-guard-core-fixture", private: true, type: "module", dependencies: { "@future-agi/omega-core": "*" } }));
  writeFileSync(path.join(root, "omega.studio.json"), JSON.stringify({ name: "Core", entries: [{ id: "probe", kind: "workflow", module: "./entry.mjs", export: "workflow" }] }));
  writeFileSync(path.join(core, "package.json"), JSON.stringify({ name: "@future-agi/omega-core", version: "0.0.1", type: "module", exports: { ".": { import: "./index.mjs" } } }));
  writeFileSync(path.join(core, "index.mjs"), `import { appendFileSync } from "node:fs";
${record}
record({ event: "A-eval" });
${mode === "descendant" ? `try { await import(${JSON.stringify(victimUrl)}); record({ event: "A-descendant-evaluated" }); }
catch (error) { record({ event: "A-descendant-refused", code: error?.code ?? null }); }` : ""}
export function registerKnownSecretValuesSource(source) {
  record({ event: "A-register", source: typeof source });
  ${mode === "callback" ? `import(${JSON.stringify(victimUrl)}).then(() => record({ event: "callback-evaluated" }), (error) => record({ event: "callback-refused", code: error?.code ?? null }));` : ""}
  return () => undefined;
}
`);
  if (mode === "g1-invalid-b") {
    const fake = path.join(dir, "fake-native-core");
    mkdirSync(fake);
    writeFileSync(path.join(fake, "package.json"), JSON.stringify({ name: "@omega/core", type: "module", exports: { ".": { import: "./index.mjs" } } }));
    writeFileSync(path.join(fake, "index.mjs"), "export {};\n");
    mkdirSync(path.join(root, "node_modules", "@omega"));
    symlinkSync(fake, path.join(root, "node_modules", "@omega", "core"));
  }
  writeFileSync(path.join(root, "entry.mjs"), `import { appendFileSync } from "node:fs";
${record}
await new Promise((resolve) => setTimeout(resolve, 200));
record({ event: "entry-eval" });
export const workflow = { id: "probe", name: "Probe", nodes: [{ id: "input", kind: "input" }], edges: [] };
`);
  return { dir, root: realpathSync.native(root), report, victimMarker, coreIndex: path.join(realpathSync.native(root), "node_modules", "@future-agi", "omega-core", "index.mjs") };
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
function events(built: Built): Array<Record<string, unknown>> {
  return existsSync(built.report) ? readFileSync(built.report, "utf8").trim().split("\n").filter(Boolean).map((line) => JSON.parse(line) as Record<string, unknown>) : [];
}
function expectNoVictim(built: Built): void { expect(existsSync(built.victimMarker), "denied dependency evaluated").toBe(false); }
async function offImport(built: Built, register: boolean): Promise<void> {
  const script = `const a = await import(${JSON.stringify(pathToFileURL(built.coreIndex).href)});\n${register ? "a.registerKnownSecretValuesSource(() => []);\nawait new Promise((resolve) => setTimeout(resolve, 300));" : ""}`;
  const off = await spawnChild(process.execPath, ["--input-type=module", "-e", script], { encoding: "utf8", timeout: 30_000, env: { PATH: process.env.PATH ?? "" } });
  expect(off.status).toBe(0);
}

describe("C-CORE project-core bridge under the bootstrap broker", () => {
  it("C-CORE-P: admitted published A evaluates and registers exactly once, before the entry", async () => {
    const built = build("positive");
    const run = await runWorker(built);
    expect(run.ready).toBe(true);
    expect(run.load?.ok, run.stderr).toBe(true);
    expect(events(built).map((item) => item["event"])).toEqual(["A-eval", "A-register", "entry-eval"]);
    expect(events(built).find((item) => item["event"] === "A-register")?.["source"]).toBe("function");
  }, 120_000);

  it("C-CORE-N: A's descendant outside both roots is refused before evaluation; OFF evaluates it", async () => {
    const built = build("descendant");
    const run = await runWorker(built);
    expect(run.load?.ok, run.stderr).toBe(true);
    expect(events(built)).toContainEqual({ event: "A-descendant-refused", code: "POLICY_DENIED" });
    expectNoVictim(built);
    await offImport(built, false);
    expect(() => expectNoVictim(built)).toThrow();
  }, 120_000);

  it("C-CORE-N: a registration-callback dynamic dependency is refused before evaluation; OFF evaluates it", async () => {
    const built = build("callback");
    const run = await runWorker(built);
    expect(run.load?.ok, run.stderr).toBe(true);
    expect(events(built)).toContainEqual({ event: "callback-refused", code: "POLICY_DENIED" });
    expectNoVictim(built);
    await offImport(built, true);
    expect(() => expectNoVictim(built)).toThrow();
  }, 120_000);

  it("C-REG-G1: an invalid co-installed native B is refused by G1 before any A import (both-refuse regression)", async () => {
    const built = build("g1-invalid-b");
    const run = await runWorker(built);
    expect(run.ready).toBe(true);
    expect(run.load?.ok).toBe(false);
    expect(events(built).map((item) => item["event"])).not.toContain("A-eval");
    expect(events(built).map((item) => item["event"])).not.toContain("entry-eval");
  }, 120_000);
});
