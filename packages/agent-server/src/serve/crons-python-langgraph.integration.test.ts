// Real serve front/Studio/worker + installed Python LangGraph bridge; deterministic, no model calls.
// Opt in only on a provisioned cloud runtime. Generated projects and native checkpoints stay in .omega.
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { StudioDevStore } from "@omega/studio";
import { describe, expect, it } from "vitest";
import { startAgentServer, type AgentServerHandle } from "./agent-server.js";
import { mintServeToken } from "./token.js";

const REPO = fileURLToPath(new URL("../../../../", import.meta.url));
const START = "2026-11-12T10:00:30.000Z";
const ready = process.env.OMEGA_CLOUD_PROCESS_TESTS !== undefined && process.platform === "linux";
if (!ready) console.info("NOT_RUN: task1922 Python cron integration requires OMEGA_CLOUD_PROCESS_TESTS, Linux, built workspace and provisioned Python 3.12.3 venv (PYTHON or $HOME/py312/bin/python)");

const GRAPH = `import asyncio, json, operator, time
from pathlib import Path
from typing import Annotated, TypedDict
from langchain_core.runnables import RunnableConfig
from langgraph.graph import StateGraph, START, END

ROOT = Path(__file__).parent
class State(TypedDict):
    total: Annotated[int, operator.add]
    seen: Annotated[list[str], operator.add]
    hold: bool

def record(event, config):
    with (ROOT / "nodes.jsonl").open("a") as log:
        log.write(json.dumps({"event": event, "threadId": config["thread_id"],
                              "label": config.get("label"), "delta": config.get("delta")}) + "\\n")

async def step(state: State, config: RunnableConfig):
    settings = config["configurable"]
    active = ROOT / "active"
    try:
        with active.open("x") as marker:
            marker.write(settings["thread_id"])
    except FileExistsError:
        record("overlap", settings)
        raise RuntimeError("concurrent graph nodes")
    record("enter", settings)
    try:
        if state.get("hold", False):
            (ROOT / "entered").write_text("ready")
            deadline = time.monotonic() + 60
            while not (ROOT / "release").exists():
                if time.monotonic() > deadline:
                    raise RuntimeError("test barrier timed out")
                await asyncio.sleep(0.02)
        return {"total": settings.get("delta", 0), "seen": [settings.get("label", "missing")]}
    finally:
        record("exit", settings)
        active.unlink()

builder = StateGraph(State)
builder.add_node("step", step)
builder.add_edge(START, "step")
builder.add_edge("step", END)
agent = builder.compile()
`;

interface NodeRecord { event: string; threadId: string; label: string; delta: number }
interface Fixture {
  root: string;
  storePath: string;
  time: { now: number };
  call(method: string, route: string, body?: unknown): Promise<any>;
  records(): NodeRecord[];
}

async function until<T>(read: () => Promise<T>, done: (value: T) => boolean, label: string): Promise<T> {
  const deadline = Date.now() + 30_000;
  for (;;) {
    const value = await read();
    if (done(value)) return value;
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${label}: ${JSON.stringify(value)}`);
    await new Promise(resolve => setTimeout(resolve, 25));
  }
}

async function withServer(test: (fixture: Fixture) => Promise<void>): Promise<void> {
  const python = process.env.PYTHON ?? path.join(homedir(), "py312", "bin", "python");
  if (!path.isAbsolute(python) || path.basename(path.dirname(python)) !== "bin" ||
      !existsSync(python) || !existsSync(path.join(path.dirname(path.dirname(python)), "pyvenv.cfg"))) {
    throw new Error("SETUP_ERROR: PYTHON must name a provisioned venv's absolute bin/python");
  }
  const parent = path.join(REPO, ".omega", "task1922");
  await mkdir(parent, { recursive: true });
  const root = await mkdtemp(path.join(parent, "python-crons-"));
  let handle: AgentServerHandle | undefined;
  try {
    const env = {
      PATH: [path.dirname(process.execPath), path.dirname(python), "/usr/bin", "/bin"].join(path.delimiter),
      HOME: root, TMPDIR: root, LANG: "C.UTF-8",
      LANGSMITH_TRACING: "false", LANGSMITH_TRACING_V2: "false",
      LANGCHAIN_TRACING: "false", LANGCHAIN_TRACING_V2: "false"
    };
    // No installs, fallback runtime, provider credentials, tracing keys or inherited NODE_OPTIONS.
    try {
      execFileSync(python, ["-I", "-B", "-c", "import sys, langgraph, langchain_core, aiosqlite; assert sys.version_info[:3] == (3, 12, 3), sys.version"],
        { cwd: root, env, timeout: 15_000, stdio: "pipe" });
    } catch (error) {
      throw new Error(`SETUP_ERROR: provisioned Python 3.12.3 and LangGraph dependencies required: ${String(error)}`);
    }
    await symlink(path.dirname(path.dirname(python)), path.join(root, ".venv"), "dir");
    await writeFile(path.join(root, "graph.py"), GRAPH);
    await writeFile(path.join(root, "langgraph.json"), JSON.stringify({ graphs: { counter: "./graph.py:agent" } }));
    await writeFile(path.join(root, "omega.studio.json"), JSON.stringify({
      entries: [], foreignSources: [{ format: "langgraph", path: "./langgraph.json" }]
    }));
    const time = { now: Date.parse(START) };
    const token = mintServeToken();
    const storePath = path.join(root, "serve.sqlite");
    handle = await startAgentServer({ projectPath: root, port: 0, token, storePath, env,
      workerExecArgv: [], crons: { clock: () => time.now, tickMs: 25 } });
    expect(handle.project.entries).toEqual([expect.objectContaining({ id: "counter", kind: "bridge", framework: "langgraph", state: "native" })]);
    const url = handle.url;
    await test({ root, storePath, time,
      call: async (method, route, body) => {
        const response = await fetch(url + "/studio/v1" + route, {
          method, headers: { authorization: `Bearer ${token}`, prefer: "respond-async",
            ...(body === undefined ? {} : { "content-type": "application/json" }) },
          ...(body === undefined ? {} : { body: JSON.stringify(body) })
        });
        const value = await response.json();
        expect(response.ok, `${method} ${route}: ${JSON.stringify(value)}`).toBe(true);
        return value;
      },
      records: () => existsSync(path.join(root, "nodes.jsonl"))
        ? readFileSync(path.join(root, "nodes.jsonl"), "utf8").trim().split("\n").filter(Boolean).map(line => JSON.parse(line) as NodeRecord) : []
    });
  } finally {
    // Release even on the expected RED assertion, so a held/queued child cannot leak from this test.
    await writeFile(path.join(root, "release"), "release");
    try { await handle?.close(); }
    finally { await rm(root, { recursive: true, force: true }); }
  }
}

const request = (hold = false) => ({ schedule: "* * * * *", entry: "counter",
  input: { total: 1, seen: [], hold }, metadata: { configurable: { delta: 2, label: "scheduled" } } });
const advance = (f: Fixture, minute: number) => { f.time.now = Date.parse(`2026-11-12T10:${String(minute).padStart(2, "0")}:05.000Z`); };
const finished = async (f: Fixture, id: string) => {
  const run = await until(() => f.call("GET", `/runs/${id}`),
    value => ["succeeded", "failed", "cancelled", "interrupted"].includes(value.status), "terminal Python run");
  expect(run.status, JSON.stringify(run)).toBe("succeeded");
  return run;
};
async function fire(f: Fixture, cronId: string, minute: number, previous?: string) {
  advance(f, minute);
  const cron = await until(async () => {
    const view = await f.call("GET", `/crons/${cronId}`);
    if (view.lastSkippedAt !== null) throw new Error(`Scheduled run refused: ${JSON.stringify(await firing(f, cronId, view.lastSkippedAt))}`);
    return view;
  }, value => typeof value.lastRunId === "string" && value.lastRunId !== previous, "scheduled Python run");
  return finished(f, cron.lastRunId);
}

// Reading through a fresh connection proves the scheduler committed its firing, not merely updated a view.
async function firing(f: Fixture, cronId: string, at: string) {
  const store = await StudioDevStore.open({ location: f.storePath });
  try {
    return store.sqlite.prepare("SELECT state, reason, run_id FROM studio_cron_firings WHERE cron_id = ? AND scheduled_at = ?").get(cronId, at);
  } finally { store.close(); }
}

describe.skipIf(!ready)("task1922 scheduled Python LangGraph runs through omega serve", () => {
  it("fires a fixed-thread graph twice with cumulative native state and metadata.configurable", async () => {
    await withServer(async f => {
      const thread = await f.call("POST", "/threads", { entryId: "counter" });
      const cron = await f.call("POST", `/threads/${thread.id}/crons`, request());
      const first = await fire(f, cron.id, 1);
      const second = await fire(f, cron.id, 2, first.id);
      expect(first.output).toMatchObject({ total: 3, seen: ["scheduled"] });
      expect(second.output).toMatchObject({ total: 6, seen: ["scheduled", "scheduled"] });
      expect(second.id).not.toBe(first.id);
      expect([first.threadId, second.threadId]).toEqual([thread.id, thread.id]);
      expect((await f.call("GET", "/runs")).runs).toHaveLength(2);
      expect(f.records().filter(row => row.event === "enter")).toEqual([
        { event: "enter", threadId: thread.id, label: "scheduled", delta: 2 },
        { event: "enter", threadId: thread.id, label: "scheduled", delta: 2 }
      ]);
      expect(f.records().map(row => row.event)).toEqual(["enter", "exit", "enter", "exit"]);
    });
  }, 120_000);

  it("newThread fires twice with distinct thread IDs and isolated native state", async () => {
    await withServer(async f => {
      const cron = await f.call("POST", "/crons", { ...request(), newThread: true });
      const first = await fire(f, cron.id, 1);
      const second = await fire(f, cron.id, 2, first.id);
      expect(first.id).not.toBe(second.id);
      expect(first.threadId).toEqual(expect.any(String));
      expect(second.threadId).toEqual(expect.any(String));
      expect(first.threadId).not.toBe(second.threadId);
      for (const run of [first, second]) {
        expect(run.output).toMatchObject({ total: 3, seen: ["scheduled"] });
        expect(await f.call("GET", `/threads/${run.threadId}`)).toMatchObject({ id: run.threadId, entryId: "counter" });
      }
      expect((await f.call("GET", "/threads")).threads).toHaveLength(2);
      expect((await f.call("GET", "/runs")).runs).toHaveLength(2);
      expect(f.records().filter(row => row.event === "enter").map(row => row.threadId)).toEqual([first.threadId, second.threadId]);
    });
  }, 120_000);

  it("accepts cron storage but durably refuses invalid or reserved configurable values at firing time", async () => {
    await withServer(async f => {
      const thread = await f.call("POST", "/threads", { entryId: "counter" });
      const invalid = [
        null, [], "not-an-object", 1,
        { thread_id: "another-thread" }, { checkpoint_id: "another-checkpoint" },
        { checkpoint_ns: "another-namespace" }, { checkpoint_map: {} }, { __pregel_task_id: "reserved" },
        { label: "x".repeat(65_537) }
      ];
      const crons = [];
      for (const configurable of invalid) {
        crons.push(await f.call("POST", `/threads/${thread.id}/crons`, {
          ...request(), metadata: { configurable }
        }));
      }
      expect((await f.call("GET", "/runs")).runs).toEqual([]);
      advance(f, 1);
      for (const cron of crons) {
        const refused = await until(() => firing(f, cron.id, "2026-11-12T10:01:00.000Z"),
          row => row !== undefined && row.state !== "claimed", "committed invalid configurable refusal");
        expect(refused).toEqual({ state: "skipped", reason: "invalid_context", run_id: null });
        expect(await firing(f, cron.id, "2026-11-12T10:01:00.000Z")).toEqual(refused);
        expect(await f.call("GET", `/crons/${cron.id}`)).toMatchObject({
          lastRunId: null, lastSkippedAt: "2026-11-12T10:01:00.000Z"
        });
      }
      expect((await f.call("GET", "/runs")).runs).toEqual([]);
      expect(f.records()).toEqual([]);
    });
  }, 120_000);

  it("omitted multitaskStrategy durably skips a busy fixed-thread firing as thread_busy; explicit enqueue stays serial", async () => {
    await withServer(async f => {
      const thread = await f.call("POST", "/threads", { entryId: "counter" });
      // Intentionally OMIT multitaskStrategy: task1922 requires cron default reject, unlike serve's API default enqueue.
      const cron = await f.call("POST", `/threads/${thread.id}/crons`, request(true));
      advance(f, 1);
      await until(async () => existsSync(path.join(f.root, "entered")), Boolean, "Python node holding the file barrier");
      const first = await until(() => f.call("GET", `/crons/${cron.id}`), value => typeof value.lastRunId === "string", "first firing admission");
      advance(f, 2);
      const busy = await until(() => firing(f, cron.id, "2026-11-12T10:02:00.000Z"),
        row => row !== undefined && row.state !== "claimed", "committed busy firing");
      // Expected RED on base: the current serve default records started/enqueued, not skipped/thread_busy.
      expect(busy).toEqual({ state: "skipped", reason: "thread_busy", run_id: null });
      expect(await firing(f, cron.id, "2026-11-12T10:02:00.000Z")).toEqual(busy);
      expect(await f.call("GET", `/crons/${cron.id}`)).toMatchObject({
        lastRunId: first.lastRunId, lastSkippedAt: "2026-11-12T10:02:00.000Z"
      });
      expect((await f.call("GET", "/runs")).runs).toHaveLength(1);
      expect(f.records().map(row => row.event)).toEqual(["enter"]);
      await f.call("PATCH", `/crons/${cron.id}`, { paused: true });

      const queuedCron = await f.call("POST", `/threads/${thread.id}/crons`, { ...request(), multitaskStrategy: "enqueue" });
      advance(f, 3);
      const queued = await until(() => f.call("GET", `/crons/${queuedCron.id}`), value => typeof value.lastRunId === "string", "explicit enqueue firing");
      expect(await f.call("GET", `/runs/${queued.lastRunId}`)).toMatchObject({ status: "queued", threadId: thread.id });
      expect(f.records().map(row => row.event)).toEqual(["enter"]);
      await writeFile(path.join(f.root, "release"), "release");
      expect((await finished(f, first.lastRunId)).output).toMatchObject({ total: 3 });
      expect((await finished(f, queued.lastRunId)).output).toMatchObject({ total: 6, seen: ["scheduled", "scheduled"] });
      expect(f.records().map(row => row.event)).toEqual(["enter", "exit", "enter", "exit"]);
      expect((await f.call("GET", "/runs")).runs).toHaveLength(2);
      expect(await firing(f, cron.id, "2026-11-12T10:02:00.000Z")).toEqual(busy);
    });
  }, 120_000);
});
