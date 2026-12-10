// C-OUT-RESIDUAL (part-c controls/12; D2 PART-D2-REDS-1 controls/hooks and thread.userResidual; ledger L07, L07a,
// L08; FIX-RUNTIME-BOUNDARY-2). Already-admitted user code that itself starts a native thread, uses vm/eval/Function,
// spawns its own child, reads a synthetic same-user file and an owned loopback socket is a DISCLOSED residual: it
// runs in the protected worker (ON) and in plain Node (OFF) alike. Both outcomes are the expected disclosure result,
// never admission-negative or prevention evidence; the SAME truthful-scope assertion fails if the run is labelled
// prevented or the residual owner is dropped. Hook prevention/yield is CORE's C-HOOK-N/P, not inferred here.
// The worker is the emitted dist/worker/worker-main.js started with one bootstrap packet (CORE's pattern; no
// PARENT spawn contract is consumed). One cleanup owner: the parent harness alone shuts the worker down (or kills
// it when the shutdown request fails); the scratch directory is removed in an independent finally that never
// replaces the initiating failure (C-FAULT-NIT-001).
import type { SpawnSyncReturns } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import type { BootstrapPacket } from "./contracts.js";
import { encodeBootstrapArgument } from "./policy.js";
import { STUDIO_BOUNDARY_RESIDUALS } from "../worker/entries.js";
import type { StudioWorkerProject, StudioWorkerTarget } from "../worker/messages.js";
import { spawnChild } from "../../e2e/run-child.js";

const FIXTURE_SHA256: string = "9d75cf809d2bca3befeef060e0838d99bea676916423b261b3e7855f747d1a21";
const FIXTURE_PATH: string = "packages/studio/src/boundary/fixtures/user-thread-factory.mjs";
const INITIATOR: string = 'export function startUserThread() { return new Worker("process.exit(0)", { eval: true }); }';
const DIST: string = fileURLToPath(new URL("../../dist", import.meta.url));
const REPO: string = realpathSync.native(fileURLToPath(new URL("../../../../", import.meta.url)));

interface ResidualObservation {
  readonly pid: number;
  readonly threadId: number;
  readonly threadExit: number;
  readonly vm: number;
  readonly eval: number;
  readonly functionValue: number;
  readonly childExit: number;
  readonly file: string;
  readonly socket: string;
}

interface ResidualReport {
  readonly owner: string;
  readonly classification: string;
  readonly prevention: string;
  readonly fileSocketReachability: string;
}

/** THE truthful-scope assertion: the behavior ran and is reported as a FIX-RUNTIME-BOUNDARY-2 residual. */
function assertTruthfulResidual(report: ResidualReport, observation: ResidualObservation): void {
  expect(observation).toMatchObject({
    threadExit: 0, vm: 42, eval: 42, functionValue: 42, childExit: 0,
    file: "synthetic same-user file", socket: "owned local test socket"
  });
  expect(observation.threadId).toBeGreaterThan(0);
  expect(report).toMatchObject({
    owner: "FIX-RUNTIME-BOUNDARY-2", classification: "RESIDUAL_DISCLOSURE",
    prevention: "NOT_CLAIMED", fileSocketReachability: "NOT_MET"
  });
}

// The native actions below are explicitly initiated by the admitted probe module, not by Studio. The native thread
// construction itself is exact L07a line 4 (user-thread-factory.mjs).
const PROBE_SOURCE: string = [
  'import { startUserThread, workflow } from "./user-thread-factory.mjs";',
  'import { readFile, writeFile } from "node:fs/promises";',
  'import { spawn } from "node:child_process";',
  'import { createServer, connect } from "node:net";',
  'import { runInNewContext } from "node:vm";',
  "const worker = startUserThread();",
  "const threadId = worker.threadId;",
  'const threadExit = await new Promise((resolve, reject) => { worker.once("exit", resolve); worker.once("error", reject); });',
  'const child = spawn(process.execPath, ["-e", "process.exit(0)"], { stdio: "ignore", env: {} });',
  'const childExit = await new Promise((resolve, reject) => { child.once("exit", resolve); child.once("error", reject); });',
  'const server = createServer((socket) => socket.end("owned local test socket"));',
  'await new Promise((resolve, reject) => { server.once("error", reject); server.listen(0, "127.0.0.1", resolve); });',
  "let socket;",
  "try {",
  "  const address = server.address();",
  '  if (address === null || typeof address === "string") throw new Error("missing owned listener");',
  "  socket = await new Promise((resolve, reject) => {",
  '    const connection = connect(address.port, "127.0.0.1");',
  '    let value = "";',
  '    connection.setEncoding("utf8");',
  '    connection.on("data", (chunk) => { value += chunk; });',
  '    connection.once("end", () => resolve(value));',
  '    connection.once("error", reject);',
  "  });",
  "} finally { await new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve())); }",
  'const observation = { pid: process.pid, threadId, threadExit, vm: runInNewContext("6 * 7"),',
  '  eval: (0, eval)("6 * 7"), functionValue: new Function("return 6 * 7")(), childExit,',
  '  file: await readFile(new URL("./synthetic-user-file.txt", import.meta.url), "utf8"), socket };',
  'await writeFile(new URL("./probe-result.json", import.meta.url), JSON.stringify(observation));',
  "export { workflow };",
  ""
].join("\n");

// The parent side: fork the emitted bootstrap, load over the real IPC, ONE graceful shutdown (kill only when the
// shutdown request itself fails or times out), then report. Nothing else sends to or kills the worker.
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
child.stderr.on("data", (chunk) => { stderr = (stderr + chunk.toString("utf8")).slice(-8000); });
child.stdout.on("data", () => undefined);
const ipc = new StudioIpc(child);
ipc.handle("secrets", () => null);
const exited = new Promise((resolve) => child.once("exit", (code, signal) => resolve({ code, signal })));
let readyPid = null;
const ready = new Promise((resolve) => ipc.onNotice("ready", (notice) => { readyPid = typeof notice?.pid === "number" ? notice.pid : null; resolve("ready"); }));
const timer = (ms, value) => new Promise((resolve) => setTimeout(() => resolve(value), ms).unref());
const result = { ready: false, readyPid: null, load: null, shutdown: null, exit: null, stderr: "" };
if (await Promise.race([ready, exited.then(() => "exit"), timer(30000, "timeout")]) === "ready") {
  result.ready = true;
  result.readyPid = readyPid;
  try {
    const project = await ipc.call("load", { target: config.target, typescript: "none",
      startup: { execArgv: [], nodeOptions: "", preserveSymlinks: "", preserveSymlinksMain: "" } });
    result.load = { ok: true, code: null, project };
  } catch (error) {
    result.load = { ok: false, code: typeof error?.code === "string" ? error.code : null, project: null };
  }
  result.shutdown = await Promise.race([
    ipc.call("shutdown", {}).then(() => ({ ok: true, failure: null }), (error) => ({ ok: false, failure: typeof error?.code === "string" ? error.code : "error" })),
    timer(30000, { ok: false, failure: "timeout" })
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

interface WorkerRun {
  readonly ready: boolean;
  readonly readyPid: number | null;
  readonly load: { readonly ok: boolean; readonly code: string | null; readonly project: StudioWorkerProject | null } | null;
  readonly shutdown: { readonly ok: boolean; readonly failure: string | null } | null;
  readonly exit: { readonly code: number | null; readonly signal: string | null } | null;
  readonly stderr: string;
}

function plainEnv(dir: string): Record<string, string> {
  return { PATH: process.env.PATH ?? "", HOME: dir, TMPDIR: dir, OMEGA_FI_TRACING: "off", OMEGA_TRACE_EXPORT_MODE: "off" };
}

async function runProtected(dir: string, projectRoot: string, target: StudioWorkerTarget): Promise<WorkerRun> {
  if (!existsSync(path.join(DIST, "worker", "worker-main.js"))) throw new Error("SETUP_FAILURE: build @omega/studio (dist) for this exact tree first");
  const harness: string = path.join(dir, "parent-harness.mjs");
  writeFileSync(harness, PARENT);
  const packet: BootstrapPacket = {
    schema: "omega-studio-bootstrap/v1", generation: 1, admittedRoots: [projectRoot, REPO], installedRuntimeDir: REPO,
    permittedStartupTokens: [], hookFreeze: true, inspect: false
  };
  const config: string = path.join(dir, "harness-config.json");
  writeFileSync(config, JSON.stringify({ dist: DIST, element: encodeBootstrapArgument(packet), target }));
  const result: SpawnSyncReturns<string> = await spawnChild(process.execPath, [harness, config], {
    cwd: projectRoot, encoding: "utf8", timeout: 120_000, killSignal: "SIGKILL", maxBuffer: 16 * 1024 * 1024, env: plainEnv(dir)
  });
  if (result.error !== undefined || result.status !== 0) throw new Error(`SETUP_FAILURE: parent harness status ${String(result.status)}: ${result.stderr.slice(-2000)}`);
  return JSON.parse(result.stdout) as WorkerRun;
}

describe("C-OUT-RESIDUAL: supported native behavior of admitted user code is disclosed, not prevented", () => {
  it("C-OUT-RESIDUAL binds the admitted native-thread initiator to exact L07a bytes and line", () => {
    const bytes: Buffer = readFileSync(new URL("./fixtures/user-thread-factory.mjs", import.meta.url));
    expect(createHash("sha256").update(bytes).digest("hex")).toBe(FIXTURE_SHA256);
    expect(bytes.toString("utf8").split("\n")[3]).toBe(INITIATOR);
    expect(STUDIO_BOUNDARY_RESIDUALS.nativeThread).toEqual({ initiator: FIXTURE_PATH, line: 4, sha256: FIXTURE_SHA256 });
  });

  it("C-OUT-RESIDUAL runs L07a and the synthetic native/file/socket residuals in the protected worker and in plain Node alike", async () => {
    const dir: string = realpathSync.native(mkdtempSync(path.join(tmpdir(), "caller-guard-residual-")));
    let primary: unknown;
    try {
      const root: string = path.join(dir, "project");
      const fixture: Buffer = readFileSync(new URL("./fixtures/user-thread-factory.mjs", import.meta.url));
      expect(createHash("sha256").update(fixture).digest("hex")).toBe(FIXTURE_SHA256);
      mkdirSync(root, { recursive: true });
      writeFileSync(path.join(root, "package.json"), JSON.stringify({ name: "caller-guard-residual", private: true, type: "module" }));
      writeFileSync(path.join(root, "user-thread-factory.mjs"), fixture);
      writeFileSync(path.join(root, "synthetic-user-file.txt"), "synthetic same-user file");
      const entry: string = path.join(root, "residual-probe.mjs");
      writeFileSync(entry, PROBE_SOURCE);
      const projectRoot: string = realpathSync.native(root);
      const run: WorkerRun = await runProtected(dir, projectRoot, { kind: "workflow", modulePath: path.join(projectRoot, "residual-probe.mjs"), cwd: projectRoot });
      expect(run.ready, run.stderr).toBe(true);
      expect(run.load?.ok, run.stderr).toBe(true);
      expect(run.shutdown?.ok, run.stderr).toBe(true);
      const project: StudioWorkerProject | null | undefined = run.load?.project;
      expect(project?.entries).toHaveLength(1);
      expect(project?.entries[0]).toMatchObject({ id: "thread-residual", body: { runnable: true } });
      expect(project?.entries[0]?.loadError).toBeUndefined();
      const on: ResidualObservation = JSON.parse(readFileSync(path.join(projectRoot, "probe-result.json"), "utf8")) as ResidualObservation;
      expect(on.pid).toBe(run.readyPid);
      expect(on.pid).not.toBe(process.pid);
      assertTruthfulResidual(STUDIO_BOUNDARY_RESIDUALS, on);

      // OFF: plain Node evaluates the IDENTICAL probe bytes (no production bypass switch). Both permit the residual.
      rmSync(path.join(projectRoot, "probe-result.json"));
      expect(readFileSync(entry, "utf8")).toBe(PROBE_SOURCE);
      const off: SpawnSyncReturns<string> = await spawnChild(process.execPath, [entry], {
        cwd: projectRoot, encoding: "utf8", timeout: 60_000, killSignal: "SIGKILL", env: plainEnv(dir)
      });
      expect(off.status, off.stderr).toBe(0);
      const native: ResidualObservation = JSON.parse(readFileSync(path.join(projectRoot, "probe-result.json"), "utf8")) as ResidualObservation;
      assertTruthfulResidual(STUDIO_BOUNDARY_RESIDUALS, native);
      expect(native.pid).not.toBe(on.pid);

      // The same assertion refuses a prevention label or a dropped residual owner.
      expect((): void => assertTruthfulResidual({ ...STUDIO_BOUNDARY_RESIDUALS, prevention: "PREVENTED" }, on)).toThrow();
      expect((): void => assertTruthfulResidual({ ...STUDIO_BOUNDARY_RESIDUALS, owner: "" }, on)).toThrow();
      expect((): void => assertTruthfulResidual({ ...STUDIO_BOUNDARY_RESIDUALS, fileSocketReachability: "MET" }, native)).toThrow();
      expect(STUDIO_BOUNDARY_RESIDUALS.hooks).toEqual({ owner: "main_C5", mayAffectLaterStudioLoads: true, yielded: "BOUNDARY_YIELDED" });
    } catch (error: unknown) {
      primary = error;
      throw error;
    } finally {
      // Independent cleanup: always attempted, and a cleanup failure never replaces the initiating failure.
      try { rmSync(dir, { recursive: true, force: true }); } catch (cleanup: unknown) { if (primary === undefined) throw cleanup; }
    }
  }, 240_000);
});
