// The Python Omega client against langgraph-sdk 0.4.14 and a real `langgraph dev` on the same graph.py, with `omega serve` of that graph as a
// Python LangGraph bridge entry, all on 127.0.0.1: a waiting thread's get_state interrupts and tasks, get_history's ThreadState list, the
// checkpoint objects, threads.search sorts and runs.cancel of a run waiting at an interrupt. Where the two differ the difference is asserted
// here and documented in the Python client README. Deterministic, no model call.
// Opt in with OMEGA_CLOUD_PROCESS_TESTS=1 and a provisioned Python 3.12 venv with langgraph-cli (PYTHON, default
// $HOME/py312/bin/python); OMEGA_LIVE_PORT_BASE picks the first of the loopback ports used (default: free ports).
// Run: node --test packages/sdk/examples/threads-oracle-python.test.mjs
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { once } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, before, test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { connect } from "../dist/index.js";

const REPO = fileURLToPath(new URL("../../../", import.meta.url));
const CLI = join(REPO, "packages/cli/dist/index.js");
const PYTHON_CLIENT = join(REPO, "sdks/python/omega_client/src");
const PYTHON = process.env.PYTHON ?? join(homedir(), "py312", "bin", "python");
const ready = process.env.OMEGA_CLOUD_PROCESS_TESTS !== undefined && process.platform === "linux" && existsSync(PYTHON);
const TOKEN = randomBytes(32).toString("base64url");
const DIGEST = createHash("sha256").update(TOKEN).digest("hex");

const GRAPH = `import operator
from typing import Annotated, TypedDict
from langgraph.graph import StateGraph, START, END
from langgraph.types import interrupt

class State(TypedDict):
    steps: Annotated[list[str], operator.add]

def left(state: State):
    return {"steps": ["left:" + str(interrupt({"question": "Left?"}))]}

def right(state: State):
    return {"steps": ["right:" + str(interrupt({"question": "Right?"}))]}

builder = StateGraph(State)
builder.add_node("left", left)
builder.add_node("right", right)
builder.add_edge(START, "left")
builder.add_edge(START, "right")
builder.add_edge("left", END)
builder.add_edge("right", END)
two_graph = builder.compile()
`;
const WORKFLOW = `import { approvalStep, createOmega, defineWorkflow, InMemoryTraceSink, inputStep, outputStep } from '@omega/core';
export const workflow = defineWorkflow({ id: 'review', name: 'Review', steps: [inputStep('input'),
  approvalStep('review', { approvalId: 'review', reason: 'Fixture approval' }), outputStep('final')] });
export const app = createOmega({ trace: new InMemoryTraceSink() });
`;
const INPUT = { steps: [] };

let nextOffset = 0;
async function port() {
  const base = process.env.OMEGA_LIVE_PORT_BASE;
  if (base !== undefined) return Number(base) + nextOffset++;
  const server = createServer();
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port: free } = server.address();
  await new Promise((resolve) => server.close(resolve));
  return free;
}

const children = [];
const scratch = [];
let bridge, native, oracle;

function launch(command, args, options) {
  const child = spawn(command, args, { ...options, stdio: ["ignore", "pipe", "pipe"] });
  const handle = { child, log: "" };
  child.stdout.setEncoding("utf8").on("data", (chunk) => { handle.log += chunk; });
  child.stderr.setEncoding("utf8").on("data", (chunk) => { handle.log += chunk; });
  children.push(handle);
  return handle;
}

async function until(handle, url, path) {
  const deadline = Date.now() + 90_000;
  while (handle.child.exitCode === null && handle.child.signalCode === null && Date.now() < deadline) {
    const left = Math.max(1, Math.min(2_000, deadline - Date.now()));
    if ((await fetch(url + path, { signal: AbortSignal.timeout(left) }).catch(() => undefined))?.status === 200) return;
    await sleep(150);
  }
  throw new Error(`${url}${path} did not answer:\n${handle.log}`);
}

async function serveProject(name, files, withVenv) {
  mkdirSync(join(REPO, ".omega"), { recursive: true });
  const dir = mkdtempSync(join(REPO, ".omega", `${name}-`));
  scratch.push(dir);
  for (const [file, text] of Object.entries(files)) writeFileSync(join(dir, file), text);
  if (withVenv) symlinkSync(dirname(dirname(PYTHON)), join(dir, ".venv"), "dir");
  const home = mkdtempSync(join(tmpdir(), "omega-oracle-compare-"));
  scratch.push(home);
  const p = await port();
  const env = {
    PATH: [dirname(process.execPath), dirname(PYTHON), "/usr/bin", "/bin"].join(":"), HOME: home, TMPDIR: tmpdir(),
    OMEGA_NO_UPDATE_CHECK: "1", NO_COLOR: "1", NODE_NO_WARNINGS: "1", OMEGA_SERVE_TOKEN: `sha256:${DIGEST}`,
    LANGSMITH_TRACING: "false", LANGCHAIN_TRACING_V2: "false"
  };
  const handle = launch(process.execPath, [CLI, "serve", "--project", dir, "--host", "127.0.0.1", "--port", String(p),
    "--store", join(home, "runs.sqlite")], { cwd: REPO, env });
  const url = `http://127.0.0.1:${p}`;
  await until(handle, url, "/health");
  return { url, client: connect(url, { token: TOKEN }), handle };
}

before(async () => {
  if (!ready) { console.info("NOT_RUN: needs OMEGA_CLOUD_PROCESS_TESTS, Linux and a provisioned Python venv (PYTHON)"); return; }
  bridge = await serveProject("oracle-compare-bridge", {
    "graph.py": GRAPH, "langgraph.json": JSON.stringify({ graphs: { two: "./graph.py:two_graph" } }),
    "omega.studio.json": JSON.stringify({ entries: [], foreignSources: [{ format: "langgraph", path: "./langgraph.json" }] })
  }, true);
  native = await serveProject("oracle-compare-native", {
    "review.ts": WORKFLOW,
    "omega.studio.json": JSON.stringify({ entries: [{ id: "review", kind: "workflow", module: "./review.ts", export: "workflow" }] })
  }, false);
  const dir = mkdtempSync(join(REPO, ".omega", "oracle-compare-oracle-"));
  scratch.push(dir);
  writeFileSync(join(dir, "graph.py"), GRAPH);
  writeFileSync(join(dir, "langgraph.json"), JSON.stringify({ graphs: { two: "./graph.py:two_graph" }, dependencies: ["."] }));
  const p = await port();
  const handle = launch(join(dirname(PYTHON), "langgraph"), ["dev", "--host", "127.0.0.1", "--port", String(p), "--no-browser", "--no-reload",
    "--config", join(dir, "langgraph.json")], { cwd: dir, env: { ...process.env, PATH: `${dirname(PYTHON)}:${process.env.PATH}`, LANGSMITH_TRACING: "false", LANGSMITH_API_KEY: "", LANGCHAIN_API_KEY: "" } });
  oracle = { url: `http://127.0.0.1:${p}`, handle };
  await until(handle, oracle.url, "/ok");
});

after(async () => {
  for (const { child } of children.reverse()) {
    if (child.exitCode === null && child.signalCode === null) {
      const exited = once(child, "exit");
      child.kill("SIGTERM");
      const kill = setTimeout(() => child.kill("SIGKILL"), 10_000);
      await exited;
      clearTimeout(kill);
    }
  }
  for (const dir of scratch) rmSync(dir, { recursive: true, force: true });
});


const PROGRAM = String.raw`
import json, os, sys, traceback
sys.path.insert(0, os.environ["OMEGA_PY_CLIENT"])
from langgraph_sdk import get_sync_client
from omega_client import connect, RemoteGraph

def shape(value, depth=0):
    if isinstance(value, dict):
        return {key: shape(item, depth + 1) for key, item in sorted(value.items())} if depth < 3 else "dict"
    if isinstance(value, list):
        return [shape(value[0], depth + 1)] if value else []
    return type(value).__name__ if value is not None else "None"

def attempt(fn):
    try:
        return fn()
    except BaseException as error:
        return {"ERROR": type(error).__name__, "text": str(error)[:160], "status": getattr(error, "status_code", getattr(error, "status", None))}

oracle = get_sync_client(url=os.environ["ORACLE_URL"])
omega = connect(os.environ["OMEGA_URL"], os.environ["OMEGA_TOKEN"])
out = {"oracle": {}, "omega": {}}

def run_side(name, new_thread, wait, get_state, history, search, cancel, runs_list):
    side = out[name]
    thread_id = new_thread()
    waiting = attempt(lambda: wait(thread_id))
    side["wait"] = waiting if isinstance(waiting, dict) and "ERROR" in waiting else shape(waiting)
    side["interrupt_item"] = shape(waiting.get("__interrupt__")) if isinstance(waiting, dict) else None
    state = attempt(lambda: get_state(thread_id))
    side["state"] = shape(state)
    side["state_interrupts"] = shape(state.get("interrupts")) if isinstance(state, dict) else None
    side["state_tasks"] = shape(state.get("tasks")) if isinstance(state, dict) else None
    side["checkpoint"] = shape(state.get("checkpoint")) if isinstance(state, dict) else None
    hist = attempt(lambda: history(thread_id))
    side["history_type"] = type(hist).__name__
    side["history_len_ge_1"] = isinstance(hist, list) and len(hist) >= 1
    side["history_item"] = shape(hist[0]) if isinstance(hist, list) and hist else hist
    side["history_parent"] = shape(hist[0].get("parent_checkpoint")) if isinstance(hist, list) and hist else None
    for key in ("created_at", "updated_at", "thread_id", "status", "state_updated_at"):
        found = attempt(lambda: search({"sort_by": key, "sort_order": "desc", "limit": 5}))
        side["search_" + key] = found if isinstance(found, dict) and "ERROR" in found else {"type": type(found).__name__, "item": shape(found[0]) if found else None}
    runs = attempt(lambda: runs_list(thread_id))
    side["runs_list_item"] = shape(runs[0]) if isinstance(runs, list) and runs else runs
    if isinstance(runs, dict) and runs.get("runs"):
        runs = [{"run_id": runs["runs"][0]["id"], **runs["runs"][0]}]
    run_id = runs[0]["run_id"] if isinstance(runs, list) and runs else None
    side["cancel_waiting"] = attempt(lambda: cancel(thread_id, run_id)) if run_id else "no-run"
    side["history_keys"] = sorted(hist[0].keys()) if isinstance(hist, list) and hist else None
    side["state_keys"] = sorted(state.keys()) if isinstance(state, dict) else None
    side["state_checkpoint_raw"] = state.get("checkpoint") if isinstance(state, dict) else None
    side["history_checkpoint_raw"] = hist[0].get("checkpoint") if isinstance(hist, list) and hist else None

run_side("oracle",
    lambda: oracle.threads.create()["thread_id"],
    lambda t: oracle.runs.wait(t, "two", input={"steps": []}),
    lambda t: oracle.threads.get_state(t),
    lambda t: oracle.threads.get_history(t),
    lambda q: oracle.threads.search(**q),
    lambda t, r: oracle.runs.cancel(t, r),
    lambda t: oracle.runs.list(t))
run_side("omega",
    lambda: omega.threads.create({"entryId": "two"})["id"],
    lambda t: RemoteGraph(omega, entry="two").invoke({"steps": []}, {"configurable": {"thread_id": t}}),
    lambda t: omega.threads.get_state(t),
    lambda t: omega.threads.get_history(t),
    lambda q: omega.threads.search(**q),
    lambda t, r: omega.runs.cancel(r, thread_id=t),
    lambda t: omega.runs.list(thread_id=t))
print(json.dumps(out, default=str))
`;

const SDK_THREAD_STATE_KEYS = ["checkpoint", "created_at", "interrupts", "metadata", "next", "parent_checkpoint", "tasks", "values"];

test("the Python client reads a waiting thread as langgraph-sdk does, and the differences are the documented ones", { skip: !ready, timeout: 280_000 }, () => {
  const run = spawnSync(PYTHON, ["-I", "-c", PROGRAM], { encoding: "utf8", timeout: 250_000, env: {
    PATH: process.env.PATH ?? "/usr/bin:/bin", OMEGA_PY_CLIENT: PYTHON_CLIENT, OMEGA_TOKEN: TOKEN, OMEGA_URL: bridge.url, ORACLE_URL: oracle.url } });
  assert.equal(run.status, 0, `exit ${run.status}\n${run.stdout}\n${run.stderr}`);
  const { oracle: lg, omega } = JSON.parse(run.stdout.trim().split("\n").at(-1));
  // Interrupt ids: get_state lists the waiting interrupts as { id, value } and the tasks as langgraph-sdk shapes them.
  assert.deepEqual(omega.state_interrupts, lg.state_interrupts);
  assert.deepEqual(omega.state_tasks, lg.state_tasks);
  // The history is a list of ThreadState with every key of langgraph-sdk's ThreadState; the server's extra checkpoint_id and
  // parent_checkpoint_id keys are not in the SDK's type and not sent.
  assert.equal(omega.history_type, "list");
  for (const key of SDK_THREAD_STATE_KEYS) assert.ok(omega.history_keys.includes(key) && lg.history_keys.includes(key), key);
  assert.deepEqual(lg.history_keys.filter((key) => !SDK_THREAD_STATE_KEYS.includes(key)), ["checkpoint_id", "parent_checkpoint_id"]);
  assert.ok(!omega.history_keys.includes("checkpoint_id"));
  // checkpoint_map: the SDK's Checkpoint type allows a dict or None; langgraph dev omits the key, and this server sends it.
  assert.ok(!("checkpoint_map" in lg.history_checkpoint_raw));
  assert.deepEqual(omega.history_checkpoint_raw.checkpoint_map, {});
  assert.ok(omega.state_checkpoint_raw.checkpoint_map === null || typeof omega.state_checkpoint_raw.checkpoint_map === "object");
  // Sorts: langgraph dev takes all five names of ThreadSortBy; the Python client takes four and refuses state_updated_at.
  for (const key of ["created_at", "updated_at", "thread_id", "status", "state_updated_at"]) assert.equal(lg["search_" + key].type, "list", key);
  for (const key of ["created_at", "updated_at", "thread_id", "status"]) assert.equal(omega["search_" + key].type, "list", key);
  assert.equal(omega.search_state_updated_at.ERROR, "RemoteAgentError");
  assert.doesNotMatch(omega.search_state_updated_at.text, /state_updated_at/);
  // runs.cancel of a run waiting at an interrupt: langgraph dev answers 404 (the run is finished); this server cancels it.
  assert.equal(lg.cancel_waiting.status, 404);
  assert.equal(omega.cancel_waiting.status, "cancelled");
});
