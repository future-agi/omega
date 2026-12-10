// Cloud Linux only: PYTHON names an already provisioned venv's absolute bin/python; no installs or model calls.
import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { startBridge, type BridgeStart } from "@omega/studio-adapter-bridge";
import { describe, expect, it } from "vitest";
import { StudioWorkerHost } from "./host.js";

const ready = process.env["OMEGA_CLOUD_PROCESS_TESTS"] !== undefined && process.platform === "linux";
const NOT_RUN_REASON = "NOT_RUN: R13-ORPHAN requires OMEGA_CLOUD_PROCESS_TESTS to be set and platform=linux; provision the cloud runtime and Python venv before opting in";
if (!ready) console.info(NOT_RUN_REASON);

const repo = fileURLToPath(new URL("../../../../", import.meta.url));
const workerEntry = path.join(repo, "packages/studio/dist/worker/worker-main.js");
const launcher = path.join(repo, "packages/studio-adapter-bridge/dist/runtimes.js");
const nodeRuntime = path.join(repo, "packages/studio-adapter-bridge/dist/node_runtime/runtime.mjs");
const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));
type BridgeProcess = Extract<BridgeStart, { ok: true }>["process"];
type Role = "worker" | "launcher" | "python" | "node-server";
interface Identity { role: Role; pid: number; ppid: number; startTime: string }
interface Proc { pid: number; ppid: number; startTime: string; state: string }

function setupError(message: string, stderr = ""): Error {
  return new Error(`SETUP_ERROR: ${message.slice(-2000)}; stderr_tail=${JSON.stringify(stderr.slice(-2000))}`);
}

function proc(pid: number): Proc | undefined {
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
    // comm (field 2) may contain spaces or ')'; field 22 is index 19 after its closing delimiter.
    const fields = stat.slice(stat.lastIndexOf(")") + 2).trim().split(/\s+/);
    const status = readFileSync(`/proc/${pid}/status`, "utf8");
    const state = /^State:\s+(\S+)/m.exec(status)?.[1];
    const again = readFileSync(`/proc/${pid}/stat`, "utf8");
    const current = again.slice(again.lastIndexOf(")") + 2).trim().split(/\s+/);
    if (fields[19] !== current[19]) return proc(pid);
    if (state === undefined || !/^\d+$/.test(fields[19] ?? "")) throw new Error("invalid /proc identity");
    return { pid, ppid: Number(fields[1]), startTime: fields[19]!, state };
  } catch (error) {
    if (["ENOENT", "ESRCH"].includes((error as NodeJS.ErrnoException).code ?? "")) return undefined;
    throw error;
  }
}

function observe(identity: Identity) {
  const current = proc(identity.pid);
  const disposition = current === undefined ? "gone" : current.startTime !== identity.startTime ? "reused"
    : current.state === "Z" ? "zombie" : current.state === "X" ? "dead" : "live";
  return { ...identity, disposition, current: current ?? null };
}

async function waitForNoLive(owned: readonly Identity[], deadline = Date.now() + 9_000) {
  let observations = owned.map(observe);
  while (observations.some((item) => item.disposition === "live") && Date.now() < deadline) {
    await sleep(50);
    observations = owned.map(observe);
  }
  return observations;
}

function assertNoLive(observations: ReturnType<typeof observe>[], label: string): void {
  const zombies = observations.filter((item) => item.disposition === "zombie");
  console.info("R13-ORPHAN-AFTER " + JSON.stringify({ label, observations, zombies }));
  expect(observations.filter((item) => item.disposition === "live"),
    `${label}; Z is non-live but separately reported: ${JSON.stringify({ zombies, observations })}`).toEqual([]);
}

const pythonRecords = `import json, os
from pathlib import Path

def _identity(role, pid):
    fields = Path("/proc/%d/stat" % pid).read_text().rsplit(")", 1)[1].split()
    return {"role": role, "pid": pid, "ppid": int(fields[1]), "startTime": fields[19]}

with Path(__file__).with_name("owned.jsonl").open("a") as _log:
    _log.write(json.dumps([_identity("python", os.getpid()), _identity("launcher", os.getppid())]) + "\\n")
`;
const graphSource = pythonRecords + `from typing import TypedDict
from langgraph.graph import StateGraph, START, END

class State(TypedDict):
    count: int

def step(state: State):
    return {"count": state["count"] + 1}

_builder = StateGraph(State)
_builder.add_node("step", step)
_builder.add_edge(START, "step")
_builder.add_edge("step", END)
agent = _builder.compile()
`;

function fixture(python: boolean) {
  if (process.platform !== "linux" || !existsSync("/proc/self/stat")) throw setupError("Linux /proc is required (never run locally)");
  const root = realpathSync(mkdtempSync(path.join(tmpdir(), "omega-python-orphan-")));
  const owned: Identity[] = [];
  const environment: Record<string, string> = {
    PATH: [path.dirname(process.execPath), "/usr/bin", "/bin"].join(path.delimiter),
    HOME: root, TMPDIR: root, LANG: "C.UTF-8",
    LANGSMITH_TRACING: "false", LANGSMITH_TRACING_V2: "false",
    LANGCHAIN_TRACING: "false", LANGCHAIN_TRACING_V2: "false"
  };
  const remember = (identity: Identity): void => {
    if (!Number.isSafeInteger(identity.pid) || identity.pid <= 1 || !/^\d+$/.test(identity.startTime) ||
        !["worker", "launcher", "python", "node-server"].includes(identity.role)) throw setupError("invalid owned-process record");
    if (!owned.some((item) => item.role === identity.role && item.pid === identity.pid && item.startTime === identity.startTime)) owned.push(identity);
  };
  const collect = (): void => {
    const log = path.join(root, "owned.jsonl");
    if (existsSync(log)) for (const line of readFileSync(log, "utf8").trim().split("\n").filter(Boolean)) {
      for (const identity of JSON.parse(line) as Identity[]) remember(identity);
    }
  };
  try {
    for (const file of [workerEntry, ...(python ? [launcher, path.join(path.dirname(launcher), "omega_bridge/bootstrap.py")] : [nodeRuntime])]) {
      if (!existsSync(file)) throw setupError(`missing installed asset ${file}; build this checkout in cloud first`);
    }
    if (python) {
      const interpreter = process.env["PYTHON"];
      if (interpreter === undefined || !path.isAbsolute(interpreter) || path.basename(interpreter) !== "python" ||
          path.basename(path.dirname(interpreter)) !== "bin" || !existsSync(interpreter) ||
          !existsSync(path.join(path.dirname(path.dirname(interpreter)), "pyvenv.cfg"))) {
        throw setupError("PYTHON must name an existing provisioned venv's absolute bin/python");
      }
      symlinkSync(path.dirname(path.dirname(interpreter)), path.join(root, ".venv"), "dir");
      environment["PATH"] = [path.dirname(process.execPath), path.dirname(interpreter), "/usr/bin", "/bin"].join(path.delimiter);
    }
  } catch (error) {
    rmSync(root, { recursive: true, force: true });
    throw error;
  }
  return { root, owned, environment, remember, collect };
}
type Fixture = ReturnType<typeof fixture>;

async function readyHost(f: Fixture, expectedId: string): Promise<StudioWorkerHost> {
  let host: StudioWorkerHost;
  try {
    host = await StudioWorkerHost.start({
      target: { kind: "project", path: f.root }, root: f.root, workerEntry,
      env: f.environment, execArgv: [], typescript: { loader: "none", execArgv: [] }
    });
  } catch (error) {
    // spawnStudioWorker includes its bounded stderr last line in startup failures.
    throw setupError("protected worker did not become ready", String(error));
  }
  try {
    const workerPid = host.info().pid;
    const worker = workerPid === null ? undefined : proc(workerPid);
    if (worker === undefined) throw setupError("ready worker has no /proc identity");
    f.remember({ role: "worker", ...worker });
    f.collect();
    const entry = host.project.entries.find((item) => item.id === expectedId);
    if (host.info().state !== "ready" || entry?.kind !== "bridge" || entry.loadError !== undefined || entry.body?.fixture === undefined) {
      throw setupError(`real bridge not runnable: ${JSON.stringify(host.project.entries.map((item) => ({ id: item.id, loadError: item.loadError })))}`);
    }
    const serverRole = expectedId === "graph.agent" ? "python" : "node-server";
    const server = [...f.owned].reverse().find((item) => item.role === serverRole && observe(item).disposition === "live");
    if (server === undefined) throw setupError("ready bridge did not record a live server");
    if (serverRole === "python") {
      const parent = f.owned.find((item) => item.role === "launcher" && item.pid === server.ppid && observe(item).disposition === "live");
      if (parent === undefined || parent.ppid !== worker.pid) throw setupError("expected worker -> launcher -> Python ancestry");
    } else if (server.ppid !== worker.pid) throw setupError("expected worker -> direct Node server ancestry");
    console.info("R13-ORPHAN-READY " + JSON.stringify(f.owned));
    return host;
  } catch (error) {
    await host.close().catch(() => undefined);
    throw error;
  }
}

async function cleanup(f: Fixture, host?: StudioWorkerHost, bridge?: BridgeProcess): Promise<void> {
  const problems: string[] = [];
  try { f.collect(); } catch (error) { problems.push(String(error)); }
  // Never signal a process group or an unrecorded/reused PID, even after an assertion fails.
  for (const identity of [...f.owned].sort((a, b) => Number(b.role === "python") - Number(a.role === "python"))) {
    try { if (observe(identity).disposition === "live") process.kill(identity.pid, "SIGKILL"); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== "ESRCH") problems.push(String(error)); }
  }
  try { await host?.close(); } catch (error) { problems.push(String(error)); }
  if (bridge !== undefined) await Promise.race([bridge.exited, sleep(2_000)]);
  try { rmSync(f.root, { recursive: true, force: true }); } catch (error) { problems.push(String(error)); }
  // Cleanup diagnostics must not replace the lifecycle assertion or a setup error.
  if (problems.length > 0) console.warn("R13-ORPHAN-CLEANUP " + JSON.stringify(problems).slice(-2000));
}

function writeNodeProject(f: Fixture, ignoreTerm = false): void {
  writeFileSync(path.join(f.root, "agent.mjs"), `import { appendFileSync, readFileSync } from "node:fs";
${ignoreTerm ? 'process.on("SIGTERM", () => appendFileSync(new URL("./term", import.meta.url), "term"));' : ""}
const stat = readFileSync("/proc/self/stat", "utf8");
const fields = stat.slice(stat.lastIndexOf(")") + 2).trim().split(/\\s+/);
appendFileSync(new URL("./owned.jsonl", import.meta.url), JSON.stringify([
  { role: "node-server", pid: process.pid, ppid: process.ppid, startTime: fields[19] }
]) + "\\n");
export function answer(request) { return request.input; }
`);
  writeFileSync(path.join(f.root, "omega.studio.json"), JSON.stringify({
    entries: [], bridge: { command: [process.execPath, nodeRuntime, "agent.mjs:answer"] }
  }));
}

describe.skipIf(!ready)("R13-ORPHAN cloud process lifecycle", () => {
for (const [mode, signal] of [["F1-embedder", "SIGINT"], ["F1b-sole", "SIGINT"], ["F1b-sole", "SIGTERM"],
  ["F2-early", "SIGTERM"], ["F3-double", "SIGINT"]] as const) {
  it(`R13-ORPHAN-${mode} ${signal}`, async () => {
    const f = fixture(false);
    const messages: unknown[] = [];
    let stderr = "";
    const until = async (done: () => boolean): Promise<void> => {
      const deadline = Date.now() + 8_000;
      while (!done() && Date.now() < deadline) await sleep(25);
      expect(done(), stderr).toBe(true);
    };
    writeNodeProject(f, mode !== "F2-early");
    const owner = spawn(process.execPath, ["--input-type=module", "-e", `
      import { startBridge } from ${JSON.stringify(path.join(repo, "packages/studio-adapter-bridge/dist/index.js"))};
      const started = await startBridge({ source: { id: "bridge", module: "test", argv: ${JSON.stringify([process.execPath, nodeRuntime, "agent.mjs:answer"])},
        cwd: ${JSON.stringify(f.root)}, env: [] }, root: ${JSON.stringify(f.root)}, dataRoot: ${JSON.stringify(path.join(f.root, "data"))}, environment: process.env });
      if (!started.ok) throw new Error(started.loadError.message);
      if (${JSON.stringify(mode)} === "F1-embedder") process.on("SIGINT", () => setTimeout(() => process.send("continued"), 3_500));
      process.once("message", () => process.disconnect());
      process.send("ready");
    `], { cwd: f.root, env: f.environment, stdio: ["ignore", "ignore", "pipe", "ipc"] });
    owner.on("message", (message) => messages.push(message));
    owner.stderr?.on("data", (chunk: Buffer) => { stderr = (stderr + chunk.toString()).slice(-2000); });
    const gone = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) => owner.once("exit", (code, signal) => resolve({ code, signal })));
    try {
      const identity = owner.pid === undefined ? undefined : proc(owner.pid);
      if (identity === undefined) throw setupError("owner identity missing");
      f.remember({ role: "worker", ...identity });
      await until(() => messages.includes("ready"));
      f.collect();
      expect(f.owned.some((item) => item.role === "node-server" && observe(item).disposition === "live")).toBe(true);
      const began = Date.now();
      owner.kill(signal);
      if (mode === "F3-double") { await until(() => existsSync(path.join(f.root, "term"))); owner.kill("SIGINT"); }
      if (mode === "F1-embedder") {
        await until(() => messages.includes("continued") || owner.exitCode !== null || owner.signalCode !== null);
        expect(messages).toContain("continued");
        expect([owner.exitCode, owner.signalCode]).toEqual([null, null]);
        assertNoLive(await waitForNoLive(f.owned.filter((item) => item.role === "node-server")), mode);
        owner.send("finish");
      }
      await until(() => owner.exitCode !== null || owner.signalCode !== null);
      expect(await gone).toEqual(mode === "F1-embedder" ? { code: 0, signal: null } : { code: null, signal });
      if (mode === "F2-early" || mode === "F3-double") expect(Date.now() - began).toBeLessThan(2_000);
      assertNoLive(await waitForNoLive(f.owned), mode);
    } finally { await cleanup(f); }
  }, 20_000);
}
for (const control of [false, true]) {
  it(control
    ? "R13-ORPHAN-C1 host.close reaps the real Python project's worker"
    : "R13-ORPHAN-R1 host.close leaves no live launcher or Python from ordinary graph.py discovery", async () => {
    const f = fixture(true);
    let host: StudioWorkerHost | undefined;
    try {
      writeFileSync(path.join(f.root, "graph.py"), graphSource);
      host = await readyHost(f, "graph.agent");
      if (existsSync(path.join(f.root, "omega.studio.json")) || existsSync(path.join(f.root, "langgraph.json"))) {
        throw setupError("ordinary discovery must have no manifest or imported LangGraph config");
      }
      await host.close();
      const selected = f.owned.filter((item) => control ? item.role === "worker" : item.role === "python" || item.role === "launcher");
      const observations = await waitForNoLive(selected);
      if (control) {
        console.info("R13-ORPHAN-AFTER " + JSON.stringify(observations));
        expect(observations.filter((item) => item.disposition !== "gone" && item.disposition !== "reused"),
          `C1 worker must be reaped, including Z: ${JSON.stringify(observations)}`).toEqual([]);
      } else assertNoLive(observations, "R1 host.close ordinary Python discovery");
    } finally { await cleanup(f, host); }
  }, 90_000);
}

it("R13-ORPHAN-R2 explicit Python bridge stop kills a SIGTERM-ignoring descendant after escalation", async () => {
  const f = fixture(true);
  let bridge: BridgeProcess | undefined;
  let stderr = "";
  try {
    writeFileSync(path.join(f.root, "agent.py"), pythonRecords + `import signal
signal.signal(signal.SIGTERM, signal.SIG_IGN)

def answer(request):
    return request["input"]
`);
    const started = await startBridge({
      source: { id: "bridge", module: "./omega.studio.json#bridge", argv: [process.execPath, launcher, "agent:answer"], cwd: f.root, env: [] },
      root: f.root, dataRoot: path.join(f.root, ".omega/bridge"), environment: f.environment, timeoutMs: 15_000,
      output: (text) => { stderr = (stderr + text).slice(-2000); }
    });
    if (!started.ok) throw setupError("explicit Python bridge failed to start: " + started.loadError.message, stderr);
    bridge = started.process;
    f.collect();
    const entry = started.description.entries[0];
    if (entry?.id !== "agent" || entry.loadError !== undefined) throw setupError("explicit callable unavailable", stderr);
    const python = f.owned.find((item) => item.role === "python");
    const parent = f.owned.find((item) => item.role === "launcher" && item.pid === python?.ppid);
    if (python === undefined || parent === undefined || parent.ppid !== process.pid ||
        f.owned.some((item) => observe(item).disposition !== "live")) throw setupError("explicit bridge ancestry/liveness missing", stderr);
    console.info("R13-ORPHAN-READY " + JSON.stringify(f.owned));
    const deadline = Date.now() + 9_000;
    bridge.stop();
    const exited = await Promise.race([bridge.exited.then(() => true), sleep(6_000).then(() => false)]);
    const observations = await waitForNoLive(f.owned, deadline);
    assertNoLive(observations, "R2 explicit stop with SIGTERM ignored");
    expect(exited, "R2 stop settles the launcher's exit before its bounded deadline").toBe(true);
  } finally { await cleanup(f, undefined, bridge); }
}, 45_000);

it("R13-ORPHAN-C2 host.close leaves no live direct Node bridge server", async () => {
  const f = fixture(false);
  let host: StudioWorkerHost | undefined;
  try {
    writeNodeProject(f);
    host = await readyHost(f, "agent");
    await host.close();
    assertNoLive(await waitForNoLive(f.owned.filter((item) => item.role === "node-server")), "C2 direct Node server");
  } finally { await cleanup(f, host); }
}, 90_000);

for (const signal of ["SIGTERM", "SIGINT"] as const) {
  for (const python of [true, false]) {
    it(`R13-ORPHAN-R3 worker termination by ${signal} leaves no live bridge descendants (${python ? "Python discovery" : "direct Node"})`, async () => {
      const f = fixture(python);
      let host: StudioWorkerHost | undefined;
      try {
        if (python) writeFileSync(path.join(f.root, "graph.py"), graphSource + `
import signal
signal.signal(signal.SIGTERM, signal.SIG_IGN)
`);
        else writeNodeProject(f, true);
        host = await readyHost(f, python ? "graph.agent" : "agent");
        const worker = f.owned.find((item) => item.role === "worker");
        if (worker === undefined || observe(worker).disposition !== "live") throw setupError("worker identity unavailable before signal");
        const descendants = f.owned.filter((item) => item.role !== "worker");
        expect(descendants.map((item) => item.role)).toEqual(expect.arrayContaining(python ? ["launcher", "python"] : ["node-server"]));
        console.info("R13-ORPHAN-SIGNAL " + JSON.stringify({ signal, worker, descendants }));
        process.kill(worker.pid, signal);
        const observations = await waitForNoLive(f.owned);
        assertNoLive(observations.filter((item) => item.role !== "worker"), `R3 ${signal} ${python ? "Python discovery" : "direct Node"}`);
        // A zombie is not live, so waitForNoLive returns before the host has reaped the worker; wait for the reap itself.
        let reaped = observe(worker);
        for (const reapBy = Date.now() + 9_000; reaped.disposition !== "gone" && reaped.disposition !== "reused" && Date.now() < reapBy;) {
          await sleep(50);
          reaped = observe(worker);
        }
        expect([reaped].filter((item) => item.disposition !== "gone" && item.disposition !== "reused"),
          `R3 signal must terminate and reap the worker: ${JSON.stringify([...observations, reaped])}`).toEqual([]);
      } finally { await cleanup(f, host); }
    }, 90_000);
  }
}
});
