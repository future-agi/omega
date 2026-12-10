// Cloud Linux only (F5): a SIGKILLed worker cannot signal its bridge group, so the Python bridge must exit on its own.
// Helpers are trimmed copies from python-bridge-orphan-close.integration.test.ts (one writer per file). PYTHON names a
// provisioned venv's absolute bin/python; no installs or model calls.
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { StudioWorkerHost } from "./host.js";

const ready = process.env["OMEGA_CLOUD_PROCESS_TESTS"] !== undefined && process.platform === "linux";
if (!ready) console.info("NOT_RUN: R13-ORPHAN-F5 requires OMEGA_CLOUD_PROCESS_TESTS to be set and platform=linux; provision the cloud runtime and Python venv before opting in");
const repo = fileURLToPath(new URL("../../../../", import.meta.url));
const workerEntry = path.join(repo, "packages/studio/dist/worker/worker-main.js");
const launcher = path.join(repo, "packages/studio-adapter-bridge/dist/runtimes.js");
interface Identity { role: string; pid: number; ppid: number; startTime: string }
const stat = (pid: number): { startTime: string; state: string } | undefined => {
  try {
    const fields = readFileSync(`/proc/${pid}/stat`, "utf8").replace(/^.*\) /s, "").split(/\s+/);
    return { startTime: fields[19]!, state: fields[0]! };
  } catch (error) {
    if (["ENOENT", "ESRCH"].includes((error as NodeJS.ErrnoException).code ?? "")) return undefined;
    throw error;
  }
};
const live = (item: Identity): boolean => { const now = stat(item.pid); return now?.startTime === item.startTime && !["Z", "X"].includes(now.state); };
const graphSource = `import json, os, signal
from pathlib import Path
from typing import TypedDict
from langgraph.graph import StateGraph, START, END
def _identity(role, pid):
    fields = Path("/proc/%d/stat" % pid).read_text().rsplit(")", 1)[1].split()
    return {"role": role, "pid": pid, "ppid": int(fields[1]), "startTime": fields[19]}
with Path(__file__).with_name("owned.jsonl").open("a") as _log:
    _log.write(json.dumps([_identity("python", os.getpid()), _identity("launcher", os.getppid())]) + "\\n")
signal.signal(signal.SIGTERM, signal.SIG_IGN)
class State(TypedDict):
    count: int
_builder = StateGraph(State)
_builder.add_node("step", lambda state: {"count": state["count"] + 1})
_builder.add_edge(START, "step")
_builder.add_edge("step", END)
agent = _builder.compile()
`;

describe.skipIf(!ready)("R13-ORPHAN-F5 worker SIGKILL", () => {
  it("R13-ORPHAN-R4 a SIGKILLed worker leaves no live launcher or Python (TERM-ignoring graph.py discovery)", async () => {
    const python = process.env["PYTHON"];
    for (const file of [workerEntry, launcher, path.join(path.dirname(launcher), "omega_bridge/bootstrap.py")]) {
      if (!existsSync(file)) throw new Error(`SETUP_ERROR: missing built asset ${file}; build this checkout in cloud first`);
    }
    if (python === undefined || !path.isAbsolute(python) || !existsSync(path.join(path.dirname(path.dirname(python)), "pyvenv.cfg"))) throw new Error("SETUP_ERROR: PYTHON must name a provisioned venv's bin/python");
    const root = realpathSync(mkdtempSync(path.join(tmpdir(), "omega-python-sigkill-")));
    const owned: Identity[] = [];
    let host: StudioWorkerHost | undefined;
    try {
      symlinkSync(path.dirname(path.dirname(python)), path.join(root, ".venv"), "dir");
      writeFileSync(path.join(root, "graph.py"), graphSource);
      host = await StudioWorkerHost.start({ target: { kind: "project", path: root }, root, workerEntry, execArgv: [], typescript: { loader: "none", execArgv: [] },
        env: { PATH: [path.dirname(process.execPath), path.dirname(python), "/usr/bin", "/bin"].join(path.delimiter), HOME: root, TMPDIR: root, LANG: "C.UTF-8", LANGSMITH_TRACING: "false", LANGCHAIN_TRACING_V2: "false" } });
      const workerPid = host.info().pid ?? 0;
      owned.push({ role: "worker", pid: workerPid, ppid: process.pid, startTime: stat(workerPid)?.startTime ?? "" });
      for (const line of readFileSync(path.join(root, "owned.jsonl"), "utf8").trim().split("\n")) owned.push(...JSON.parse(line) as Identity[]);
      // Discovery may start and stop an earlier bridge; the serving pair is the live one.
      const bridge = owned.filter((item) => item.role !== "worker" && live(item));
      const child = bridge.find((item) => item.role === "python");
      if (bridge.find((item) => item.role === "launcher" && item.pid === child?.ppid)?.ppid !== workerPid || !live(owned[0]!)) throw new Error("SETUP_ERROR: expected live worker -> launcher -> Python " + JSON.stringify(owned));
      process.kill(workerPid, "SIGKILL");
      for (const deadline = Date.now() + 9_000; bridge.some(live) && Date.now() < deadline;) await new Promise((resolve) => setTimeout(resolve, 50));
      console.info("R13-ORPHAN-F5-AFTER " + JSON.stringify(bridge.map((item) => ({ ...item, live: live(item) }))));
      expect(bridge.filter(live), "F5: no launcher or Python may outlive a SIGKILLed worker").toEqual([]);
    } finally {
      for (const item of owned) if (live(item)) process.kill(item.pid, "SIGKILL"); // recorded, unreused PIDs only
      await host?.close().catch(() => undefined);
      rmSync(root, { recursive: true, force: true });
    }
  }, 90_000);
});
