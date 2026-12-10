// Caller-guard B2 parent REDs (ledger L04/L06, fi-security L04 addendum-1): the protected worker never evaluates a
// preload. Real forks of a package-local fixture worker (or the BUILT worker entry where a real project load is the
// point); synthetic environments only, never the runner's own variables or keys. Every refusal case also proves no
// worker was started; every NEW_BOUNDARY negative has an OFF control that feeds the identical marked preload to a
// launcher without the check and requires the SAME no-evaluation assertion to fail.
import { fork, type ChildProcess } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { StudioWorkerHost } from "./host.js";
import { spawnStudioWorker } from "./spawn.js";
import { STUDIO_STRIP_TYPES_NODE, versionAtLeast } from "./typescript.js";
import { spawnChild } from "../../e2e/run-child.js";

interface FixtureReport {
  readonly pid: number;
  readonly execPath: string;
  readonly execArgv: readonly string[];
  readonly bootstrapCount: number;
  readonly packet: null | string | Readonly<Record<string, unknown>>;
  readonly nodeOptions: string | null;
  readonly envDigests: Readonly<Record<string, string>>;
  readonly events: readonly { readonly name: string; readonly detail?: unknown }[];
}
interface Refusal {
  readonly kind?: unknown;
  readonly code?: unknown;
  readonly option?: unknown;
  readonly stage?: unknown;
  readonly source?: unknown;
  readonly message?: unknown;
}
interface Markers {
  readonly cjs: string;
  readonly mjsUrl: string;
  readonly loaderUrl: string;
  readonly file: string;
}
type SpawnOptions = Parameters<typeof spawnStudioWorker>[0];

const fixture = fileURLToPath(new URL("./caller-guard-launch.fixture.mjs", import.meta.url));
const builtSpawn = fileURLToPath(new URL("../../dist/worker/spawn.js", import.meta.url));
const builtWorker = fileURLToPath(new URL("../../dist/worker/worker-main.js", import.meta.url));
const nativeStrip = versionAtLeast(process.versions.node, STUDIO_STRIP_TYPES_NODE);
const roots: string[] = [];
const children: ChildProcess[] = [];
const hosts: StudioWorkerHost[] = [];

afterEach(async () => {
  for (const host of hosts.splice(0)) await host.close().catch(() => undefined);
  for (const child of children.splice(0)) if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function scratch(): string {
  const root = realpathSync(mkdtempSync(path.join(tmpdir(), "omega-cg-startup-")));
  roots.push(root);
  return root;
}
const digest = (value: string): string => createHash("sha256").update(value).digest("hex");

/** Synthetic only: no runner variables, no inherited NODE_OPTIONS (the vitest sign-in guard), no real keys. */
function syntheticEnv(root: string, extra: Readonly<Record<string, string>> = {}): NodeJS.ProcessEnv {
  return {
    HOME: root, USERPROFILE: root, TMPDIR: root, OMEGA_HOME: root, OMEGA_FI_TRACING: "off", OMEGA_TRACE_EXPORT_MODE: "off",
    CALLER_GUARD_REPORT_DIR: root, CALLER_GUARD_MARKER: path.join(root, "preload-marker.txt"), KI09_FAKE_USER: "KI09_FAKE_USER_VALUE", ...extra
  };
}
function hostContext(generation: number = 1): { readonly generationId: string; readonly signal: AbortSignal; readonly sessionRevision: number } {
  return { generationId: String(generation), signal: new AbortController().signal, sessionRevision: 0 };
}
function plantMarkers(root: string): Markers {
  const cjs = path.join(root, "marker-preload.cjs");
  const mjs = path.join(root, "marker-preload.mjs");
  const loader = path.join(root, "marker-loader.mjs");
  writeFileSync(cjs, "require(\"node:fs\").appendFileSync(process.env.CALLER_GUARD_MARKER, \"preload:\" + process.pid + \"\\n\");\n");
  writeFileSync(mjs, "import { appendFileSync } from \"node:fs\";\nappendFileSync(process.env.CALLER_GUARD_MARKER, \"preload:\" + process.pid + \"\\n\");\n");
  writeFileSync(loader, "import { appendFileSync } from \"node:fs\";\nappendFileSync(process.env.CALLER_GUARD_MARKER, \"loader:\" + process.pid + \"\\n\");\n" +
    "export async function resolve(specifier, context, next) { return next(specifier, context); }\n");
  return { cjs, mjsUrl: pathToFileURL(mjs).href, loaderUrl: pathToFileURL(loader).href, file: path.join(root, "preload-marker.txt") };
}
/** The SAME no-evaluation assertion for ON and OFF: true only when no marked preload ran in any process. */
function noPreloadEvaluated(markerFile: string): boolean {
  return !existsSync(markerFile) || readFileSync(markerFile, "utf8").trim() === "";
}
function markerPids(markerFile: string): number[] {
  if (!existsSync(markerFile)) return [];
  return readFileSync(markerFile, "utf8").split("\n").filter((line) => line !== "").map((line) => Number(line.split(":")[1]));
}
function workerReports(root: string): string[] {
  return readdirSync(root).filter((name) => name.startsWith("worker-") && name.endsWith(".json"));
}
function readReport(root: string, pid: number): FixtureReport {
  return JSON.parse(readFileSync(path.join(root, `worker-${pid}.json`), "utf8")) as FixtureReport;
}
async function startFixture(root: string, options: Readonly<Record<string, unknown>> = {}): Promise<{ readonly report: FixtureReport; readonly child: ChildProcess }> {
  const worker = await spawnStudioWorker({
    entry: fixture, target: { kind: "project", path: root }, typescript: { loader: "none", execArgv: [] }, timeoutMs: 10_000,
    env: syntheticEnv(root), ...hostContext(), ...options
  } as unknown as SpawnOptions, () => undefined);
  children.push(worker.child);
  return { report: (worker.project as unknown as { readonly report: FixtureReport }).report, child: worker.child };
}
async function refusalOf(promise: Promise<unknown>): Promise<Refusal> {
  try {
    const started = await promise as { readonly child?: ChildProcess } | undefined;
    if (started?.child !== undefined) children.push(started.child);
  } catch (error) { return error as Refusal; }
  throw new Error("expected a typed Studio refusal before fork, but the worker started");
}
async function refusedSpawn(root: string, options: Readonly<Record<string, unknown>>): Promise<{ readonly refusal: Refusal; readonly prepared: number }> {
  let prepared = 0;
  const refusal = await refusalOf(spawnStudioWorker({
    entry: fixture, target: { kind: "project", path: root }, typescript: { loader: "none", execArgv: [] }, timeoutMs: 10_000,
    env: syntheticEnv(root), ...hostContext(), ...options
  } as unknown as SpawnOptions, () => { prepared += 1; }));
  return { refusal, prepared };
}
function expectTypedRefusal(refusal: Refusal, code: string, option: string, operands: readonly string[] = []): void {
  expect(refusal.kind).toBe("StudioBoundaryRefusal");
  expect(refusal.code).toBe(code);
  expect(refusal.option).toBe(option);
  const message = String(refusal.message ?? "");
  expect(message).toContain(option);
  for (const operand of operands) expect(message.includes(operand), "a refusal names the option, never its operand").toBe(false);
}
async function waitForExitOrReady(child: ChildProcess, ms: number): Promise<void> {
  await new Promise<void>((resolve) => {
    const timer = setTimeout(resolve, ms);
    child.once("exit", () => { clearTimeout(timer); resolve(); });
    child.on("message", (message: unknown) => {
      if ((message as { readonly m?: unknown } | null)?.m === "ready") { clearTimeout(timer); resolve(); }
    });
  });
}
function requireBuilt(file: string): void {
  expect(existsSync(file), `build @omega/studio before the real-worker controls (${file})`).toBe(true);
}

describe("C-PRELOAD: execution-capable startup options never reach the protected worker", () => {
  const cases: readonly (readonly [string, (m: Markers) => Readonly<Record<string, unknown>>, string, (m: Markers) => readonly string[]])[] = [
    ["execArgv --import", (m) => ({ execArgv: ["--import", m.mjsUrl] }), "--import", (m) => [m.mjsUrl]],
    ["execArgv --require", (m) => ({ execArgv: ["--require", m.cjs] }), "--require", (m) => [m.cjs]],
    ["execArgv -r", (m) => ({ execArgv: ["-r", m.cjs] }), "-r", (m) => [m.cjs]],
    ["execArgv --require=", (m) => ({ execArgv: [`--require=${m.cjs}`] }), "--require", (m) => [m.cjs]],
    ["execArgv --loader", (m) => ({ execArgv: ["--loader", m.loaderUrl] }), "--loader", (m) => [m.loaderUrl]],
    ["execArgv --experimental-loader=", (m) => ({ execArgv: [`--experimental-loader=${m.loaderUrl}`] }), "--experimental-loader", (m) => [m.loaderUrl]],
    ["NODE_OPTIONS --require", (m) => ({ env: syntheticEnv(path.dirname(m.file), { NODE_OPTIONS: `--require "${m.cjs}"` }) }), "--require", (m) => [m.cjs]],
    ["NODE_OPTIONS --import=", (m) => ({ env: syntheticEnv(path.dirname(m.file), { NODE_OPTIONS: `--import=${m.mjsUrl}` }) }), "--import", (m) => [m.mjsUrl]],
    ["NODE_OPTIONS -r", (m) => ({ env: syntheticEnv(path.dirname(m.file), { NODE_OPTIONS: `-r "${m.cjs}"` }) }), "-r", (m) => [m.cjs]],
    ["NODE_OPTIONS permitted + forbidden", (m) => ({ env: syntheticEnv(path.dirname(m.file), { NODE_OPTIONS: `--max-old-space-size=64 --require "${m.cjs}"` }) }), "--require", (m) => [m.cjs]]
  ];
  it.each(cases)("C-PRELOAD-N %s is refused before fork and the marked preload never evaluates", async (_label, build, option, operands) => {
    const root = scratch();
    const m = plantMarkers(root);
    const { refusal, prepared } = await refusedSpawn(root, build(m));
    expectTypedRefusal(refusal, "STARTUP_PRELOAD_FORBIDDEN", option, operands(m));
    expect(prepared, "spawn prepares the channel only after fork").toBe(0);
    expect(workerReports(root)).toEqual([]);
    expect(noPreloadEvaluated(m.file)).toBe(true);
  }, 20_000);

  it("C-PRELOAD-N OFF control: a launcher without the startup check evaluates the identical preload and the SAME assertion fails", async () => {
    const root = scratch();
    const m = plantMarkers(root);
    const child = fork(fixture, [], { execPath: process.execPath, execArgv: ["--require", m.cjs], env: syntheticEnv(root), stdio: ["pipe", "pipe", "pipe", "ipc"] });
    children.push(child);
    await waitForExitOrReady(child, 10_000);
    expect(markerPids(m.file)).toContain(child.pid);
    expect(noPreloadEvaluated(m.file)).toBe(false);
  }, 20_000);

  it("C-PRELOAD-N unknown, split and malformed switches fail closed before fork", async () => {
    const root = scratch();
    const cases: readonly (readonly [Readonly<Record<string, unknown>>, string, string])[] = [
      [{ execArgv: ["--expose-gc"] }, "STARTUP_OPTIONS_UNSUPPORTED", "--expose-gc"],
      [{ execArgv: ["--max-old-space-size", "64"] }, "STARTUP_INPUT_AMBIGUOUS", "--max-old-space-size"],
      [{ execArgv: ["--inspect=0.0.0.0:9229"] }, "STARTUP_OPTIONS_UNSUPPORTED", "--inspect"],
      [{ env: syntheticEnv(root, { NODE_OPTIONS: "\"--no-warnings" }) }, "STARTUP_INPUT_AMBIGUOUS", "NODE_OPTIONS"],
      [{ env: syntheticEnv(root, { NODE_OPTIONS: "--unhandled-rejections=crash" }) }, "STARTUP_OPTIONS_UNSUPPORTED", "--unhandled-rejections"]
    ];
    for (const [options, code, option] of cases) {
      const { refusal, prepared } = await refusedSpawn(root, options);
      expectTypedRefusal(refusal, code, option);
      expect(prepared).toBe(0);
    }
    expect(workerReports(root)).toEqual([]);
  }, 30_000);

  it("C-PRELOAD-P permitted non-executable options are retained (not stripped); no preload; the worker runs", async () => {
    const root = scratch();
    const m = plantMarkers(root);
    const { report } = await startFixture(root, {
      execArgv: ["--enable-source-maps"], env: syntheticEnv(root, { NODE_OPTIONS: "--max-old-space-size=64   --no-warnings" })
    });
    expect(report.execPath).toBe(process.execPath);
    expect(report.execArgv).toEqual(["--enable-source-maps"]);
    expect(report.nodeOptions).toBe("--max-old-space-size=64 --no-warnings");
    expect(report.bootstrapCount).toBe(1);
    expect((report.packet as Readonly<Record<string, unknown>>).permittedStartupTokens).toEqual(["--enable-source-maps", "--max-old-space-size=64", "--no-warnings"]);
    expect(noPreloadEvaluated(m.file)).toBe(true);
  }, 20_000);
});

describe("C-INHERITED-PRELOAD: every source of a parent preload is refused, never forwarded", () => {
  it("C-INHERITED-PRELOAD-N caller execArgv and an explicit worker env NODE_OPTIONS refuse with their own source", async () => {
    const root = scratch();
    const m = plantMarkers(root);
    const caller = await refusedSpawn(root, { execArgv: ["--require", m.cjs] });
    expectTypedRefusal(caller.refusal, "STARTUP_PRELOAD_FORBIDDEN", "--require", [m.cjs]);
    expect(caller.refusal.source).toBe("options.execArgv");
    const supplied = await refusedSpawn(root, { env: syntheticEnv(root, { NODE_OPTIONS: `--require "${m.cjs}"` }) });
    expectTypedRefusal(supplied.refusal, "STARTUP_PRELOAD_FORBIDDEN", "--require", [m.cjs]);
    expect(supplied.refusal.source).toBe("supplied.NODE_OPTIONS");
    expect(caller.prepared + supplied.prepared).toBe(0);
    expect(noPreloadEvaluated(m.file)).toBe(true);
  }, 20_000);

  it("C-INHERITED-PRELOAD-N an inherited NODE_OPTIONS (no explicit env) is refused, including this runner's own --import guard", async () => {
    const root = scratch();
    const m = plantMarkers(root);
    const saved = { NODE_OPTIONS: process.env.NODE_OPTIONS, CALLER_GUARD_MARKER: process.env.CALLER_GUARD_MARKER };
    try {
      process.env.CALLER_GUARD_MARKER = m.file;
      process.env.NODE_OPTIONS = `--require "${m.cjs}"`;
      const inherited = await refusedSpawn(root, { env: undefined });
      expectTypedRefusal(inherited.refusal, "STARTUP_PRELOAD_FORBIDDEN", "--require", [m.cjs]);
      expect(inherited.refusal.source).toBe("process.NODE_OPTIONS");
      if (saved.NODE_OPTIONS !== undefined && saved.NODE_OPTIONS.includes("--import")) {
        process.env.NODE_OPTIONS = saved.NODE_OPTIONS;
        const guard = await refusedSpawn(root, { env: undefined });
        expect(guard.refusal.code).toBe("STARTUP_PRELOAD_FORBIDDEN");
        expect(guard.refusal.option).toBe("--import");
      }
    } finally {
      for (const [name, value] of Object.entries(saved)) { if (value === undefined) delete process.env[name]; else process.env[name] = value; }
    }
    expect(workerReports(root)).toEqual([]);
    expect(noPreloadEvaluated(m.file)).toBe(true);
  }, 20_000);

  it("C-INHERITED-PRELOAD-N a parent started with a preload never passes it to the worker (explicit execArgv)", async () => {
    requireBuilt(builtSpawn);
    const root = scratch();
    const m = plantMarkers(root);
    const harness = path.join(root, "parent.mjs");
    writeFileSync(harness, [
      "const [spawnUrl, entry, root] = process.argv.slice(2);",
      "const { spawnStudioWorker } = await import(spawnUrl);",
      "const worker = await spawnStudioWorker({ entry, target: { kind: \"project\", path: root }, typescript: { loader: \"none\", execArgv: [] },",
      "  timeoutMs: 10000, env: { ...process.env }, generationId: \"1\", signal: new AbortController().signal, sessionRevision: 0 }, () => undefined);",
      "worker.ipc.close(new Error(\"done\")); worker.child.kill(\"SIGKILL\");",
      "process.stdout.write(JSON.stringify(worker.project.report), () => process.exit(0));"
    ].join("\n"));
    const result = await spawnChild(process.execPath, ["--require", m.cjs, harness, pathToFileURL(builtSpawn).href, fixture, root], {
      env: syntheticEnv(root), encoding: "utf8", timeout: 30_000, killSignal: "SIGKILL"
    });
    expect(result.status, "the parent harness must start the worker").toBe(0);
    const report = JSON.parse(result.stdout) as FixtureReport;
    expect(report.execArgv).toEqual([]);
    expect(markerPids(m.file), "the parent's own preload ran (disclosed CLI-side residual)").toContain(result.pid);
    expect(markerPids(m.file), "the worker never evaluated the parent's preload").not.toContain(report.pid);
  }, 40_000);

  it("C-INHERITED-PRELOAD-N a host whose worker environment carries a preload refuses before any worker starts", async () => {
    const root = scratch();
    const m = plantMarkers(root);
    const refusal = await refusalOf(StudioWorkerHost.start({
      target: { kind: "project", path: root }, root, workerEntry: fixture, typescript: { loader: "none", execArgv: [] },
      env: syntheticEnv(root, { NODE_OPTIONS: `--import=${m.mjsUrl}` })
    }).then((host) => { hosts.push(host); return host; }));
    expectTypedRefusal(refusal, "STARTUP_PRELOAD_FORBIDDEN", "--import", [m.mjsUrl]);
    expect(workerReports(root)).toEqual([]);
    expect(noPreloadEvaluated(m.file)).toBe(true);
  }, 20_000);

  it("C-INHERITED-PRELOAD-P fresh and restarted workers without a preload run; the generation increases; user env stays", async () => {
    const root = scratch();
    const m = plantMarkers(root);
    const host = await StudioWorkerHost.start({
      target: { kind: "project", path: root }, root, workerEntry: fixture, typescript: { loader: "none", execArgv: [] }, env: syntheticEnv(root), graceMs: 0
    });
    hosts.push(host);
    const first = readReport(root, host.info().pid!);
    await host.reload(["entry.mjs"]);
    const second = readReport(root, host.info().pid!);
    expect(host.info().generation).toBe(2);
    expect(first.pid).not.toBe(second.pid);
    for (const [report, generation] of [[first, 1], [second, 2]] as const) {
      expect(report.execArgv).toEqual([]);
      expect(report.envDigests.KI09_FAKE_USER).toBe(digest("KI09_FAKE_USER_VALUE"));
      expect((report.packet as Readonly<Record<string, unknown>>).generation).toBe(generation);
    }
    expect(noPreloadEvaluated(m.file)).toBe(true);
  }, 30_000);
});

describe("C-TS: TypeScript support adds no preload", () => {
  it("C-TS-N an explicit required preload is a typed refusal before fork", async () => {
    const root = scratch();
    const m = plantMarkers(root);
    const data = `data:text/javascript,${encodeURIComponent("import{appendFileSync}from\"node:fs\";appendFileSync(process.env.CALLER_GUARD_MARKER,\"ts-preload:\"+process.pid+\"\\n\")")}`;
    for (const typescript of [{ loader: "tsx", execArgv: ["--import", data] }, { loader: "strip-types", execArgv: ["--require", m.cjs] }]) {
      const { refusal, prepared } = await refusedSpawn(root, { typescript });
      expect(refusal.kind).toBe("StudioBoundaryRefusal");
      expect(refusal.code).toBe("TYPESCRIPT_PRELOAD_REQUIRED");
      expect(prepared).toBe(0);
    }
    expect(workerReports(root)).toEqual([]);
    expect(noPreloadEvaluated(m.file)).toBe(true);
  }, 20_000);

  it("C-TS-N advisory project tsx is not forwarded: no --import, the tsx module never evaluates, the loader label is native", async () => {
    const root = scratch();
    const m = plantMarkers(root);
    const tsx = path.join(root, "node_modules", "tsx", "dist", "esm", "index.mjs");
    mkdirSync(path.dirname(tsx), { recursive: true });
    writeFileSync(tsx, "import { appendFileSync } from \"node:fs\";\nappendFileSync(process.env.CALLER_GUARD_MARKER, \"tsx:\" + process.pid + \"\\n\");\n");
    const { report } = await startFixture(root, { typescript: { loader: "tsx", execArgv: ["--import", pathToFileURL(tsx).href] } });
    expect(report.execArgv).toEqual([]);
    const load = report.events.find((item) => item.name === "load")?.detail as { readonly typescript?: unknown } | undefined;
    expect(load?.typescript).toBe(nativeStrip ? "strip-types" : "none");
    expect(noPreloadEvaluated(m.file)).toBe(true);
  }, 20_000);

  it.skipIf(!nativeStrip)("C-TS-P an erasable TypeScript project loads in the real worker with no preload or strip flag; advisory tsx never evaluates", async () => {
    requireBuilt(builtWorker);
    const root = scratch();
    const m = plantMarkers(root);
    const tsx = path.join(root, "node_modules", "tsx", "dist", "esm", "index.mjs");
    mkdirSync(path.dirname(tsx), { recursive: true });
    writeFileSync(tsx, "import { appendFileSync } from \"node:fs\";\nappendFileSync(process.env.CALLER_GUARD_MARKER, \"tsx:\" + process.pid + \"\\n\");\n");
    // B2 uses Node's native .ts package format, not tsx's format inference. This is an ESM fixture.
    writeFileSync(path.join(root, "package.json"), JSON.stringify({ name: "caller-guard-native-ts", private: true, type: "module" }));
    writeFileSync(path.join(root, "omega.studio.json"), JSON.stringify({ entries: [{ id: "ts", kind: "workflow", module: "./entry.ts", export: "workflow" }] }));
    writeFileSync(path.join(root, "entry.ts"), "const id: string = \"ts-entry\";\nexport const workflow = { id, name: \"TS entry\", nodes: [{ id: \"input\", kind: \"input\" }], edges: [] };\n");
    const host = await StudioWorkerHost.start({
      target: { kind: "project", path: root }, root, workerEntry: builtWorker, env: syntheticEnv(root),
      typescript: { loader: "tsx", execArgv: ["--import", pathToFileURL(tsx).href] }
    });
    hosts.push(host);
    const entry = host.project.entries.find((item) => item.id === "ts");
    expect(entry, "the native TypeScript entry must exist").toBeDefined();
    expect(entry?.loadError).toBeUndefined();
    expect(noPreloadEvaluated(m.file)).toBe(true);
  }, 40_000);
});

describe("C-WORKER: the protected worker loads only what the parent-admitted roots admit", () => {
  function project(root: string, entrySource: string): void {
    writeFileSync(path.join(root, "omega.studio.json"), JSON.stringify({ entries: [{ id: "main", kind: "workflow", module: "./entry.mjs", export: "workflow" }] }));
    writeFileSync(path.join(root, "entry.mjs"), entrySource);
  }
  const workflow = "export const workflow = { id: \"main\", name: \"Main\", nodes: [{ id: \"input\", kind: \"input\" }], edges: [] };\n";

  it("C-WORKER-P a valid project loads a usable entry; reload starts a new worker generation", async () => {
    requireBuilt(builtWorker);
    const root = scratch();
    project(root, workflow);
    const host = await StudioWorkerHost.start({
      target: { kind: "project", path: root }, root, workerEntry: builtWorker, typescript: { loader: "none", execArgv: [] }, env: syntheticEnv(root), graceMs: 0
    });
    hosts.push(host);
    expect(host.project.entries.find((item) => item.id === "main")?.loadError).toBeUndefined();
    const before = host.info();
    await host.reload(["entry.mjs"]);
    const after = host.info();
    expect(after.generation).toBe(before.generation + 1);
    expect(after.pid).not.toBe(before.pid);
    expect(host.project.entries.find((item) => item.id === "main")?.loadError).toBeUndefined();
  }, 40_000);

  it("C-WORKER-N a module outside both admitted roots never evaluates and the worker load rejects with POLICY_DENIED", async () => {
    requireBuilt(builtWorker);
    const root = scratch();
    const outside = scratch();
    const marker = path.join(outside, "victim-marker.txt");
    const victim = path.join(outside, "victim.mjs");
    writeFileSync(victim, `import { appendFileSync } from "node:fs";\nappendFileSync(${JSON.stringify(marker)}, "victim\\n");\nexport const value = 1;\n`);
    project(root, `import ${JSON.stringify(pathToFileURL(victim).href)};\n${workflow}`);
    // B2 fails the whole load closed: no successful project may be published after a denied import.
    // Retain an unexpectedly started host for cleanup before the rejection assertion fails.
    await expect(StudioWorkerHost.start({
      target: { kind: "project", path: root }, root, workerEntry: builtWorker, typescript: { loader: "none", execArgv: [] }, env: syntheticEnv(root)
    }).then((host) => { hosts.push(host); return host; })).rejects.toMatchObject({
      name: "StudioBoundaryRefusal", code: "POLICY_DENIED"
    });
    expect(noPreloadEvaluated(marker)).toBe(true);
    // OFF: the identical victim imported without the broker evaluates; the SAME assertion fails.
    const off = await spawnChild(process.execPath, ["--input-type=module", "-e", `await import(${JSON.stringify(pathToFileURL(victim).href)});`], { env: syntheticEnv(outside), encoding: "utf8", timeout: 15_000 });
    expect(off.status).toBe(0);
    expect(noPreloadEvaluated(marker)).toBe(false);
  }, 40_000);
});

describe("C-REG-SECRETS: the existing secret barrier still precedes every entry evaluation", () => {
  it("C-REG-SECRETS a failed barrier keeps the entry unevaluated; a delayed barrier holds evaluation until acknowledged", async () => {
    requireBuilt(builtWorker);
    const root = scratch();
    const marker = path.join(root, "entry-marker.txt");
    writeFileSync(path.join(root, "omega.studio.json"), JSON.stringify({
      env: { KI09_FAKE_MANIFEST: "KI09_FAKE_MANIFEST_VALUE" }, entries: [{ id: "main", kind: "workflow", module: "./entry.mjs", export: "workflow" }]
    }));
    writeFileSync(path.join(root, "entry.mjs"), `import { appendFileSync } from "node:fs";\nappendFileSync(${JSON.stringify(marker)}, "entry\\n");\n` +
      "export const workflow = { id: \"main\", name: \"Main\", nodes: [{ id: \"input\", kind: \"input\" }], edges: [] };\n");
    const base = { entry: builtWorker, target: { kind: "project", path: root }, typescript: { loader: "none", execArgv: [] }, timeoutMs: 20_000, env: syntheticEnv(root) };
    await expect(spawnStudioWorker({ ...base, ...hostContext(1) } as unknown as SpawnOptions, (ipc) => {
      ipc.handle("secrets", async () => { throw new Error("synthetic barrier failure"); });
    })).rejects.toThrow();
    expect(existsSync(marker)).toBe(false);
    let evaluatedBeforeAck = true;
    const worker = await spawnStudioWorker({ ...base, ...hostContext(2) } as unknown as SpawnOptions, (ipc) => {
      ipc.handle("secrets", async () => {
        await new Promise((resolve) => setTimeout(resolve, 300));
        evaluatedBeforeAck = existsSync(marker);
        return null;
      });
    });
    children.push(worker.child);
    expect(evaluatedBeforeAck).toBe(false);
    expect(existsSync(marker)).toBe(true);
  }, 60_000);
});

describe("C-STARTUP-PROFILE: L06 refuse-never-filter grammar at every stage and source", () => {
  const permitted = [
    "--max-old-space-size=4096", "--max-semi-space-size=16", "--enable-source-maps", "--no-warnings", "--no-deprecation", "--trace-warnings", "--trace-uncaught",
    ...["strict", "warn", "none", "throw", "warn-with-error-code"].map((value) => `--unhandled-rejections=${value}`),
    ...["ipv4first", "ipv6first", "verbatim"].map((value) => `--dns-result-order=${value}`)
  ];

  it("C-STARTUP-PROFILE permits exactly the named non-executable options, retains each, and admits Studio's own inspector", async () => {
    const policy = await import("./launch-policy.js");
    const profile = policy.validateStartup({
      stage: "fork", inheritedExecArgv: [], explicitExecArgv: [...permitted, "--stack-size=2000"], inheritedNodeOptions: undefined,
      suppliedNodeOptions: permitted.join(" "), effectiveNodeOptions: permitted.join(" "), studioInspectPort: 0
    });
    expect(profile.id).toBe("L06-v1");
    expect(profile.executableOptions).toBe("refuse");
    expect(profile.unknownOptions).toBe("refuse");
    expect(profile.permitted.filter((option) => option.kind !== "studio-inspect")).toHaveLength(permitted.length * 2 + 1);
    expect(profile.permitted).toContainEqual({ kind: "studio-inspect", host: "127.0.0.1", port: 0 });
    expect(profile.permitted).toContainEqual({ kind: "numeric", name: "--max-old-space-size", value: 4096 });
    expect(profile.permitted).toContainEqual({ kind: "unhandled-rejections", value: "warn-with-error-code" });
    expect(profile.permitted).toContainEqual({ kind: "dns-result-order", value: "ipv6first" });
  });

  it("C-STARTUP-PROFILE refuses executable, aliased, split, attached and unknown options by name, never by operand", async () => {
    const policy = await import("./launch-policy.js");
    const secret = "/synthetic/secret-operand.cjs";
    const cases: readonly (readonly [readonly string[], string, string])[] = [
      [["--require", secret], "STARTUP_PRELOAD_FORBIDDEN", "--require"], [[`--require=${secret}`], "STARTUP_PRELOAD_FORBIDDEN", "--require"],
      [["-r", secret], "STARTUP_PRELOAD_FORBIDDEN", "-r"], [["--import", secret], "STARTUP_PRELOAD_FORBIDDEN", "--import"],
      [["--loader", secret], "STARTUP_PRELOAD_FORBIDDEN", "--loader"], [[`--experimental-loader=${secret}`], "STARTUP_PRELOAD_FORBIDDEN", "--experimental-loader"],
      [[`--experimental_loader=${secret}`], "STARTUP_PRELOAD_FORBIDDEN", "--experimental_loader"], [["--eval", secret], "STARTUP_PRELOAD_FORBIDDEN", "--eval"],
      [["-e", secret], "STARTUP_PRELOAD_FORBIDDEN", "-e"], [["-pe", secret], "STARTUP_PRELOAD_FORBIDDEN", "-pe"],
      [["--input-type=module"], "STARTUP_PRELOAD_FORBIDDEN", "--input-type"], [["--conditions", "development"], "STARTUP_PRELOAD_FORBIDDEN", "--conditions"],
      [["-C", "development"], "STARTUP_PRELOAD_FORBIDDEN", "-C"], [["--experimental-vm-modules"], "STARTUP_PRELOAD_FORBIDDEN", "--experimental-vm-modules"],
      [["--env-file=.env"], "STARTUP_PRELOAD_FORBIDDEN", "--env-file"],
      [["--expose-gc"], "STARTUP_OPTIONS_UNSUPPORTED", "--expose-gc"], [["--inspect=127.0.0.1:9229"], "STARTUP_OPTIONS_UNSUPPORTED", "--inspect"],
      [["--max-old-space-size=0"], "STARTUP_OPTIONS_UNSUPPORTED", "--max-old-space-size"], [["--max-old-space-size=1e3"], "STARTUP_OPTIONS_UNSUPPORTED", "--max-old-space-size"],
      [["--max-old-space-size", "64"], "STARTUP_INPUT_AMBIGUOUS", "--max-old-space-size"], [["--dns-result-order=random"], "STARTUP_OPTIONS_UNSUPPORTED", "--dns-result-order"],
      [["--enable-source-maps=false"], "STARTUP_INPUT_AMBIGUOUS", "--enable-source-maps"], [["--"], "STARTUP_INPUT_AMBIGUOUS", "--"]
    ];
    for (const [tokens, code, option] of cases) {
      let caught: Refusal | undefined;
      try {
        policy.validateStartup({ stage: "fork", inheritedExecArgv: [], explicitExecArgv: tokens, inheritedNodeOptions: undefined, suppliedNodeOptions: undefined, effectiveNodeOptions: undefined });
      } catch (error) { caught = error as Refusal; }
      expect(caught, tokens.join(" ")).toBeDefined();
      expectTypedRefusal(caught!, code, option, [secret]);
      expect(caught!.stage).toBe("fork");
      expect(caught!.source).toBe("options.execArgv");
    }
  });

  it("C-STARTUP-PROFILE parses NODE_OPTIONS as Node does (spaces, quotes) and refuses ambiguity and Node's own NODE_OPTIONS-only refusals", async () => {
    const policy = await import("./launch-policy.js");
    const ok = (value: string) => policy.validateStartup({ stage: "fork", inheritedExecArgv: [], explicitExecArgv: [], inheritedNodeOptions: undefined, suppliedNodeOptions: value, effectiveNodeOptions: value });
    expect(ok("").permitted).toEqual([]);
    expect(ok("   ").permitted).toEqual([]);
    expect(ok("  --no-warnings   \"--trace-warnings\" ").permitted).toEqual([{ kind: "boolean", name: "--no-warnings" }, { kind: "boolean", name: "--trace-warnings" }]);
    const refusals: readonly (readonly [string, string, string])[] = [
      ["\"--no-warnings", "STARTUP_INPUT_AMBIGUOUS", "NODE_OPTIONS"], ["--no-warnings\t--trace-warnings", "STARTUP_INPUT_AMBIGUOUS", "NODE_OPTIONS"],
      ["--require \"a b.cjs\"", "STARTUP_PRELOAD_FORBIDDEN", "--require"], ["--stack-size=900", "STARTUP_OPTIONS_UNSUPPORTED", "--stack-size"],
      ["bare-operand", "STARTUP_INPUT_AMBIGUOUS", "(operand)"]
    ];
    for (const [value, code, option] of refusals) {
      let caught: Refusal | undefined;
      try { ok(value); } catch (error) { caught = error as Refusal; }
      expect(caught, value).toBeDefined();
      expectTypedRefusal(caught!, code, option, value.includes("a b.cjs") ? ["a b.cjs"] : []);
      expect(caught!.source).toBe("supplied.NODE_OPTIONS");
    }
  });

  it("C-STARTUP-PROFILE every stage checks every raw source; a clean effective value cannot hide a forbidden inherited one", async () => {
    const policy = await import("./launch-policy.js");
    const stages = ["cli-start", "fork", "restart", "env-revision"] as const;
    const sources = [
      ["process.execArgv", { inheritedExecArgv: ["--import", "x"] }], ["options.execArgv", { explicitExecArgv: ["--import", "x"] }],
      ["process.NODE_OPTIONS", { inheritedNodeOptions: "--import=x" }], ["supplied.NODE_OPTIONS", { suppliedNodeOptions: "--import=x" }],
      ["effective.NODE_OPTIONS", { effectiveNodeOptions: "--import=x" }]
    ] as const;
    for (const stage of stages) {
      for (const [source, input] of sources) {
        let caught: Refusal | undefined;
        try {
          policy.validateStartup({ stage, inheritedExecArgv: [], explicitExecArgv: [], inheritedNodeOptions: undefined, suppliedNodeOptions: undefined, effectiveNodeOptions: "", ...input });
        } catch (error) { caught = error as Refusal; }
        expect(caught, `${stage} ${source}`).toBeDefined();
        expect(caught!.stage).toBe(stage);
        expect(caught!.source).toBe(source);
        expect(caught!.code).toBe("STARTUP_PRELOAD_FORBIDDEN");
      }
    }
    let cli: Refusal | undefined;
    try { policy.validateCliStartup(["--conditions", "development"], undefined); } catch (error) { cli = error as Refusal; }
    expect(cli?.stage).toBe("cli-start");
    expect(cli?.source).toBe("process.execArgv");
    expect(cli?.option).toBe("--conditions");
    expect(policy.validateCliStartup([], "--max-old-space-size=512").permitted).toEqual([{ kind: "numeric", name: "--max-old-space-size", value: 512 }]);
  });
});
