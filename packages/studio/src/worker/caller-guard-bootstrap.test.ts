// C-BOOTSTRAP, A1-BOOTSTRAP-DEPENDENCIES, C-REG-J06 (ledger L03, L05; TRANSPORT-PIN-r1; part-c controls/2,4;
// part-a1 redSpecifications/1). worker-main.ts IS the bootstrap: node: builtin static imports only, one argv packet
// read/validated/removed, broker installed and hooks frozen, then worker-runtime. Source/emitted-closure checks bind
// the order; actual built-worker cases bind the refusals, the positive and the discriminating OFF controls.
// Trusted quiescent installed runtime is the premise; these do NOT prove bootstrap race/closure (UNKNOWN, FS-02).
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import ts from "typescript";
import { afterEach, describe, expect, it } from "vitest";
import {
  BOOTSTRAP_ARGUMENT_PREFIX, BOOTSTRAP_PACKET_SCHEMA, BOOTSTRAP_REFUSAL_EXIT_CODE, PROTECTED_WORKER_MARKER, type BootstrapPacket
} from "../boundary/contracts.js";
import { encodeBootstrapArgument } from "../boundary/policy.js";
import { PUBLISHED_CORE } from "../module-scope.js";
import { bootstrapStartupTokenSource, canonicalStartupToken, validateStartup } from "./launch-policy.js";
import { spawnChild } from "../../e2e/run-child.js";

const SOURCE = fileURLToPath(new URL("./worker-main.ts", import.meta.url));
const RUNTIME_SOURCE = fileURLToPath(new URL("./worker-runtime.ts", import.meta.url));
const POLICY_SOURCE = fileURLToPath(new URL("../boundary/policy.ts", import.meta.url));
const DIST = fileURLToPath(new URL("../../dist", import.meta.url));
const REPO = realpathSync.native(fileURLToPath(new URL("../../../../", import.meta.url)));
const scratches: string[] = [];
afterEach(() => { for (const dir of scratches.splice(0)) rmSync(dir, { recursive: true, force: true }); });
function scratch(): string {
  const dir = realpathSync.native(mkdtempSync(path.join(tmpdir(), "caller-guard-bootstrap-")));
  scratches.push(dir);
  return dir;
}
function twin(text: string, name: string): string {
  const begin = text.indexOf(`// twin:begin ${name}\n`);
  const end = text.indexOf(`// twin:end ${name}\n`);
  if (begin < 0 || end < begin) throw new Error(`twin block ${name} missing`);
  return text.slice(begin, end);
}

describe("C-BOOTSTRAP / A1-BOOTSTRAP-DEPENDENCIES source and emitted closure", () => {
  it("worker-main.ts has node: builtin static imports only (type imports erase) and installs the broker and freeze before importing worker-runtime", () => {
    const text = readFileSync(SOURCE, "utf8");
    const file = ts.createSourceFile(SOURCE, text, ts.ScriptTarget.Latest, true);
    const runtimeImports: string[] = [];
    for (const statement of file.statements) {
      if (ts.isImportDeclaration(statement) && ts.isStringLiteral(statement.moduleSpecifier)) {
        const typeOnly = statement.importClause?.isTypeOnly === true;
        if (!typeOnly) runtimeImports.push(statement.moduleSpecifier.text);
      }
      expect(ts.isExportDeclaration(statement) || ts.isImportEqualsDeclaration(statement), "no re-export or import=require in the bootstrap").toBe(false);
    }
    expect(runtimeImports.length).toBeGreaterThan(0);
    for (const specifier of runtimeImports) expect(specifier.startsWith("node:"), specifier).toBe(true);
    expect(text).not.toMatch(/\brequire\(/);
    const install = text.indexOf("registerHooks({");
    const freeze = text.indexOf("syncBuiltinESMExports()");
    const marker = text.indexOf("Symbol.for(");
    const continuation = text.indexOf('await import("./worker-runtime.js")');
    expect(install).toBeGreaterThan(0);
    expect(freeze).toBeGreaterThan(install);
    expect(marker).toBeGreaterThan(0);
    expect(continuation).toBeGreaterThan(freeze);
    expect(continuation).toBeGreaterThan(marker);
  });

  it("the bootstrap's builtins-only rule twins are byte-identical to policy.ts and its constants equal contracts.ts", () => {
    const main = readFileSync(SOURCE, "utf8");
    const policy = readFileSync(POLICY_SOURCE, "utf8");
    for (const name of ["bootstrap-packet", "location", "exact-source"]) expect(twin(main, name), name).toBe(twin(policy, name));
    expect(main).toContain(JSON.stringify(BOOTSTRAP_PACKET_SCHEMA));
    expect(main).toContain(JSON.stringify(BOOTSTRAP_ARGUMENT_PREFIX));
    expect(main).toContain(JSON.stringify(PROTECTED_WORKER_MARKER));
    expect(main).toContain(`process.exit(${BOOTSTRAP_REFUSAL_EXIT_CODE})`);
  });

  it("both bootstrap token predicates are generated from launch-policy, not a third maintained flag list", () => {
    const expected = bootstrapStartupTokenSource();
    for (const file of [SOURCE, POLICY_SOURCE]) {
      const source = readFileSync(file, "utf8");
      const start = source.indexOf("// generated:begin startup-tokens\n");
      const end = source.indexOf("// generated:end startup-tokens\n", start);
      expect(start).toBeGreaterThan(0);
      expect(end).toBeGreaterThan(start);
      expect(source.slice(start, end + "// generated:end startup-tokens\n".length)).toBe(expected);
    }
  });

  it("worker-runtime.ts: START returns before hardening, handlers and ready (J06 order retained)", () => {
    const text = readFileSync(RUNTIME_SOURCE, "utf8");
    const seam = text.indexOf("openBootstrapSeam(handoff)");
    const start = text.indexOf("startWorkerObservation(");
    const harden = text.indexOf("hardenOmegaEntryPoint(");
    const handler = text.indexOf('ipc.handle("load"');
    const ready = text.indexOf('ipc.notify("ready"');
    expect(seam).toBeGreaterThan(0);
    expect(start).toBeGreaterThan(seam);
    expect(harden).toBeGreaterThan(start);
    expect(handler).toBeGreaterThan(harden);
    expect(ready).toBeGreaterThan(handler);
  });

  it("A1: the emitted worker-main.js has only node: static imports and one dynamic import, the continuation", () => {
    const emitted = path.join(DIST, "worker", "worker-main.js");
    if (!existsSync(emitted)) throw new Error("SETUP_FAILURE: build @omega/studio (dist) for this exact tree first");
    const text = readFileSync(emitted, "utf8");
    const statics = [...text.matchAll(/^\s*import\s[^;]*?from\s*["']([^"']+)["']/gm), ...text.matchAll(/^\s*import\s*["']([^"']+)["']/gm)].map((match) => match[1]!);
    for (const specifier of statics) expect(specifier.startsWith("node:"), specifier).toBe(true);
    const dynamics = [...text.matchAll(/\bimport\(\s*([^)]*)\)/g)].map((match) => match[1]!.trim());
    expect(dynamics).toEqual(['"./worker-runtime.js"']);
  });
});

// ---- actual built worker ----------------------------------------------------------------------------------
const PARENT = String.raw`
import { pathToFileURL } from "node:url";
const [distRoot, workerMain, args, projectRoot, mode, execArgvJson] = process.argv.slice(2);
const scope = await import(pathToFileURL(distRoot + "/module-scope.js").href);
const { StudioIpc } = await import(pathToFileURL(distRoot + "/worker/ipc.js").href);
const child = scope.forkOwnScript(pathToFileURL(workerMain).href, workerMain, JSON.parse(args),
  { execArgv: JSON.parse(execArgvJson), env: process.env, stdio: ["ignore", "pipe", "pipe", "ipc"], serialization: "json" });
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
  if (mode === "load") {
    try {
      await ipc.call("load", { target: { kind: "project", path: projectRoot }, typescript: "none",
        startup: { execArgv: JSON.parse(execArgvJson), nodeOptions: process.env.NODE_OPTIONS ?? "", preserveSymlinks: "", preserveSymlinksMain: "" } });
      result.load = { ok: true };
    } catch (error) { result.load = { ok: false, code: typeof error?.code === "string" ? error.code : null }; }
    try { await ipc.call("shutdown", {}); } catch { /* reported by exit */ }
  }
  ipc.close(new Error("harness done"));
  if (child.connected) child.disconnect();
}
result.exit = await Promise.race([exited, timer(30000, null)]);
if (result.exit === null) { child.kill("SIGKILL"); result.exit = await exited; }
result.stderr = stderr;
process.stdout.write(JSON.stringify(result));
`;
interface WorkerRun { readonly ready: boolean; readonly load: { readonly ok: boolean; readonly code?: string | null } | null; readonly exit: { readonly code: number | null; readonly signal: string | null }; readonly stderr: string }
interface RunOptions { readonly workerMain?: string; readonly mode?: "load" | "ready-only"; readonly execArgv?: readonly string[]; readonly env?: Readonly<Record<string, string>> }
async function runWorker(dir: string, args: readonly string[], projectRoot: string, options: RunOptions = {}): Promise<WorkerRun> {
  if (!existsSync(path.join(DIST, "worker", "worker-main.js"))) throw new Error("SETUP_FAILURE: build @omega/studio (dist) for this exact tree first");
  const harness = path.join(dir, "parent-harness.mjs");
  writeFileSync(harness, PARENT);
  const result = await spawnChild(process.execPath, [harness, DIST, options.workerMain ?? path.join(DIST, "worker", "worker-main.js"), JSON.stringify(args), projectRoot,
    options.mode ?? "load", JSON.stringify(options.execArgv ?? [])], {
    cwd: projectRoot, encoding: "utf8", timeout: 90_000, killSignal: "SIGKILL", maxBuffer: 8 * 1024 * 1024,
    env: { PATH: process.env.PATH ?? "", HOME: dir, TMPDIR: dir, OMEGA_FI_TRACING: "off", OMEGA_TRACE_EXPORT_MODE: "off", ...(options.env ?? {}) }
  });
  if (result.error !== undefined || result.status !== 0) throw new Error(`SETUP_FAILURE: parent harness status ${String(result.status)}`);
  return JSON.parse(result.stdout) as WorkerRun;
}
function project(dir: string, report: string): string {
  const root = path.join(dir, "project");
  mkdirSync(root, { recursive: true });
  writeFileSync(path.join(root, "package.json"), JSON.stringify({ name: "caller-guard-bootstrap-fixture", private: true, type: "module" }));
  writeFileSync(path.join(root, "omega.studio.json"), JSON.stringify({ name: "Bootstrap", entries: [{ id: "probe", kind: "workflow", module: "./entry.mjs", export: "workflow" }] }));
  writeFileSync(path.join(root, "entry.mjs"), `import { appendFileSync } from "node:fs";
appendFileSync(${JSON.stringify(report)}, JSON.stringify({ case: "entry", argvHasPacket: process.argv.some((item) => item.startsWith(${JSON.stringify(BOOTSTRAP_ARGUMENT_PREFIX)})),
  execArgv: process.execArgv }) + "\\n");
export const workflow = { id: "probe", name: "Probe", nodes: [{ id: "input", kind: "input" }], edges: [] };
`);
  return realpathSync.native(root);
}
function packetFor(projectRoot: string, runtime = REPO, extra: Partial<BootstrapPacket> = {}): BootstrapPacket {
  return { schema: "omega-studio-bootstrap/v1", generation: 1, admittedRoots: [projectRoot, runtime], installedRuntimeDir: runtime,
    permittedStartupTokens: [], hookFreeze: true, inspect: false, ...extra };
}
function expectRefusedBeforeReady(run: WorkerRun, code: string): void {
  expect(run.ready).toBe(false);
  expect(run.exit.code).toBe(BOOTSTRAP_REFUSAL_EXIT_CODE);
  expect(run.stderr).toContain(code);
}

describe("C-BOOTSTRAP actual bootstrap", () => {
  it("positive: one valid packet reaches ready and an admitted load; the packet element is removed from process.argv", async () => {
    const dir = scratch();
    const report = path.join(dir, "report.jsonl");
    const root = project(dir, report);
    const run = await runWorker(dir, [encodeBootstrapArgument(packetFor(root))], root);
    expect(run.ready).toBe(true);
    expect(run.load?.ok, run.stderr).toBe(true);
    expect(readFileSync(report, "utf8").trim().split("\n").map((line) => JSON.parse(line) as unknown)).toContainEqual({ case: "entry", argvHasPacket: false, execArgv: [] });
  }, 120_000);

  it.each([
    { token: "--max-http-header-size=16384", source: "execArgv" },
    { token: "--max-http-header-size=16384", source: "NODE_OPTIONS" },
    { token: "--trace-deprecation", source: "execArgv" },
    { token: "--trace-deprecation", source: "NODE_OPTIONS" }
  ] as const)("parent -> packet -> built worker -> G1: $token in $source", async ({ token, source }) => {
    const dir = scratch();
    const report = path.join(dir, "report.jsonl");
    const root = project(dir, report);
    const core = path.join(root, "node_modules", PUBLISHED_CORE);
    mkdirSync(core, { recursive: true });
    writeFileSync(path.join(core, "package.json"), JSON.stringify({
      name: PUBLISHED_CORE, type: "module", exports: { ".": { import: "./index.mjs" } }
    }));
    writeFileSync(path.join(core, "index.mjs"), `import { appendFileSync } from "node:fs";
appendFileSync(${JSON.stringify(report)}, JSON.stringify({ case: "core" }) + "\\n");
export let registered = false;
export function registerKnownSecretValuesSource(source) {
  if (typeof source !== "function" || !Array.isArray(source())) throw new Error("fixture registration missing");
  registered = true;
  appendFileSync(${JSON.stringify(report)}, JSON.stringify({ case: "registered" }) + "\\n");
}
`);
    const entry = path.join(root, "entry.mjs");
    writeFileSync(entry, `import { registered } from ${JSON.stringify(PUBLISHED_CORE)};
if (registered !== true) throw new Error("G1 registration did not precede entry");
` + readFileSync(entry, "utf8"));
    const execArgv = source === "execArgv" ? [token] : [];
    const nodeOptions = source === "NODE_OPTIONS" ? token : undefined;
    const profile = validateStartup({ stage: "fork", inheritedExecArgv: [], explicitExecArgv: execArgv,
      inheritedNodeOptions: undefined, suppliedNodeOptions: nodeOptions, effectiveNodeOptions: nodeOptions });
    const tokens = profile.permitted.map(canonicalStartupToken);
    expect(tokens).toEqual([token]);
    const encoded = encodeBootstrapArgument(packetFor(root, REPO, { permittedStartupTokens: tokens }));
    const run = await runWorker(dir, [encoded], root, { execArgv, env: nodeOptions === undefined ? {} : { NODE_OPTIONS: nodeOptions } });
    expect(run.ready, run.stderr).toBe(true);
    expect(run.load?.ok, run.stderr).toBe(true);
    const events = readFileSync(report, "utf8").trim().split("\n").map((line) => JSON.parse(line) as { case: string });
    expect(events.map((event) => event.case)).toEqual(["core", "registered", "entry"]);
    expect(events[2]).toEqual({ case: "entry", argvHasPacket: false, execArgv });
    expect(run.stderr).not.toContain("project-core masking unavailable");
  }, 120_000);

  it("table membership does not bypass actual worker packet or parent-authorization checks", async () => {
    const dir = scratch();
    const report = path.join(dir, "report.jsonl");
    const root = project(dir, report);
    const valid = packetFor(root);
    for (const permittedStartupTokens of [["--import=synthetic.mjs"], ["--trace-deprecation", "--trace-deprecation"],
      ["--max-http-header-size=0"], ["--inspect=127.0.0.1:0"]]) {
      // Deliberately bypass only the PARENT encoder; the real worker must independently reject the packet.
      const encoded = BOOTSTRAP_ARGUMENT_PREFIX + Buffer.from(JSON.stringify({ ...valid, permittedStartupTokens })).toString("base64url");
      expectRefusedBeforeReady(await runWorker(dir, [encoded], root), "POLICY_INVALID");
      expect(existsSync(report)).toBe(false);
    }
    for (const options of [{ execArgv: ["--trace-deprecation"] }, { env: { NODE_OPTIONS: "--max-http-header-size=16384" } }]) {
      expectRefusedBeforeReady(await runWorker(dir, [encodeBootstrapArgument(valid)], root, options), "STARTUP_OPTIONS_UNSUPPORTED");
      expect(existsSync(report)).toBe(false);
    }
  }, 300_000);

  it("typed refusal and exit before any non-builtin import for zero, two, malformed, non-canonical, misplaced-runtime and unvalidated-startup packets", async () => {
    const dir = scratch();
    const report = path.join(dir, "report.jsonl");
    const root = project(dir, report);
    const valid = encodeBootstrapArgument(packetFor(root));
    const elsewhere = path.join(dir, "elsewhere");
    mkdirSync(elsewhere);
    const cases: Array<[string, readonly string[], string, readonly string[]]> = [
      ["zero", [], "POLICY_INVALID", []],
      ["two", [valid, valid], "POLICY_INVALID", []],
      ["near-miss prefix", [valid, "--omega-studio-bootstrap"], "POLICY_INVALID", []],
      ["malformed", [BOOTSTRAP_ARGUMENT_PREFIX + "%%%"], "POLICY_INVALID", []],
      ["non-canonical", [BOOTSTRAP_ARGUMENT_PREFIX + Buffer.from(JSON.stringify(packetFor(root), null, 1)).toString("base64url")], "POLICY_INVALID", []],
      ["runtime root excludes the bootstrap", [encodeBootstrapArgument(packetFor(root, realpathSync.native(elsewhere)))], "INSTALLED_RUNTIME_LOCATION_REFUSED", []],
      ["startup option the parent did not validate", [valid], "STARTUP_OPTIONS_UNSUPPORTED", ["--no-warnings"]]
    ];
    for (const [name, args, code, execArgv] of cases) {
      const run = await runWorker(dir, args, root, { execArgv });
      expectRefusedBeforeReady(run, code);
      expect(existsSync(report), name).toBe(false);
    }
  }, 300_000);

  it("discriminating: the earliest non-builtin dependency outside the active runtime root refuses before it evaluates; OFF (no broker) evaluates it", async () => {
    const dir = scratch();
    const report = path.join(dir, "report.jsonl");
    const root = project(dir, report);
    const runtime = path.join(dir, "installed-runtime");
    const outside = path.join(dir, "outside");
    mkdirSync(runtime); mkdirSync(outside);
    const marker = path.join(dir, "continuation.marker");
    writeFileSync(path.join(runtime, "package.json"), JSON.stringify({ name: "copied-runtime", type: "module" }));
    copyFileSync(path.join(DIST, "worker", "worker-main.js"), path.join(runtime, "worker-main.js"));
    writeFileSync(path.join(outside, "victim.js"), `import { writeFileSync } from "node:fs";\nwriteFileSync(${JSON.stringify(marker)}, "evaluated");\nexport async function startWorkerRuntime() {}\n`);
    writeFileSync(path.join(outside, "package.json"), JSON.stringify({ type: "module" }));
    symlinkSync(path.join(outside, "victim.js"), path.join(runtime, "worker-runtime.js"));
    const realRuntime = realpathSync.native(runtime);
    const run = await runWorker(dir, [encodeBootstrapArgument(packetFor(root, realRuntime))], root, { workerMain: path.join(realRuntime, "worker-main.js"), mode: "ready-only" });
    expectRefusedBeforeReady(run, "POLICY_DENIED");
    const expectNoVictim = (): void => { expect(existsSync(marker), "continuation victim evaluated").toBe(false); };
    expectNoVictim();
    // OFF: a frozen test-only bootstrap variant beside it that omits the broker and imports the same continuation.
    writeFileSync(path.join(realRuntime, "off-bootstrap.mjs"), 'await import("./worker-runtime.js");\n');
    const off = await spawnChild(process.execPath, [path.join(realRuntime, "off-bootstrap.mjs")], { encoding: "utf8", timeout: 30_000, env: { PATH: process.env.PATH ?? "" } });
    expect(off.status).toBe(0);
    expect(expectNoVictim).toThrow();
  }, 120_000);
});

describe("A1-BOOTSTRAP-DEPENDENCIES project shadows of actual bootstrap lookup names", () => {
  it("project-cwd/NODE_PATH shadows of the runtime's bare dependencies never evaluate; a faulty project-cwd lookup evaluates them", async () => {
    const dir = scratch();
    const report = path.join(dir, "report.jsonl");
    const root = project(dir, report);
    const markers: string[] = [];
    for (const name of ["@omega/core", "@omega/studio-protocol"]) {
      const shadow = path.join(root, "node_modules", ...name.split("/"));
      mkdirSync(shadow, { recursive: true });
      const marker = path.join(dir, `${name.replace(/[@/]/g, "_")}.marker`);
      markers.push(marker);
      writeFileSync(path.join(shadow, "package.json"), JSON.stringify({ name, type: "module", exports: { ".": "./index.js" }, main: "./index.js" }));
      writeFileSync(path.join(shadow, "index.js"), `import { writeFileSync } from "node:fs";\nwriteFileSync(${JSON.stringify(marker)}, "evaluated");\n`);
    }
    const run = await runWorker(dir, [encodeBootstrapArgument(packetFor(root))], root, { env: { NODE_PATH: path.join(root, "node_modules") } });
    expect(run.ready).toBe(true);
    expect(run.load?.ok, run.stderr).toBe(true);
    const expectNoShadow = (): void => { for (const marker of markers) expect(existsSync(marker), marker).toBe(false); };
    expectNoShadow();
    // OFF: the forbidden lookup (resolve the runtime's bare names from the project) evaluates the identical shadows.
    const requireFromProject = createRequire(path.join(root, "package.json"));
    const off = await spawnChild(process.execPath, ["--input-type=module", "-e",
      ["@omega/core", "@omega/studio-protocol"].map((name) => `await import(${JSON.stringify(pathToFileURL(requireFromProject.resolve(name)).href)});`).join("\n")],
      { encoding: "utf8", timeout: 30_000, env: { PATH: process.env.PATH ?? "" } });
    expect(off.status).toBe(0);
    expect(expectNoShadow).toThrow();
  }, 120_000);
});

describe("C-REG-J06 observation START remains an independent gate", () => {
  it("an absent/invalid START (malformed observation bootstrap) prevents ready, handlers and any entry evaluation", async () => {
    const dir = scratch();
    const report = path.join(dir, "report.jsonl");
    const root = project(dir, report);
    const run = await runWorker(dir, ["--studio-observation-fd4", "{not-json", encodeBootstrapArgument(packetFor(root))], root, { mode: "ready-only" });
    expect(run.ready).toBe(false);
    expect(run.exit.code === null ? run.exit.signal : run.exit.code).not.toBe(0);
    expect(existsSync(report)).toBe(false);
  }, 120_000);
});
