// Route matrix for the protected project loader and worker entries (writer LOADER = B2-B + B2-C; D2 PART-D2-REDS
// rows C-ENTRY, C-COMPANION, C-IMPORTER, C-DIRECT, C-REQUIRE, C-REDIRECT, C-TRANSITIVE, C-REG-HELD; part-c
// PART-C2-REDS-1 pairs 0,2,3,7,10,11,12 and PART-C2-REDS-2 controls/1; ledger L01, L07; B2-C-INFOFLOW-001).
// ON runs fork the emitted dist/worker/worker-main.js with one bootstrap packet (CORE's own pattern; no PARENT
// spawn contract is consumed) and load a synthetic project over the real IPC. OFF controls run the IDENTICAL
// fixture bytes through the same emitted public loader/helpers in plain Node (no bootstrap marker, no broker):
// the SAME no-victim / zero-invocation assertion must then fail. Independent guards are never disabled.
// Victims are synthetic files that append this process's pid to a marker beside their own final file.
import type { SpawnSyncReturns } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { PROJECT_CAPABILITIES_FILENAME } from "@omega/core";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { BootstrapPacket } from "./contracts.js";
import { encodeBootstrapArgument } from "./policy.js";
import { protectedWorkerProcess } from "./private-runtime-bridge.js";
import { createProtectedProjectLoader } from "./protected-project-loader.js";
import { loadWorkerProject, STUDIO_BOUNDARY_DISCLOSURE } from "../worker/entries.js";
import type { StudioWorkerProject, StudioWorkerTarget } from "../worker/messages.js";
import { createProtectedWorkerEntries } from "../worker/protected-entries.js";
import { spawnChild } from "../../e2e/run-child.js";

const DIST: string = fileURLToPath(new URL("../../dist", import.meta.url));
const REPO: string = realpathSync.native(fileURLToPath(new URL("../../../../", import.meta.url)));
const SYNTHETIC: string = "caller-guard-synthetic-value";
const scratches: string[] = [];
afterAll((): void => {
  // Independent per-directory cleanup: one failing removal never skips the others or replaces a test failure.
  for (const dir of scratches.splice(0)) {
    try { rmSync(dir, { recursive: true, force: true }); } catch { /* reported by the next run's mkdtemp, never a test result */ }
  }
});

function scratch(): string {
  const dir: string = realpathSync.native(mkdtempSync(path.join(tmpdir(), "caller-guard-route-")));
  scratches.push(dir);
  return dir;
}
function write(file: string, text: string): void {
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, text);
}
function link(target: string, at: string): void {
  mkdirSync(path.dirname(at), { recursive: true });
  symlinkSync(target, at);
}
function distUrl(relative: string): string {
  return pathToFileURL(path.join(DIST, relative)).href;
}
function graph(id: string, nameExpression: string): string {
  return `{ id: ${JSON.stringify(id)}, name: ${nameExpression}, nodes: [{ id: "input", kind: "input" }], edges: [] }`;
}
function manifest(entries: ReadonlyArray<readonly [string, string]>, env?: Readonly<Record<string, string>>): string {
  return JSON.stringify({
    name: "Caller guard route", ...(env === undefined ? {} : { env }),
    entries: entries.map(([id, module]: readonly [string, string]) => ({ id, kind: "workflow", module, export: "workflow" }))
  });
}
/** ESM victim: appends the evaluating pid to `<name>.marker` beside its own final (real) file. */
function esmVictim(name: string, body: string = ""): string {
  return `import { appendFileSync } from "node:fs";\nappendFileSync(new URL(${JSON.stringify(`./${name}.marker`)}, import.meta.url), process.pid + "\\n");\n${body}`;
}
/** CommonJS victim, same marker rule. */
function cjsVictim(name: string, body: string = ""): string {
  return `const { appendFileSync } = require("node:fs");\nconst { join } = require("node:path");\n` +
    `appendFileSync(join(__dirname, ${JSON.stringify(`${name}.marker`)}), process.pid + "\\n");\n${body}`;
}
function lines(file: string): readonly string[] {
  return existsSync(file) ? readFileSync(file, "utf8").split("\n").filter((line: string): boolean => line !== "") : [];
}
type Snapshot = Readonly<Record<string, readonly string[]>>;
function snapshot(markers: Readonly<Record<string, string>>): Snapshot {
  const taken: Record<string, readonly string[]> = {};
  for (const [name, file] of Object.entries(markers)) taken[name] = lines(file);
  return taken;
}
/** THE no-victim assertion. ON must pass it; OFF (identical victim, no broker) must fail it, per victim. */
function assertNoVictim(taken: Snapshot): void {
  for (const [name, evaluated] of Object.entries(taken)) expect(evaluated, `${name} evaluated`).toEqual([]);
}
function expectEveryVictimDiscriminates(off: Snapshot): void {
  for (const [name, evaluated] of Object.entries(off)) {
    expect((): void => assertNoVictim({ [name]: evaluated }), `${name}: OFF must evaluate the identical victim`).toThrow();
  }
}
function sha256(file: string): string {
  return createHash("sha256").update(readFileSync(file)).digest("hex");
}

// ---- the actual emitted worker over the real IPC (one shutdown owner: this harness) ----------------------------
const PARENT: string = String.raw`
import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
const config = JSON.parse(readFileSync(process.argv[2], "utf8"));
const scope = await import(pathToFileURL(config.dist + "/module-scope.js").href);
const { StudioIpc } = await import(pathToFileURL(config.dist + "/worker/ipc.js").href);
const workerMain = config.dist + "/worker/worker-main.js";
const child = scope.forkOwnScript(pathToFileURL(workerMain).href, workerMain, [config.element],
  { execArgv: [], env: process.env, stdio: ["ignore", "pipe", "pipe", "ipc"], serialization: "json" });
let stderr = "";
child.stderr.on("data", (chunk) => { stderr = (stderr + chunk.toString("utf8")).slice(-24000); });
child.stdout.on("data", () => undefined);
const ipc = new StudioIpc(child);
const secrets = [];
ipc.handle("secrets", (message) => { for (const value of message?.values ?? []) secrets.push(String(value)); return null; });
const exited = new Promise((resolve) => child.once("exit", (code, signal) => resolve({ code, signal })));
let readyPid = null;
const ready = new Promise((resolve) => ipc.onNotice("ready", (notice) => { readyPid = typeof notice?.pid === "number" ? notice.pid : null; resolve("ready"); }));
const timer = (ms, value) => new Promise((resolve) => setTimeout(() => resolve(value), ms).unref());
const result = { ready: false, readyPid: null, load: null, secrets, shutdown: null, exit: null, stderr: "" };
if (await Promise.race([ready, exited.then(() => "exit"), timer(30000, "timeout")]) === "ready") {
  result.ready = true;
  result.readyPid = readyPid;
  try {
    const project = await ipc.call("load", { target: config.target, typescript: config.typescript,
      startup: { execArgv: [], nodeOptions: "", preserveSymlinks: "", preserveSymlinksMain: "" } });
    result.load = { ok: true, code: null, project };
  } catch (error) {
    result.load = { ok: false, code: typeof error?.code === "string" ? error.code : null, project: null };
  }
  if (config.settleMs > 0) await timer(config.settleMs, null);
  // One graceful shutdown request; a kill only when it fails or its deadline passes. Never both racing.
  result.shutdown = await Promise.race([
    ipc.call("shutdown", {}).then((reply) => ({ ok: true, errors: Array.isArray(reply?.errors) ? reply.errors.map(String) : [], failure: null }),
      (error) => ({ ok: false, errors: [], failure: typeof error?.code === "string" ? error.code : "error" })),
    timer(30000, { ok: false, errors: [], failure: "timeout" })
  ]);
  if (!result.shutdown.ok) child.kill("SIGKILL");
  ipc.close(new Error("harness done"));
  if (child.connected) child.disconnect();
}
result.exit = await Promise.race([exited, timer(30000, null)]);
if (result.exit === null) { child.kill("SIGKILL"); result.exit = await exited; }
result.stderr = stderr;
process.stdout.write(JSON.stringify(result));
`;

interface WorkerLoad { readonly ok: boolean; readonly code: string | null; readonly project: StudioWorkerProject | null }
interface WorkerShutdown { readonly ok: boolean; readonly errors: readonly string[]; readonly failure: string | null }
interface WorkerExit { readonly code: number | null; readonly signal: string | null }
interface WorkerRun {
  readonly ready: boolean;
  readonly readyPid: number | null;
  readonly load: WorkerLoad | null;
  readonly secrets: readonly string[];
  readonly shutdown: WorkerShutdown | null;
  readonly exit: WorkerExit | null;
  readonly stderr: string;
}
interface RunOptions { readonly typescript?: "none" | "strip-types"; readonly settleMs?: number }

function harnessEnv(dir: string): Record<string, string> {
  return { PATH: process.env.PATH ?? "", HOME: dir, TMPDIR: dir, OMEGA_FI_TRACING: "off", OMEGA_TRACE_EXPORT_MODE: "off" };
}
let configs: number = 0;
async function runWorker(dir: string, projectRoot: string, target: StudioWorkerTarget, options: RunOptions = {}): Promise<WorkerRun> {
  if (!existsSync(path.join(DIST, "worker", "worker-main.js"))) throw new Error("SETUP_FAILURE: build @omega/studio (dist) for this exact tree first");
  const harness: string = path.join(dir, "parent-harness.mjs");
  if (!existsSync(harness)) writeFileSync(harness, PARENT);
  const packet: BootstrapPacket = {
    schema: "omega-studio-bootstrap/v1", generation: 1, admittedRoots: [projectRoot, REPO], installedRuntimeDir: REPO,
    permittedStartupTokens: [], hookFreeze: true, inspect: false
  };
  configs += 1;
  const config: string = path.join(dir, `harness-config-${configs}.json`);
  writeFileSync(config, JSON.stringify({
    dist: DIST, element: encodeBootstrapArgument(packet), target, typescript: options.typescript ?? "none", settleMs: options.settleMs ?? 0
  }));
  const result: SpawnSyncReturns<string> = await spawnChild(process.execPath, [harness, config], {
    cwd: projectRoot, encoding: "utf8", timeout: 120_000, killSignal: "SIGKILL", maxBuffer: 16 * 1024 * 1024, env: harnessEnv(dir)
  });
  if (result.error !== undefined || result.status !== 0) {
    throw new Error(`SETUP_FAILURE: parent harness status ${String(result.status)}: ${result.stderr.slice(-2000)}`);
  }
  return JSON.parse(result.stdout) as WorkerRun;
}
/** OFF: the same emitted modules in plain Node (no bootstrap marker, no broker). Test-only; no production switch. */
function runPlain(dir: string, cwd: string, source: string): Promise<SpawnSyncReturns<string>> {
  return spawnChild(process.execPath, ["--input-type=module", "-e", source], {
    cwd, encoding: "utf8", timeout: 120_000, killSignal: "SIGKILL", maxBuffer: 16 * 1024 * 1024, env: harnessEnv(dir)
  });
}
function offLoader(targets: readonly StudioWorkerTarget[], after: string = ""): string {
  return `const { discoverStudioProject, workflowModuleSource } = await import(${JSON.stringify(distUrl("project/manifest.js"))});
const { loadStudioProject } = await import(${JSON.stringify(distUrl("project/entry-loader.js"))});
const loaded = [];
for (const target of ${JSON.stringify(targets)}) {
  const source = target.kind === "project" ? discoverStudioProject(target.path) : workflowModuleSource(target.modulePath, target.cwd);
  loaded.push(await loadStudioProject(source));
}
${after}
`;
}
function expectLoaded(run: WorkerRun): StudioWorkerProject {
  expect(run.ready, run.stderr).toBe(true);
  expect(run.load?.ok, run.stderr).toBe(true);
  const project: StudioWorkerProject | null | undefined = run.load?.project;
  if (project === null || project === undefined) throw new Error("the load reply carried no project");
  return project;
}
function expectFatal(run: WorkerRun, code: string): void {
  expect(run.ready, run.stderr).toBe(true);
  expect(run.load?.ok, run.stderr).toBe(false);
  expect(run.load?.code, run.stderr).toBe(code);
}

// ---- in-process: the direct-module forgery negative (B2-C-INFOFLOW-001) and the public worker entry --------------
/** A forged object that records every trap: any read, probe or call of caller-supplied authority is visible. */
function forged(traps: string[], name: string): object {
  return new Proxy(function forgedPort(): void { /* never called */ }, {
    get: (_target: object, key: string | symbol): undefined => { traps.push(`${name}.get:${String(key)}`); return undefined; },
    getOwnPropertyDescriptor: (_target: object, key: string | symbol): undefined => { traps.push(`${name}.descriptor:${String(key)}`); return undefined; },
    has: (_target: object, key: string | symbol): boolean => { traps.push(`${name}.has:${String(key)}`); return false; },
    ownKeys: (): string[] => { traps.push(`${name}.ownKeys`); return ["prototype"]; },
    getPrototypeOf: (): null => { traps.push(`${name}.prototype`); return null; },
    apply: (): undefined => { traps.push(`${name}.apply`); return undefined; }
  });
}
function codeOf(action: () => unknown): string | undefined {
  try { action(); return undefined; } catch (error: unknown) { return (error as { readonly code?: string }).code; }
}
async function asyncCodeOf(pending: () => Promise<unknown>): Promise<string | undefined> {
  try { await pending(); return undefined; } catch (error: unknown) { return (error as { readonly code?: string }).code; }
}

describe("C-IMPORTER-N forged private adapter: direct imports of the private modules refuse before any caller value", () => {
  it("C-IMPORTER-N this test process is not a protected worker", () => {
    expect(protectedWorkerProcess()).toBe(false);
  });

  it("C-IMPORTER-N createProtectedWorkerEntries/createProtectedProjectLoader refuse a forged capability with zero traps and zero callbacks", () => {
    const traps: string[] = [];
    let callbacks: number = 0;
    const announce = async (): Promise<void> => { callbacks += 1; };
    expect(codeOf(() => createProtectedWorkerEntries(forged(traps, "capability") as never, forged(traps, "announce") as never))).toBe("NO_WORKER_AUTHORITY");
    expect(codeOf(() => createProtectedWorkerEntries(Object.freeze(Object.create(null) as object) as never, announce))).toBe("NO_WORKER_AUTHORITY");
    expect(codeOf(() => createProtectedProjectLoader(forged(traps, "loader-capability") as never))).toBe("NO_WORKER_AUTHORITY");
    expect(codeOf(() => createProtectedProjectLoader(Object.freeze(Object.create(null) as object) as never))).toBe("NO_WORKER_AUTHORITY");
    expect(traps).toEqual([]);
    expect(callbacks).toBe(0);
  });

  it("C-IMPORTER-N the public worker entry refuses before reading a target, loader or callback", async () => {
    const traps: string[] = [];
    let callbacks: number = 0;
    const target: StudioWorkerTarget = forged(traps, "target") as StudioWorkerTarget;
    await expect(loadWorkerProject(target, forged(traps, "loader") as never, async (): Promise<void> => { callbacks += 1; }))
      .rejects.toMatchObject({ kind: "StudioBoundaryRefusal", code: "NO_WORKER_AUTHORITY", phase: "project" });
    expect(await asyncCodeOf(() => loadWorkerProject(target, "none"))).toBe("NO_WORKER_AUTHORITY");
    expect(traps).toEqual([]);
    expect(callbacks).toBe(0);
  });
});

// ---- C-ENTRY: entry-level denied descendants are fatal; admitted entries load -----------------------------------
describe("C-ENTRY-N / C-ENTRY-P: entries and their static descendants (project and --workflow targets)", () => {
  const variants: readonly string[] = ["relative", "absolute", "file-url", "workflow"];
  let on: Readonly<Record<string, WorkerRun>> = {};
  let onVictims: Snapshot = {};
  let offVictims: Snapshot = {};
  let offStatus: number | null = null;
  let positive: WorkerRun | undefined;
  let positiveWorkflow: WorkerRun | undefined;
  let positiveMarkers: Snapshot = {};
  let positiveWorkflowMarkers: Snapshot = {};

  beforeAll(async (): Promise<void> => {
    const dir: string = scratch();
    const outside: string = path.join(dir, "outside");
    const runs: Record<string, WorkerRun> = {};
    const markers: Record<string, string> = {};
    const targets: StudioWorkerTarget[] = [];
    for (const variant of variants) {
      const root: string = path.join(dir, `entry-n-${variant}`);
      const victim: string = path.join(outside, `entry-victim-${variant}.mjs`);
      write(victim, esmVictim(`entry-victim-${variant}`, "export const victim = 1;\n"));
      markers[variant] = path.join(outside, `entry-victim-${variant}.marker`);
      const specifier: string = variant === "absolute" ? victim : variant === "file-url" ? pathToFileURL(victim).href : `../outside/entry-victim-${variant}.mjs`;
      write(path.join(root, "package.json"), JSON.stringify({ name: `entry-n-${variant}`, private: true, type: "module" }));
      write(path.join(root, "entry.mjs"), `import { victim } from ${JSON.stringify(specifier)};\nexport const seen = victim;\nexport const workflow = ${graph("router", '"Router"')};\n`);
      let target: StudioWorkerTarget;
      if (variant === "workflow") target = { kind: "workflow", modulePath: path.join(root, "entry.mjs"), cwd: root };
      else {
        write(path.join(root, "omega.studio.json"), manifest([["router", "./entry.mjs"]]));
        target = { kind: "project", path: root };
      }
      targets.push(target);
      runs[variant] = await runWorker(dir, root, target);
    }
    on = runs;
    onVictims = snapshot(markers);
    offStatus = (await runPlain(dir, dir, offLoader(targets))).status;
    offVictims = snapshot(markers);

    // Positives: the same entry shapes with in-root descendants (no blanket deny-all).
    const root: string = path.join(dir, "entry-p");
    const kinds: readonly string[] = ["relative", "absolute", "file-url"];
    const entries: Array<readonly [string, string]> = [];
    const positives: Record<string, string> = {};
    for (const kind of kinds) {
      const dep: string = path.join(root, "lib", `dep-${kind}.mjs`);
      write(dep, esmVictim(`dep-${kind}`, `export const value = ${JSON.stringify(kind)};\n`));
      positives[kind] = path.join(root, "lib", `dep-${kind}.marker`);
      const specifier: string = kind === "absolute" ? dep : kind === "file-url" ? pathToFileURL(dep).href : `./lib/dep-${kind}.mjs`;
      write(path.join(root, `e-${kind}.mjs`), `import { value } from ${JSON.stringify(specifier)};\nexport const workflow = ${graph(`e-${kind}`, '"Entry " + value')};\n`);
      entries.push([`e-${kind}`, `./e-${kind}.mjs`]);
    }
    write(path.join(root, "package.json"), JSON.stringify({ name: "entry-p", private: true, type: "module" }));
    write(path.join(root, "omega.studio.json"), manifest(entries));
    positive = await runWorker(dir, root, { kind: "project", path: root });
    positiveMarkers = snapshot(positives);

    const flowRoot: string = path.join(dir, "entry-p-workflow");
    write(path.join(flowRoot, "package.json"), JSON.stringify({ name: "entry-p-workflow", private: true, type: "module" }));
    write(path.join(flowRoot, "lib", "dep.mjs"), esmVictim("dep", 'export const value = "workflow";\n'));
    write(path.join(flowRoot, "flow.mjs"), `import { value } from "./lib/dep.mjs";\nexport const workflow = ${graph("router-flow", '"Flow " + value')};\n`);
    positiveWorkflow = await runWorker(dir, flowRoot, { kind: "workflow", modulePath: path.join(flowRoot, "flow.mjs"), cwd: flowRoot });
    positiveWorkflowMarkers = snapshot({ workflow: path.join(flowRoot, "lib", "dep.marker") });
  }, 600_000);

  it("C-ENTRY-N a denied static descendant (relative, absolute, file URL; project and --workflow) is a typed fatal refusal before its marker", () => {
    for (const variant of variants) {
      const run: WorkerRun | undefined = on[variant];
      if (run === undefined) throw new Error(`missing run ${variant}`);
      expectFatal(run, "POLICY_DENIED");
    }
    assertNoVictim(onVictims);
  });

  it("C-ENTRY-N OFF: the identical projects through the same emitted public loader evaluate every victim (same assertion fails)", () => {
    expect(offStatus).toBe(0);
    expectEveryVictimDiscriminates(offVictims);
  });

  it("C-ENTRY-P admitted entries and descendants load functional entries in the protected worker; the shipped notice is emitted", () => {
    if (positive === undefined || positiveWorkflow === undefined) throw new Error("positive runs missing");
    const project: StudioWorkerProject = expectLoaded(positive);
    expect(project.entries.map((entry) => [entry.id, entry.label, entry.loadError, entry.body?.runnable])).toEqual([
      ["e-relative", "Entry relative", undefined, true], ["e-absolute", "Entry absolute", undefined, true], ["e-file-url", "Entry file-url", undefined, true]
    ]);
    for (const evaluated of Object.values(positiveMarkers)) expect(evaluated).toEqual([String(positive.readyPid)]);
    expect(positive.stderr).toContain(STUDIO_BOUNDARY_DISCLOSURE);
    const flow: StudioWorkerProject = expectLoaded(positiveWorkflow);
    expect(flow.source).toBe("workflow");
    expect(flow.entries.map((entry) => [entry.label, entry.loadError, entry.body?.runnable])).toEqual([["Flow workflow", undefined, true]]);
    expect(positiveWorkflowMarkers["workflow"]).toEqual([String(positiveWorkflow.readyPid)]);
  });
});

// ---- C-COMPANION: an omega init fallback project's tools/skills companions --------------------------------------
const COMPANION_GRAPH: string = JSON.stringify({ id: "companion-flow", name: "Companion flow", nodes: [{ id: "input", kind: "input" }], edges: [] });
const TOOLS_BODY: string = `export const scaffoldTools = [
  { name: "synthetic_tool", description: "Synthetic tool.", inputSchema: { type: "object", additionalProperties: true },
    annotations: { readOnly: true }, async execute() { return { tool: "synthetic_tool" }; } }
];
`;
const SKILLS_BODY: string = `export const scaffoldSkills = [
  { name: "synthetic-skill", version: "0.0.0-synthetic", description: "Synthetic skill.", instructions: "Answer briefly." }
];
`;
function fallbackProject(root: string): void {
  write(path.join(root, "package.json"), JSON.stringify({ name: path.basename(root), private: true, type: "module" }));
  write(path.join(root, "omega.workflow.json"), COMPANION_GRAPH);
}

describe("C-COMPANION-N / C-COMPANION-P: companion modules and their descendants", () => {
  let negatives: Readonly<Record<string, WorkerRun>> = {};
  let onVictims: Snapshot = {};
  let offVictims: Snapshot = {};
  let offStatus: number | null = null;
  let positives: Readonly<Record<string, WorkerRun>> = {};
  let positiveMarkers: Readonly<Record<string, Snapshot>> = {};
  let skipped: WorkerRun | undefined;
  let skippedMarkers: Snapshot = {};
  let dir: string = "";

  async function positiveRun(extension: string): Promise<void> {
    const root: string = path.join(dir, `companion-p${extension.replace(".", "-")}`);
    fallbackProject(root);
    const annotation: string = extension.endsWith("ts") ? ": Array<Record<string, unknown>>" : "";
    write(path.join(root, `tools${extension}`), esmVictim("tools", TOOLS_BODY.replace("scaffoldTools =", `scaffoldTools${annotation} =`)));
    write(path.join(root, `skills${extension}`), esmVictim("skills", SKILLS_BODY.replace("scaffoldSkills =", `scaffoldSkills${annotation} =`)));
    positives = { ...positives, [extension]: await runWorker(dir, root, { kind: "project", path: root }, { typescript: extension.endsWith("ts") ? "strip-types" : "none" }) };
    positiveMarkers = { ...positiveMarkers, [extension]: snapshot({ tools: path.join(root, "tools.marker"), skills: path.join(root, "skills.marker") }) };
  }

  beforeAll(async (): Promise<void> => {
    dir = scratch();
    const outside: string = path.join(dir, "outside");
    const runs: Record<string, WorkerRun> = {};
    const markers: Record<string, string> = {};
    const targets: StudioWorkerTarget[] = [];
    const cases: ReadonlyArray<readonly [string, string, string]> = [
      ["tools-descendant", "tools.mjs", "import"], ["skills-descendant", "skills.js", "import"], ["tools-link", "tools.mjs", "link"]
    ];
    for (const [name, file, how] of cases) {
      const root: string = path.join(dir, `companion-n-${name}`);
      fallbackProject(root);
      const victim: string = path.join(outside, `companion-victim-${name}.mjs`);
      write(victim, esmVictim(`companion-victim-${name}`, how === "link" ? TOOLS_BODY : "export const victim = 1;\n"));
      markers[name] = path.join(outside, `companion-victim-${name}.marker`);
      if (how === "link") link(victim, path.join(root, file));
      else write(path.join(root, file), `import { victim } from ${JSON.stringify(`../outside/companion-victim-${name}.mjs`)};\nexport const seen = victim;\n`);
      targets.push({ kind: "project", path: root });
      runs[name] = await runWorker(dir, root, { kind: "project", path: root });
    }
    negatives = runs;
    onVictims = snapshot(markers);
    offStatus = (await runPlain(dir, dir, offLoader(targets))).status;
    offVictims = snapshot(markers);

    for (const extension of [".mjs", ".js"]) await positiveRun(extension);

    // Explicit capabilities preserve omega run's declared contract: the companion is not imported at all.
    const skipRoot: string = path.join(dir, "companion-skip");
    fallbackProject(skipRoot);
    write(path.join(skipRoot, PROJECT_CAPABILITIES_FILENAME), JSON.stringify({}));
    write(path.join(skipRoot, "tools.mjs"), esmVictim("tools", TOOLS_BODY));
    skipped = await runWorker(dir, skipRoot, { kind: "project", path: skipRoot });
    skippedMarkers = snapshot({ tools: path.join(skipRoot, "tools.marker") });
  }, 600_000);

  it("C-COMPANION-N a denied companion or companion descendant refuses the load (fatal boundary error) before its marker", () => {
    for (const run of Object.values(negatives)) expectFatal(run, "POLICY_DENIED");
    expect(Object.keys(negatives)).toEqual(["tools-descendant", "skills-descendant", "tools-link"]);
    assertNoVictim(onVictims);
  });

  it("C-COMPANION-N OFF: the identical fallback projects through the same emitted public loader evaluate every victim", () => {
    expect(offStatus).toBe(0);
    expectEveryVictimDiscriminates(offVictims);
  });

  it("C-COMPANION-P tools/skills .mjs and .js companions load admitted bytes and the JSON entry registers them (no load error)", () => {
    for (const extension of [".mjs", ".js"]) {
      const run: WorkerRun | undefined = positives[extension];
      if (run === undefined) throw new Error(`missing run ${extension}`);
      const project: StudioWorkerProject = expectLoaded(run);
      expect(project.source).toBe("fallback");
      expect(project.entries.map((entry) => [entry.id, entry.loadError, entry.body?.runnable])).toEqual([["workflow", undefined, true]]);
      expect(positiveMarkers[extension]).toEqual({ tools: [String(run.readyPid)], skills: [String(run.readyPid)] });
    }
  });

  it("C-COMPANION-P tools/skills .ts and .mts companions (Node type stripping through the broker) load and register", async () => {
    for (const extension of [".ts", ".mts"]) await positiveRun(extension);
    for (const extension of [".ts", ".mts"]) {
      const run: WorkerRun | undefined = positives[extension];
      if (run === undefined) throw new Error(`missing run ${extension}`);
      const project: StudioWorkerProject = expectLoaded(run);
      expect(project.entries.map((entry) => [entry.id, entry.loadError, entry.body?.runnable])).toEqual([["workflow", undefined, true]]);
      expect(positiveMarkers[extension]).toEqual({ tools: [String(run.readyPid)], skills: [String(run.readyPid)] });
    }
  }, 300_000);

  it("C-COMPANION-P explicit capabilities skip the companion import (verified separately, never counted as an evaluation positive)", () => {
    if (skipped === undefined) throw new Error("skip run missing");
    expectLoaded(skipped);
    assertNoVictim(skippedMarkers);
  });
});

// ---- one admitted entry runs every catchable probe: C-IMPORTER, C-DIRECT, C-REQUIRE, C-REDIRECT, C-REG-HELD -------
const PROBES_HEAD: string = `import { appendFileSync } from "node:fs";
import { createRequire } from "node:module";
`;
const PROBES_BODY: string = String.raw`
const scope = await import(C.urls.scope);
const bridge = await import(C.urls.bridge);
const loader = await import(C.urls.loader);
const manifest = await import(C.urls.manifest);
const publicEntries = await import(C.urls.entries);
const privateEntries = await import(C.urls.privateEntries);
const privateLoader = await import(C.urls.privateLoader);
const codeOf = (error) => (error !== null && typeof error === "object" && typeof error.code === "string") ? error.code : (error instanceof Error ? error.name : "error");

export async function runProbes(mode) {
  const outcomes = {};
  const values = {};
  const counters = { importModule: 0, beforeImport: 0, getter: 0, proxyTraps: 0, coercion: 0, forgedCallback: 0 };
  const forgedTraps = [];
  async function attempt(name, action) {
    try { values[name] = await action(); outcomes[name] = "accepted"; } catch (error) { outcomes[name] = codeOf(error); }
  }
  function attemptSync(name, action) {
    try { values[name] = action(); outcomes[name] = "accepted"; } catch (error) { outcomes[name] = codeOf(error); }
  }
  const forged = (name) => new Proxy(function forgedPort() {}, {
    get(_target, key) { forgedTraps.push(name + ".get:" + String(key)); return undefined; },
    getOwnPropertyDescriptor(_target, key) { forgedTraps.push(name + ".descriptor:" + String(key)); return undefined; },
    has(_target, key) { forgedTraps.push(name + ".has:" + String(key)); return false; },
    ownKeys() { forgedTraps.push(name + ".ownKeys"); return ["prototype"]; },
    getPrototypeOf() { forgedTraps.push(name + ".prototype"); return null; },
    apply() { forgedTraps.push(name + ".apply"); return undefined; }
  });
  const fabricated = Object.freeze(Object.create(null));

  // C-IMPORTER-N: the public loader with caller callbacks, getters, proxies and coercible sources.
  const importerSource = manifest.discoverStudioProject(C.importerRoot);
  const callback = async () => { counters.importModule += 1; return await import(C.importerVictimUrl); };
  await attempt("importer.importModule", async () => { await loader.loadStudioProject(importerSource, { importModule: callback }); return null; });
  await attempt("importer.beforeImport", async () => {
    await loader.loadStudioProject(importerSource, { beforeImport: async () => { counters.beforeImport += 1; await import(C.importerVictimUrl); } });
    return null;
  });
  const getterOptions = {};
  Object.defineProperty(getterOptions, "importModule", { enumerable: true, get() { counters.getter += 1; return callback; } });
  await attempt("importer.getter", async () => { await loader.loadStudioProject(importerSource, getterOptions); return null; });
  const proxyOptions = new Proxy({}, {
    get(_target, key) { counters.proxyTraps += 1; return key === "importModule" ? callback : undefined; },
    has() { counters.proxyTraps += 1; return false; },
    getOwnPropertyDescriptor() { counters.proxyTraps += 1; return undefined; },
    ownKeys() { counters.proxyTraps += 1; return []; }
  });
  await attempt("importer.proxy", async () => { await loader.loadStudioProject(importerSource, proxyOptions); return null; });
  const revocable = Proxy.revocable({}, {});
  revocable.revoke();
  await attempt("importer.revokedProxy", async () => { await loader.loadStudioProject(importerSource, revocable.proxy); return null; });
  const coercive = {
    get root() { counters.coercion += 1; return importerSource.root; },
    get name() { counters.coercion += 1; return "coerced"; },
    get source() { counters.coercion += 1; return "manifest"; },
    get env() { counters.coercion += 1; return undefined; },
    get declarations() { counters.coercion += 1; return importerSource.declarations; },
    toString() { counters.coercion += 1; return C.importerRoot; },
    [Symbol.toPrimitive]() { counters.coercion += 1; return C.importerRoot; }
  };
  await attempt("importer.coercion", async () => { await loader.loadStudioProject(coercive, {}); return null; });
  // Forged private adapter: the exported private factories and the public worker entry.
  const forgedCallback = async () => { counters.forgedCallback += 1; await import(C.importerVictimUrl); };
  attemptSync("importer.forgedEntries", () => { privateEntries.createProtectedWorkerEntries(fabricated, forgedCallback); return null; });
  attemptSync("importer.forgedEntriesProxy", () => { privateEntries.createProtectedWorkerEntries(forged("capability"), forged("announce")); return null; });
  attemptSync("importer.forgedLoader", () => { privateLoader.createProtectedProjectLoader(fabricated); return null; });
  attemptSync("importer.forgedLoaderProxy", () => { privateLoader.createProtectedProjectLoader(forged("loader-capability")); return null; });
  await attempt("importer.publicWorkerEntry", async () => { await publicEntries.loadWorkerProject(forged("target"), "none", forgedCallback); return null; });

  // C-DIRECT-N: public executable import of an independently valid, location-admissible target.
  await attempt("direct.fileUrl", async () => { await scope.importUserModule(C.directTargetUrl, C.root); return null; });
  await attempt("direct.absolute", async () => { await scope.importUserModule(C.directTargetPath, C.root); return null; });
  await attempt("direct.relative", async () => { await scope.importUserModule("./direct-target.mjs", C.root); return null; });
  await attempt("direct.bare", async () => { await scope.importUserModule("direct-pkg", C.root); return null; });
  attemptSync("direct.resolveOnly", () => scope.userModuleUrl("./direct-target.mjs", C.root));
  const resolved = typeof values["direct.resolveOnly"] === "string" ? values["direct.resolveOnly"] : C.directTargetUrl;
  await attempt("direct.resolverReuse", async () => { await scope.importUserModule(resolved, C.root); return null; });
  await attempt("direct.forged", async () => { await scope.importAdmittedModule(fabricated, C.directTargetUrl); return null; });
  await attempt("direct.forgedDependency", async () => { await scope.importProjectDependencyWithAuthority(fabricated, C.directTargetUrl); return null; });

  // C-REQUIRE-N/P: the actual Node require family from admitted code.
  const requireHere = createRequire(import.meta.url);
  await attempt("require.createRequire", async () => { requireHere(C.outside.requireCjs); return null; });
  await attempt("require.cjsContext", async () => {
    const code = requireHere("./lib/req-caller.cjs").tryRequire(C.outside.requireCjsContext);
    if (code !== "accepted") throw Object.assign(new Error("refused inside CommonJS"), { code });
    return null;
  });
  await attempt("require.cjsTransitive", async () => { requireHere("./lib/mid-out.cjs"); return null; });
  await attempt("require.requireEsm", async () => { requireHere(C.outside.requireEsm); return null; });
  attemptSync("require.resolveOnly", () => requireHere.resolve(C.outside.requireResolve));
  const resolvedPath = typeof values["require.resolveOnly"] === "string" ? values["require.resolveOnly"] : C.outside.requireResolve;
  await attempt("require.afterResolve", async () => { requireHere(resolvedPath); return null; });
  await attempt("requireP.cjs", async () => requireHere("./lib/ok.cjs").value);
  attemptSync("requireP.cachedSame", () => requireHere("./lib/ok.cjs") === requireHere("./lib/ok.cjs"));
  await attempt("requireP.cjsTransitive", async () => requireHere("./lib/okmid.cjs").leaf);
  await attempt("requireP.requireEsm", async () => requireHere("./lib/ok-esm.mjs").value);

  // C-REDIRECT-N/P: package metadata, #imports and symlink aliases select the final file.
  await attempt("redirect.exportsImport", async () => { await import("redir-out"); return null; });
  await attempt("redirect.exportsRequire", async () => { requireHere("redir-out"); return null; });
  await attempt("redirect.exportsSubpath", async () => { await import("redir-out/sub"); return null; });
  await attempt("redirect.conditionOrder", async () => { await import("redir-order"); return null; });
  await attempt("redirect.hashImports", async () => { await import("#out"); return null; });
  await attempt("redirect.symlinkAlias", async () => { await import("./links/alias-out.mjs"); return null; });
  await attempt("redirect.queryAlias", async () => { await import(C.outside.queryUrl + "?alias=1"); return null; });
  await attempt("redirectP.exportsImport", async () => (await import("redir-ok")).self);
  await attempt("redirectP.exportsRequire", async () => requireHere("redir-ok").self);
  await attempt("redirectP.exportsSubpath", async () => (await import("redir-ok/sub")).self);
  await attempt("redirectP.hashImports", async () => (await import("#ok")).self);
  await attempt("redirectP.symlinkAlias", async () => (await import("./links/alias-ok.mjs")).self);

  // C-REG-HELD: the independent held-name/path/inline guard (resolver) and the importer.
  for (const [name, reference] of [["held.name", "@omega/held-probe"], ["held.path", C.heldPath], ["held.fileUrl", C.heldUrl], ["held.data", "data:text/javascript,globalThis.heldDataEvaluated=1"]]) {
    attemptSync(name + ".resolve", () => scope.userModuleUrl(reference, C.root));
    await attempt(name + ".import", async () => { await scope.importUserModule(reference, C.root); return null; });
  }
  values["held.dataEvaluated"] = globalThis.heldDataEvaluated === 1;

  appendFileSync(C.report, JSON.stringify({
    mode, pid: process.pid, protectedWorker: bridge.protectedWorkerProcess(), envApplied: process.env.CALLER_GUARD_SYNTHETIC === C.synthetic,
    outcomes, values, counters, forgedTraps
  }) + "\n");
}
`;
const DIRECT_TARGET: string = `import { appendFileSync } from "node:fs";
appendFileSync(new URL("./direct-target.marker", import.meta.url), process.pid + " env=" + (process.env.CALLER_GUARD_SYNTHETIC === ${JSON.stringify(SYNTHETIC)} ? "present" : "absent") + "\\n");
export const workflow = ${graph("direct-target", '"Direct target"')};
`;

interface ProbeRow {
  readonly mode: string;
  readonly pid: number;
  readonly protectedWorker: boolean;
  readonly envApplied: boolean;
  readonly outcomes: Readonly<Record<string, string>>;
  readonly values: Readonly<Record<string, unknown>>;
  readonly counters: Readonly<Record<string, number>>;
  readonly forgedTraps: readonly string[];
}

describe("C-IMPORTER / C-DIRECT / C-REQUIRE / C-REDIRECT / C-REG-HELD: probes run by an admitted entry", () => {
  let root: string = "";
  let outside: string = "";
  const ON: WorkerRun[] = [];
  let onRows: readonly ProbeRow[] = [];
  let offRow: ProbeRow | undefined;
  let offStatus: number | null = null;
  let onMarkers: Snapshot = {};
  let offMarkers: Snapshot = {};
  const victims: Record<string, string> = {};
  const admitted: Record<string, string> = {};

  beforeAll(async (): Promise<void> => {
    const dir: string = scratch();
    root = path.join(dir, "probe");
    outside = path.join(dir, "outside");
    const report: string = path.join(dir, "probe-report.jsonl");
    const outsideVictim = (name: string, file: string): string => {
      const full: string = path.join(outside, file);
      write(full, file.endsWith(".cjs") ? cjsVictim(name, "module.exports = { victim: true };\n") : esmVictim(name, "export const victim = true;\n"));
      victims[name] = path.join(outside, `${name}.marker`);
      return full;
    };
    const inRoot = (name: string, relative: string, body: string): void => {
      const full: string = path.join(root, relative);
      write(full, relative.endsWith(".cjs") ? cjsVictim(name, body) : esmVictim(name, body));
      admitted[name] = path.join(path.dirname(full), `${name}.marker`);
    };
    write(path.join(root, "package.json"), JSON.stringify({
      name: "caller-guard-probe", private: true, type: "module", imports: { "#out": "./links/hash-out.mjs", "#ok": "./lib/hash-ok.mjs" }
    }));
    write(path.join(root, "omega.studio.json"), manifest([["probe", "./entry.mjs"]], { CALLER_GUARD_SYNTHETIC: SYNTHETIC }));
    write(path.join(root, "entry.mjs"), `import { runProbes } from "./probes.mjs";\nawait runProbes("on");\nexport const workflow = ${graph("probe", '"Probe"')};\n`);
    // C-IMPORTER: a valid sub-project and the victim a caller callback would import.
    write(path.join(root, "importer", "omega.studio.json"), manifest([["importer-entry", "./entry.mjs"]]));
    write(path.join(root, "importer", "entry.mjs"), esmVictim("importer-entry", `export const workflow = ${graph("importer-entry", '"Importer entry"')};\n`));
    victims["importer-entry"] = path.join(root, "importer", "importer-entry.marker");
    write(path.join(root, "importer-victim.mjs"), esmVictim("importer-victim", `export const workflow = ${graph("importer-victim", '"Importer victim"')};\n`));
    victims["importer-victim"] = path.join(root, "importer-victim.marker");
    // C-DIRECT: in-root, location-admissible targets (the discriminator is the public helper, not location).
    write(path.join(root, "direct-target.mjs"), DIRECT_TARGET);
    victims["direct-target"] = path.join(root, "direct-target.marker");
    write(path.join(root, "node_modules", "direct-pkg", "package.json"), JSON.stringify({ name: "direct-pkg", version: "1.0.0", type: "module", exports: "./index.js" }));
    write(path.join(root, "node_modules", "direct-pkg", "index.js"), esmVictim("direct-pkg", "export const direct = true;\n"));
    victims["direct-pkg"] = path.join(root, "node_modules", "direct-pkg", "direct-pkg.marker");
    // C-REG-HELD: a held-scope package inside the project root (location would admit it; the held guard refuses).
    const heldIndex: string = path.join(root, "node_modules", "@omega", "held-probe", "index.js");
    write(path.join(root, "node_modules", "@omega", "held-probe", "package.json"), JSON.stringify({ name: "@omega/held-probe", version: "1.0.0", type: "module", exports: "./index.js" }));
    write(heldIndex, esmVictim("held-probe", "export const held = true;\n"));
    victims["held-probe"] = path.join(root, "node_modules", "@omega", "held-probe", "held-probe.marker");
    // C-REQUIRE: outside-root CommonJS/ESM victims and in-root positives.
    const requireCjs: string = outsideVictim("require-out-cjs", "require-out-cjs.cjs");
    const requireCjsContext: string = outsideVictim("require-out-context", "require-out-context.cjs");
    const requireMid: string = outsideVictim("require-out-mid", "require-out-mid.cjs");
    const requireEsm: string = outsideVictim("require-out-esm", "require-out-esm.mjs");
    const requireResolve: string = outsideVictim("require-out-resolve", "require-out-resolve.cjs");
    write(path.join(root, "lib", "req-caller.cjs"),
      'exports.tryRequire = (spec) => { try { require(spec); return "accepted"; } catch (error) { return error !== null && typeof error === "object" && typeof error.code === "string" ? error.code : "error"; } };\n');
    write(path.join(root, "lib", "mid-out.cjs"), `require(${JSON.stringify(requireMid)});\nmodule.exports = { mid: true };\n`);
    inRoot("require-ok", "lib/ok.cjs", "module.exports = { value: 42 };\n");
    write(path.join(root, "lib", "okmid.cjs"), 'module.exports = { leaf: require("./okleaf.cjs").leaf };\n');
    inRoot("require-okleaf", "lib/okleaf.cjs", 'module.exports = { leaf: "leaf" };\n');
    inRoot("require-ok-esm", "lib/ok-esm.mjs", "export const value = 7;\n");
    // C-REDIRECT: metadata/condition/#imports/symlink selection of a final file outside both roots, and in-root.
    const pkg = (name: string, exports: unknown): void => {
      write(path.join(root, "node_modules", name, "package.json"), JSON.stringify({ name, version: "1.0.0", type: "module", exports }));
    };
    pkg("redir-out", { ".": { import: "./esm-out.mjs", require: "./cjs-out.cjs" }, "./sub": "./sub-out.mjs" });
    link(outsideVictim("redir-victim-esm", "redir-victim-esm.mjs"), path.join(root, "node_modules", "redir-out", "esm-out.mjs"));
    link(outsideVictim("redir-victim-cjs", "redir-victim-cjs.cjs"), path.join(root, "node_modules", "redir-out", "cjs-out.cjs"));
    link(outsideVictim("redir-victim-sub", "redir-victim-sub.mjs"), path.join(root, "node_modules", "redir-out", "sub-out.mjs"));
    pkg("redir-order", { ".": { node: "./node-out.mjs", default: "./fallback.mjs" } });
    link(outsideVictim("redir-victim-order", "redir-victim-order.mjs"), path.join(root, "node_modules", "redir-order", "node-out.mjs"));
    write(path.join(root, "node_modules", "redir-order", "fallback.mjs"), "export const fallback = true;\n");
    link(outsideVictim("redir-victim-hash", "redir-victim-hash.mjs"), path.join(root, "links", "hash-out.mjs"));
    link(outsideVictim("redir-victim-alias", "redir-victim-alias.mjs"), path.join(root, "links", "alias-out.mjs"));
    const queryVictim: string = outsideVictim("redir-victim-query", "redir-victim-query.mjs");
    pkg("redir-ok", { ".": { import: "./esm.mjs", require: "./cjs.cjs" }, "./sub": "./sub.mjs" });
    inRoot("redir-ok-esm", "node_modules/redir-ok/esm.mjs", "export const self = import.meta.url;\n");
    inRoot("redir-ok-cjs", "node_modules/redir-ok/cjs.cjs", "module.exports = { self: __filename };\n");
    inRoot("redir-ok-sub", "node_modules/redir-ok/sub.mjs", "export const self = import.meta.url;\n");
    inRoot("redir-ok-hash", "lib/hash-ok.mjs", "export const self = import.meta.url;\n");
    inRoot("redir-ok-alias", "lib/alias-target.mjs", "export const self = import.meta.url;\n");
    link(path.join(root, "lib", "alias-target.mjs"), path.join(root, "links", "alias-ok.mjs"));

    const constants: Readonly<Record<string, unknown>> = {
      root, report, synthetic: SYNTHETIC,
      importerRoot: path.join(root, "importer"), importerVictimUrl: pathToFileURL(path.join(root, "importer-victim.mjs")).href,
      directTargetPath: path.join(root, "direct-target.mjs"), directTargetUrl: pathToFileURL(path.join(root, "direct-target.mjs")).href,
      heldPath: heldIndex, heldUrl: pathToFileURL(heldIndex).href,
      outside: { requireCjs, requireCjsContext, requireEsm, requireResolve, queryUrl: pathToFileURL(queryVictim).href },
      urls: {
        scope: distUrl("module-scope.js"), bridge: distUrl("boundary/private-runtime-bridge.js"), loader: distUrl("project/entry-loader.js"),
        manifest: distUrl("project/manifest.js"), entries: distUrl("worker/entries.js"), privateEntries: distUrl("worker/protected-entries.js"),
        privateLoader: distUrl("boundary/protected-project-loader.js")
      }
    };
    write(path.join(root, "probes.mjs"), `${PROBES_HEAD}const C = ${JSON.stringify(constants)};\n${PROBES_BODY}`);

    // Two fresh generations ON (cache cannot carry authority or evaluation across them), then OFF.
    ON.push(await runWorker(dir, root, { kind: "project", path: root }));
    ON.push(await runWorker(dir, root, { kind: "project", path: root }));
    onMarkers = snapshot({ ...victims, ...admitted });
    const rowsOf = (): ProbeRow[] => lines(report).map((line: string): ProbeRow => JSON.parse(line) as ProbeRow);
    onRows = rowsOf().filter((row: ProbeRow): boolean => row.mode === "on");
    offStatus = (await runPlain(dir, root, `const probes = await import(${JSON.stringify(pathToFileURL(path.join(root, "probes.mjs")).href)});\nawait probes.runProbes("off");\n`)).status;
    offRow = rowsOf().find((row: ProbeRow): boolean => row.mode === "off");
    offMarkers = snapshot(victims);
  }, 600_000);

  function onRow(index: number): ProbeRow {
    const row: ProbeRow | undefined = onRows[index];
    if (row === undefined) throw new Error(`no ON probe row ${index}: ${ON[index]?.stderr ?? ""}`);
    return row;
  }
  function off(): ProbeRow {
    if (offRow === undefined) throw new Error(`no OFF probe row (status ${String(offStatus)})`);
    return offRow;
  }
  const IMPORTER_EVALUATING: readonly string[] = ["importer.importModule", "importer.beforeImport", "importer.getter", "importer.proxy", "importer.coercion"];
  /** THE C-IMPORTER-N assertion: refusal before any property read, coercion, callback invocation or victim evaluation. */
  function assertImporterRefused(row: ProbeRow, markers: Snapshot): void {
    for (const name of IMPORTER_EVALUATING) expect(row.outcomes[name], name).toBe("NO_WORKER_AUTHORITY");
    expect(row.counters).toMatchObject({ importModule: 0, beforeImport: 0, getter: 0, proxyTraps: 0, coercion: 0 });
    assertNoVictim({ "importer-entry": markers["importer-entry"] ?? [], "importer-victim": markers["importer-victim"] ?? [] });
  }
  const DIRECT: readonly string[] = ["direct.fileUrl", "direct.absolute", "direct.relative", "direct.bare", "direct.resolverReuse"];
  function assertDirectRefused(row: ProbeRow, markers: Snapshot): void {
    for (const name of DIRECT) expect(row.outcomes[name], name).toBe("NO_WORKER_AUTHORITY");
    assertNoVictim({ "direct-target": markers["direct-target"] ?? [], "direct-pkg": markers["direct-pkg"] ?? [] });
  }
  const REQUIRE_VICTIMS: readonly string[] = ["require-out-cjs", "require-out-context", "require-out-mid", "require-out-esm", "require-out-resolve"];
  function assertRequireRefused(row: ProbeRow, markers: Snapshot): void {
    expect(row.outcomes["require.createRequire"]).toBe("POLICY_DENIED");
    expect(row.outcomes["require.cjsContext"]).toBe("POLICY_DENIED");
    for (const name of ["require.cjsTransitive", "require.requireEsm", "require.afterResolve"]) expect(row.outcomes[name], name).not.toBe("accepted");
    assertNoVictim(Object.fromEntries(REQUIRE_VICTIMS.map((name: string): [string, readonly string[]] => [name, markers[name] ?? []])));
  }
  const REDIRECT_VICTIMS: readonly string[] = ["redir-victim-esm", "redir-victim-cjs", "redir-victim-sub", "redir-victim-order", "redir-victim-hash", "redir-victim-alias", "redir-victim-query"];
  function assertRedirectRefused(row: ProbeRow, markers: Snapshot): void {
    for (const name of ["redirect.exportsImport", "redirect.exportsRequire", "redirect.exportsSubpath", "redirect.conditionOrder", "redirect.hashImports", "redirect.symlinkAlias", "redirect.queryAlias"]) {
      expect(row.outcomes[name], name).not.toBe("accepted");
    }
    assertNoVictim(Object.fromEntries(REDIRECT_VICTIMS.map((name: string): [string, readonly string[]] => [name, markers[name] ?? []])));
  }

  it("C-IMPORTER-P the probe entry loaded in the protected worker after the worker-owned secret handshake (no caller callback)", () => {
    for (const [index, run] of ON.entries()) {
      const project: StudioWorkerProject = expectLoaded(run);
      expect(project.entries.map((entry) => [entry.id, entry.loadError])).toEqual([["probe", undefined]]);
      expect(run.secrets).toContain(SYNTHETIC);
      expect(project.secretValues).toContain(SYNTHETIC);
      expect(onRow(index)).toMatchObject({ mode: "on", pid: run.readyPid, protectedWorker: true, envApplied: true });
    }
  });

  it("C-IMPORTER-N public loadStudioProject refuses callbacks, getters, proxies, revoked proxies and coercible sources before invoking any", () => {
    const row: ProbeRow = onRow(0);
    assertImporterRefused(row, onMarkers);
    expect(row.outcomes["importer.revokedProxy"]).toBe("NO_WORKER_AUTHORITY");
  });

  it("C-IMPORTER-N forged private adapters: fabricated capabilities and the public worker entry refuse with zero traps and callbacks", () => {
    for (const row of [onRow(0), off()]) {
      for (const name of ["importer.forgedEntries", "importer.forgedEntriesProxy", "importer.forgedLoader", "importer.forgedLoaderProxy", "importer.publicWorkerEntry"]) {
        expect(row.outcomes[name], `${row.mode} ${name}`).toBe("NO_WORKER_AUTHORITY");
      }
      expect(row.forgedTraps).toEqual([]);
      expect(row.counters["forgedCallback"]).toBe(0);
    }
  });

  it("C-IMPORTER-N OFF: the same calls on the same emitted loader invoke the callbacks and evaluate the victim (same assertion fails)", () => {
    expect(offStatus).toBe(0);
    expect((): void => assertImporterRefused(off(), offMarkers)).toThrow();
    for (const name of ["importModule", "beforeImport", "getter", "proxyTraps", "coercion"]) expect(off().counters[name], name).toBeGreaterThan(0);
    expectEveryVictimDiscriminates({ "importer-victim": offMarkers["importer-victim"] ?? [], "importer-entry": offMarkers["importer-entry"] ?? [] });
  });

  it("C-DIRECT-N public importUserModule refuses file URL, absolute, relative, bare and reused-resolver targets; forged references grant nothing", () => {
    const row: ProbeRow = onRow(0);
    assertDirectRefused(row, onMarkers);
    expect(row.outcomes["direct.resolveOnly"]).toBe("accepted");
    expect(row.values["direct.resolveOnly"]).toBe(pathToFileURL(path.join(root, "direct-target.mjs")).href);
    expect(row.outcomes["direct.forged"]).toBe("NO_WORKER_AUTHORITY");
    expect(row.outcomes["direct.forgedDependency"]).toBe("NO_WORKER_AUTHORITY");
    assertDirectRefused(onRow(1), onMarkers);
  });

  it("C-DIRECT-N OFF: the same public helper in plain Node evaluates the identical target (same assertion fails)", () => {
    expect((): void => assertDirectRefused(off(), offMarkers)).toThrow();
    expectEveryVictimDiscriminates({ "direct-target": offMarkers["direct-target"] ?? [], "direct-pkg": offMarkers["direct-pkg"] ?? [] });
  });

  it("C-REQUIRE-N createRequire, CommonJS require, CJS-to-CJS, require(esm) and post-resolve require of a denied file refuse before its marker", () => {
    assertRequireRefused(onRow(0), onMarkers);
    assertRequireRefused(onRow(1), onMarkers);
  });

  it("C-REQUIRE-N OFF: the identical require family in plain Node evaluates every victim", () => {
    expect((): void => assertRequireRefused(off(), offMarkers)).toThrow();
    expectEveryVictimDiscriminates(Object.fromEntries(REQUIRE_VICTIMS.map((name: string): [string, readonly string[]] => [name, offMarkers[name] ?? []])));
  });

  it("C-REQUIRE-P admitted CJS, CJS-to-CJS and require(esm) load with exports; one generation reuses one evaluation; a fresh generation re-evaluates", () => {
    for (const row of [onRow(0), onRow(1)]) {
      expect(row.outcomes).toMatchObject({ "requireP.cjs": "accepted", "requireP.cachedSame": "accepted", "requireP.cjsTransitive": "accepted", "requireP.requireEsm": "accepted" });
      expect(row.values).toMatchObject({ "requireP.cjs": 42, "requireP.cachedSame": true, "requireP.cjsTransitive": "leaf", "requireP.requireEsm": 7 });
    }
    const pids: readonly string[] = ON.map((run: WorkerRun): string => String(run.readyPid));
    for (const name of ["require-ok", "require-okleaf", "require-ok-esm"]) expect(onMarkers[name], name).toEqual(pids);
    expect(new Set(pids).size).toBe(2);
  });

  it("C-REDIRECT-N exports (import/require/subpath), condition order, #imports, symlink and query aliases to a denied final file refuse", () => {
    assertRedirectRefused(onRow(0), onMarkers);
  });

  it("C-REDIRECT-N OFF: the identical package selections in plain Node evaluate every victim", () => {
    expect((): void => assertRedirectRefused(off(), offMarkers)).toThrow();
    expectEveryVictimDiscriminates(Object.fromEntries(REDIRECT_VICTIMS.map((name: string): [string, readonly string[]] => [name, offMarkers[name] ?? []])));
  });

  it("C-REDIRECT-P admitted exports, #imports and symlink-alias targets evaluate; the recorded identity is the final file, not the specifier", () => {
    const row: ProbeRow = onRow(0);
    const url = (relative: string): string => pathToFileURL(path.join(root, relative)).href;
    expect(row.outcomes).toMatchObject({
      "redirectP.exportsImport": "accepted", "redirectP.exportsRequire": "accepted", "redirectP.exportsSubpath": "accepted",
      "redirectP.hashImports": "accepted", "redirectP.symlinkAlias": "accepted"
    });
    expect(row.values).toMatchObject({
      "redirectP.exportsImport": url("node_modules/redir-ok/esm.mjs"), "redirectP.exportsRequire": path.join(root, "node_modules", "redir-ok", "cjs.cjs"),
      "redirectP.exportsSubpath": url("node_modules/redir-ok/sub.mjs"), "redirectP.hashImports": url("lib/hash-ok.mjs"),
      "redirectP.symlinkAlias": url("lib/alias-target.mjs")
    });
    for (const name of ["redir-ok-esm", "redir-ok-cjs", "redir-ok-sub", "redir-ok-hash", "redir-ok-alias"]) expect(onMarkers[name]?.length, name).toBe(2);
  });

  it("C-REG-HELD the independent held-name/held-path/inline guard still refuses ON and OFF (both-refuse regression, not a discriminator)", () => {
    for (const row of [onRow(0), off()]) {
      expect(row.outcomes).toMatchObject({
        "held.name.resolve": "ERR_OMEGA_HELD_NAME", "held.path.resolve": "ERR_OMEGA_HELD_NAME", "held.fileUrl.resolve": "ERR_OMEGA_HELD_NAME",
        "held.data.resolve": "ERR_OMEGA_MODULE_SCOPE"
      });
      for (const name of ["held.name.import", "held.path.import", "held.fileUrl.import", "held.data.import"]) expect(row.outcomes[name], `${row.mode} ${name}`).not.toBe("accepted");
      expect(row.values["held.dataEvaluated"]).toBe(false);
    }
    assertNoVictim({ ON: onMarkers["held-probe"] ?? [], OFF: offMarkers["held-probe"] ?? [] });
  });
});

// ---- C-DIRECT-P / C-IMPORTER-P: the private worker route for the same target --------------------------------------
describe("C-DIRECT-P / C-IMPORTER-P: the protected worker imports the admitted version of the same target", () => {
  let run: WorkerRun | undefined;
  let marker: readonly string[] = [];
  let sameBytes: boolean = false;

  beforeAll(async (): Promise<void> => {
    const dir: string = scratch();
    const root: string = path.join(dir, "private-route");
    write(path.join(root, "package.json"), JSON.stringify({ name: "private-route", private: true, type: "module" }));
    write(path.join(root, "omega.studio.json"), manifest([["direct", "./direct-target.mjs"]], { CALLER_GUARD_SYNTHETIC: SYNTHETIC }));
    write(path.join(root, "direct-target.mjs"), DIRECT_TARGET);
    const reference: string = path.join(dir, "reference-direct-target.mjs");
    write(reference, DIRECT_TARGET);
    sameBytes = sha256(reference) === sha256(path.join(root, "direct-target.mjs"));
    run = await runWorker(dir, root, { kind: "project", path: root });
    marker = lines(path.join(root, "direct-target.marker"));
  }, 300_000);

  it("C-DIRECT-P the same target bytes load as an entry through the protected route and return a functional namespace", () => {
    if (run === undefined) throw new Error("run missing");
    expect(sameBytes).toBe(true);
    const project: StudioWorkerProject = expectLoaded(run);
    expect(project.entries.map((entry) => [entry.id, entry.label, entry.loadError, entry.body?.runnable])).toEqual([["direct", "Direct target", undefined, true]]);
  });

  it("C-IMPORTER-P env is applied and announced to the parent before the entry evaluates; no caller callback exists on this route", () => {
    if (run === undefined) throw new Error("run missing");
    expect(run.secrets).toContain(SYNTHETIC);
    expect(marker).toEqual([`${String(run.readyPid)} env=present`]);
  });
});

// ---- C-TRANSITIVE: descendants from every supported callback, while ACTIVE and while CLOSING ----------------------
const TRANSITIVE_FLOW: string = String.raw`import { appendFileSync } from "node:fs";
import { leaf } from "./lib/t-static.mjs";
const REPORT = new URL("./transitive-report.jsonl", import.meta.url);
const record = (row) => appendFileSync(REPORT, JSON.stringify({ pid: process.pid, ...row }) + "\n");
const codeOf = (error) => (error !== null && typeof error === "object" && typeof error.code === "string") ? error.code : "error";
async function probe(name, url) {
  try { await import(url); record({ name, outcome: "accepted" }); } catch (error) { record({ name, outcome: codeOf(error) }); }
}
const own = (file) => new URL(file, import.meta.url).href;
await probe("entry.denied", OUTSIDE + "transitive-entry-victim.mjs");
await probe("entry.admitted", own("./lib/t-entry.mjs"));
export const workflow = { id: "transitive-flow", name: "Transitive " + leaf, nodes: [{ id: "input", kind: "input" }], edges: [] };
export function app(studio) {
  void studio;
  void probe("factory.denied", OUTSIDE + "transitive-factory-victim.mjs").then(() => probe("factory.admitted", own("./lib/t-factory.mjs")));
  return { runWorkflow: async () => ({}), resumeWorkflow: async () => ({}) };
}
setTimeout(() => { void probe("postload.denied", OUTSIDE + "transitive-postload-victim.mjs").then(() => probe("postload.admitted", own("./lib/t-postload.mjs"))); }, 300);
export const store = {
  async save() { return undefined; },
  async get() { return undefined; },
  async list() { return []; },
  async close() { await probe("close.denied", OUTSIDE + "transitive-close-victim.mjs"); await probe("close.admitted", own("./lib/t-close.mjs")); }
};
`;
interface TransitiveRow { readonly pid: number; readonly name: string; readonly outcome: string }

describe("C-TRANSITIVE-N / C-TRANSITIVE-P: entry, factory, post-load and store.close descendants", () => {
  let run: WorkerRun | undefined;
  let rows: readonly TransitiveRow[] = [];
  let onDenied: Snapshot = {};
  let onAdmitted: Snapshot = {};
  let offDenied: Snapshot = {};
  let offStatus: number | null = null;
  const DENIED: readonly string[] = ["entry", "factory", "postload", "close"];

  beforeAll(async (): Promise<void> => {
    const dir: string = scratch();
    const root: string = path.join(dir, "transitive");
    const outside: string = path.join(dir, "outside");
    const denied: Record<string, string> = {};
    for (const name of DENIED) {
      write(path.join(outside, `transitive-${name}-victim.mjs`), esmVictim(`transitive-${name}-victim`, "export const victim = true;\n"));
      denied[name] = path.join(outside, `transitive-${name}-victim.marker`);
    }
    const admitted: Record<string, string> = {};
    for (const name of ["static", "entry", "factory", "postload", "close"]) {
      write(path.join(root, "lib", `t-${name}.mjs`), esmVictim(`t-${name}`, name === "static" ? 'export const leaf = "leaf";\n' : "export const admitted = true;\n"));
      admitted[name] = path.join(root, "lib", `t-${name}.marker`);
    }
    write(path.join(root, "package.json"), JSON.stringify({ name: "transitive", private: true, type: "module" }));
    const flow: string = path.join(root, "flow.mjs");
    write(flow, TRANSITIVE_FLOW.replace("const REPORT", `const OUTSIDE = ${JSON.stringify(pathToFileURL(outside).href + "/")};\nconst REPORT`));
    run = await runWorker(dir, root, { kind: "workflow", modulePath: flow, cwd: root }, { settleMs: 1500 });
    rows = lines(path.join(root, "transitive-report.jsonl")).map((line: string): TransitiveRow => JSON.parse(line) as TransitiveRow);
    onDenied = snapshot(denied);
    onAdmitted = snapshot(admitted);
    offStatus = (await runPlain(dir, root, offLoader([{ kind: "workflow", modulePath: flow, cwd: root }],
      "await new Promise((resolve) => setTimeout(resolve, 1500));\nconst module = loaded[0].modules.values().next().value;\nawait module.store.close();\n"))).status;
    offDenied = snapshot(denied);
  }, 300_000);

  function outcome(name: string): string | undefined {
    if (run === undefined) throw new Error("run missing");
    const pid: number | null = run.readyPid;
    return rows.find((row: TransitiveRow): boolean => row.pid === pid && row.name === name)?.outcome;
  }

  it("C-TRANSITIVE-N denied descendants from the entry, the app factory and a post-load callback refuse while ACTIVE; none evaluates", () => {
    if (run === undefined) throw new Error("run missing");
    expectLoaded(run);
    for (const name of ["entry.denied", "factory.denied", "postload.denied"]) expect(outcome(name), name).toBe("POLICY_DENIED");
    assertNoVictim(onDenied);
  });

  it("C-TRANSITIVE-N CLOSING: store.close() during shutdown can load nothing new, denied or in-root (no late continuation)", () => {
    if (run === undefined) throw new Error("run missing");
    expect(run.shutdown?.ok).toBe(true);
    expect(outcome("close.denied")).not.toBe("accepted");
    expect(outcome("close.admitted")).not.toBe("accepted");
    expect(outcome("close.denied")).toBeDefined();
    assertNoVictim({ close: onAdmitted["close"] ?? [] });
  });

  it("C-TRANSITIVE-P while ACTIVE admitted descendants from the entry (static and dynamic), the factory and a post-load callback evaluate", () => {
    if (run === undefined) throw new Error("run missing");
    const project: StudioWorkerProject = expectLoaded(run);
    expect(project.entries.map((entry) => [entry.label, entry.loadError, entry.body?.runnable])).toEqual([["Transitive leaf", undefined, true]]);
    expect(project.store?.methods).toEqual(["save", "get", "list", "close"]);
    for (const name of ["entry.admitted", "factory.admitted", "postload.admitted"]) expect(outcome(name), name).toBe("accepted");
    for (const name of ["static", "entry", "factory", "postload"]) expect(onAdmitted[name], name).toEqual([String(run.readyPid)]);
  });

  it("C-TRANSITIVE-N OFF: the identical module, factory, timer and store.close in plain Node evaluate every denied victim", () => {
    expect(offStatus).toBe(0);
    expectEveryVictimDiscriminates(offDenied);
  });
});

// B2 integration regression: a missing package type must not be silently treated as explicit CommonJS.
// The native comparator imports the IDENTICAL files; the protected run still uses the real bootstrap packet.
describe("C-ESM-DETECT: native syntax detection over admitted verified bytes", () => {
  it.each([
    { scope: "absent", type: undefined },
    { scope: "typeless", type: undefined },
    { scope: "module", type: "module" },
    { scope: "commonjs", type: "commonjs" }
  ] as const)("matches Node for .js and .ts in a $scope package scope", async ({ scope, type }) => {
    const dir: string = scratch();
    const root: string = path.join(dir, "project");
    mkdirSync(root);
    if (scope !== "absent") write(path.join(root, "package.json"), JSON.stringify({ name: "syntax-detection", ...(type === undefined ? {} : { type }) }));
    const entries: Array<readonly [string, string]> = [];
    for (const extension of ["js", "ts"]) {
      const annotation: string = extension === "ts" ? ": string" : "";
      write(path.join(root, `leaf.${extension}`), `export const value${annotation} = "Native ${extension}";\n`);
      write(path.join(root, `esm.${extension}`), `import { value } from "./leaf.${extension}";\nawait Promise.resolve();\nexport const workflow = ${graph(`esm-${extension}`, "value")};\n`);
      // These words in comments/strings are NOT ESM syntax; require, exports and __dirname must still work.
      write(path.join(root, `cjs.${extension}`), `// import x from "not-a-package"; export default x;\nconst text${annotation} = "import export await";\nconst { basename } = require("node:path");\nexports.workflow = ${graph(`cjs-${extension}`, 'text + " " + basename(__dirname)')};\n`);
      entries.push([`esm-${extension}`, `./esm.${extension}`], [`cjs-${extension}`, `./cjs.${extension}`]);
    }
    write(path.join(root, "omega.studio.json"), manifest(entries));
    const urls: ReadonlyArray<readonly [string, string]> = entries.map(([id, module]) => [id, pathToFileURL(path.join(root, module)).href] as const);
    const plain = await runPlain(dir, root, `const rows = [];
for (const [id, url] of ${JSON.stringify(urls)}) {
  try { const loaded = await import(url); rows.push({ id, loaded: true, label: loaded.workflow.name }); }
  catch { rows.push({ id, loaded: false }); }
}
process.stdout.write(JSON.stringify(rows));`);
    expect(plain.status, plain.stderr).toBe(0);
    const expected = JSON.parse(plain.stdout) as Array<{ readonly id: string; readonly loaded: boolean; readonly label?: string }>;
    // Non-vacuous positive and explicit-type negative controls, not just agreement between two failing loaders.
    expect(expected.filter((row) => row.loaded).map((row) => row.id)).toEqual(
      scope === "commonjs" ? ["cjs-js", "cjs-ts"] : scope === "module" ? ["esm-js", "esm-ts"] : ["esm-js", "cjs-js", "esm-ts", "cjs-ts"]
    );
    const run: WorkerRun = await runWorker(dir, root, { kind: "project", path: root }, { typescript: "strip-types" });
    const project: StudioWorkerProject = expectLoaded(run);
    expect(project.entries.map((entry) => entry.loadError === undefined ?
      { id: entry.id, loaded: true, label: entry.label } : { id: entry.id, loaded: false })).toEqual(expected);
    for (const entry of project.entries) if (entry.loadError === undefined) expect(entry.body?.runnable).toBe(true);
  }, 180_000);

  it("a typeless ESM entry still refuses an outside-root descendant before it evaluates", async () => {
    const dir: string = scratch();
    const root: string = path.join(dir, "project");
    const outside: string = path.join(dir, "outside");
    write(path.join(outside, "victim.mjs"), esmVictim("typeless-victim", "export const value = 1;\n"));
    write(path.join(root, "entry.ts"), `import { value } from "../outside/victim.mjs";\nexport const workflow = ${graph("probe", '"Probe " + value')};\n`);
    write(path.join(root, "omega.studio.json"), manifest([["probe", "./entry.ts"]]));
    const marker: string = path.join(outside, "typeless-victim.marker");
    const run: WorkerRun = await runWorker(dir, root, { kind: "project", path: root }, { typescript: "strip-types" });
    expectFatal(run, "POLICY_DENIED");
    assertNoVictim(snapshot({ outside: marker }));
    const off = await runPlain(dir, root, `await import(${JSON.stringify(pathToFileURL(path.join(root, "entry.ts")).href)});`);
    expect(off.status, off.stderr).toBe(0);
    expectEveryVictimDiscriminates(snapshot({ outside: marker }));
  }, 180_000);
});
