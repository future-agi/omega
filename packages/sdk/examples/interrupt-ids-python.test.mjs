// The Python client's getState interrupt ids against real `omega serve` processes on 127.0.0.1 (the JavaScript client's twin is
// interrupt-ids.test.mjs): each id is the row id of GET /studio/v1/interrupts, so interrupts.resolve(id) answers it (200) and
// command.resume keyed by it resumes the run. Four kinds of pause:
//   - a bridged LangGraph graph with one interrupt() (row key langgraph:id:<id>) and with a pair of parallel interrupt()s;
//   - a native approval pair (rows run:approval:<approvalId>);
//   - a native wait that waits again in a loop (rows run:wait:again#pass1, #pass2, ...).
// The bridged graphs run in a REAL Python LangGraph child: OMEGA_LANGGRAPH_VENV names a venv holding langgraph, langgraph-checkpoint-sqlite and aiosqlite (both are in that lock; a venv built by hand with only langgraph fails the bridge cases) (made by
// scripts/python-fixtures/setup-venvs.sh <dir> langgraph-python); without it those two cases are NOT_RUN, not a pass. The native
// entries are deterministic workflows (no model, no key, nothing leaves the machine). The project copies live in the ignored
// .omega directory. Needs a built checkout (pnpm install && pnpm build).
// Run: OMEGA_LANGGRAPH_VENV=<dir>/langgraph-python node --test packages/sdk/examples/interrupt-ids-python.test.mjs
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { once } from "node:events";
import { cpSync, existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";

const REPO = fileURLToPath(new URL("../../../", import.meta.url));
const CLI = join(REPO, "packages/cli/dist/index.js");
const FIXTURES = join(REPO, "packages/studio/fixtures/studio-fixture/entries");
const TOKEN = randomBytes(32).toString("base64url");
const DIGEST = createHash("sha256").update(TOKEN).digest("hex");
const VENV = process.env.OMEGA_LANGGRAPH_VENV;
const HAVE_VENV = VENV !== undefined && existsSync(join(VENV, "bin/python"));
if (!HAVE_VENV) console.info("NOT_RUN: the bridged interrupt cases need OMEGA_LANGGRAPH_VENV (a venv with langgraph, from setup-venvs.sh langgraph-python)");
const PYTHON_CLIENT = join(REPO, "sdks/python/omega_client/src");

// A tool that reports the loop's stop condition as unmet, so the wait comes back until the pass limit.
const LOOP_WAIT = `
import { createOmega, defineWorkflow, InMemoryTraceSink, inputStep, outputStep, tool, toolStep, waitStep, workflowEdge } from "@omega/core";
const review = tool({ name: "review", description: "does not stop", inputSchema: { type: "object", additionalProperties: true }, execute: async () => ({ stop: false }) });
export const workflow = defineWorkflow({
  id: "loop-wait", name: "Loop wait",
  steps: [inputStep("input"), waitStep("again", { resumeKey: "again", reason: "again?" }), toolStep("review", review), outputStep("final")],
  edges: [workflowEdge("input", "again"), workflowEdge("again", "review"),
    { id: "more", source: "review", target: "again", loop: { until: { path: "output.content.stop", equals: true }, maxPasses: 3 } },
    { id: "done", source: "review", target: "final", kind: "fallback" }]
});
export const app = createOmega({ trace: new InMemoryTraceSink() });
`;
// One interrupt(), and two that wait in parallel; each resumes with its answer.
const GRAPHS = `
import operator
from typing import Annotated, TypedDict
from langgraph.graph import END, START, StateGraph
from langgraph.types import interrupt

class State(TypedDict):
    log: Annotated[list, operator.add]

def ask(state):
    return {"log": ["ask:" + str(interrupt({"question": "ok?"}))]}

def first(state):
    return {"log": ["first:" + str(interrupt({"question": "first?"}))]}

def second(state):
    return {"log": ["second:" + str(interrupt({"question": "second?"}))]}

def build(*nodes):
    graph = StateGraph(State)
    for name, function in nodes:
        graph.add_node(name, function)
        graph.add_edge(START, name)
        graph.add_edge(name, END)
    return graph.compile()

single = build(("ask", ask))
pair = build(("first", first), ("second", second))
`;

const servers = [];
const scratch = [];

async function freePort() {
  const server = createServer();
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  await new Promise((resolve) => server.close(resolve));
  return port;
}

/** Starts `omega serve` on a project folder; resolves with its URL once /health answers. */
async function startServe(project, label) {
  const root = mkdtempSync(join(tmpdir(), `omega-interrupt-ids-py-${label}-`));
  scratch.push(root);
  const port = await freePort();
  const env = {
    PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: root, TMPDIR: tmpdir(), OMEGA_NO_UPDATE_CHECK: "1", NO_COLOR: "1",
    NODE_NO_WARNINGS: "1", OMEGA_SERVE_TOKEN: `sha256:${DIGEST}`,
    ...(process.env.NODE_OPTIONS === undefined ? {} : { NODE_OPTIONS: process.env.NODE_OPTIONS })
  };
  const child = spawn(process.execPath, [CLI, "serve", "--project", project, "--host", "127.0.0.1", "--port", String(port),
    "--store", join(root, "runs.sqlite")], { cwd: REPO, env, stdio: ["ignore", "pipe", "pipe"] });
  const server = { child, log: "", url: `http://127.0.0.1:${port}` };
  child.stdout.setEncoding("utf8").on("data", (chunk) => { server.log += chunk; });
  child.stderr.setEncoding("utf8").on("data", (chunk) => { server.log += chunk; });
  servers.push(server);
  const deadline = Date.now() + 90_000;
  while (child.exitCode === null && child.signalCode === null && Date.now() < deadline) {
    const left = Math.max(1, Math.min(2_000, deadline - Date.now()));
    if ((await fetch(`${server.url}/health`, { signal: AbortSignal.timeout(left) }).catch(() => undefined))?.status === 200) return server;
    await sleep(100);
  }
  throw new Error(`omega serve did not answer /health:\n${server.log}`);
}

let native, bridge;

before(async () => {
  const base = join(REPO, ".omega");
  mkdirSync(base, { recursive: true });
  const nativeProject = mkdtempSync(join(base, "interrupt-ids-py-native-"));
  scratch.push(nativeProject);
  mkdirSync(join(nativeProject, "entries"));
  cpSync(join(FIXTURES, "approval-pair.ts"), join(nativeProject, "entries/approval-pair.ts"));
  writeFileSync(join(nativeProject, "entries/loop-wait.ts"), LOOP_WAIT);
  writeFileSync(join(nativeProject, "omega.studio.json"), JSON.stringify({ name: "interrupt-ids-py-native", entries: [
    { id: "approval-pair", kind: "workflow", module: "./entries/approval-pair.ts", export: "workflow", label: "Approval pair" },
    { id: "loop-wait", kind: "workflow", module: "./entries/loop-wait.ts", export: "workflow", label: "Loop wait" }
  ] }, null, 2));
  native = await startServe(nativeProject, "native");
  if (!HAVE_VENV) return;
  const bridgeProject = mkdtempSync(join(base, "interrupt-ids-py-bridge-"));
  scratch.push(bridgeProject);
  symlinkSync(VENV, join(bridgeProject, ".venv"), "dir");
  writeFileSync(join(bridgeProject, "graphs.py"), GRAPHS);
  writeFileSync(join(bridgeProject, "langgraph.json"), JSON.stringify({ graphs: { single: "./graphs.py:single", pair: "./graphs.py:pair" } }));
  bridge = await startServe(bridgeProject, "bridge");
});

after(async () => {
  for (const { child } of servers) {
    if (child.exitCode === null && child.signalCode === null) {
      const exited = once(child, "exit");
      child.kill("SIGTERM");
      const kill = setTimeout(() => child.kill("SIGKILL"), 10_000);
      await exited;
      clearTimeout(kill);
    }
  }
  for (const path of scratch) rmSync(path, { recursive: true, force: true });
});

/** Runs a Python program with the checkout's client on `server`; the program prints one JSON line, which is returned. */
function python(server, program) {
  const prelude = `
import json, os, sys
sys.path.insert(0, os.environ["OMEGA_PY_CLIENT"])
from omega_client import connect, RemoteAgentError
client = connect(os.environ["OMEGA_URL"], os.environ["OMEGA_TOKEN"])

def waiting(entry_id, body):
    thread = client.threads.create({"entryId": entry_id})
    run = client.runs.wait(body, thread_id=thread["id"])
    assert run["status"] == "waiting", run
    state = client.threads.get_state(thread["id"])
    rows = client.interrupts.list(thread_id=thread["id"], status="pending")["interrupts"]
    return thread, run, state, rows

def pending(thread):
    return client.interrupts.list(thread_id=thread["id"], status="pending")["interrupts"]
`;
  const run = spawnSync("python3", ["-I", "-c", prelude + program], {
    encoding: "utf8", timeout: 150_000,
    env: { PATH: process.env.PATH ?? "/usr/bin:/bin", OMEGA_PY_CLIENT: PYTHON_CLIENT, OMEGA_URL: server.url, OMEGA_TOKEN: TOKEN }
  });
  assert.equal(run.status, 0, `exit ${run.status}\nstdout:\n${run.stdout}\nstderr:\n${run.stderr}\nserver:\n${server.log}`);
  return JSON.parse(run.stdout.trim().split("\n").at(-1));
}

/** The ids of getState's interrupts are the pending rows' ids, in the same set. */
function assertRowIds(interrupts, rows) {
  assert.deepEqual(interrupts.map((entry) => entry.id).sort(), rows.map((row) => row.id).sort(), JSON.stringify(interrupts));
}

test("bridged LangGraph, one interrupt(): the unwrapped value with the row id; resolve by id, and command.resume by id", { skip: !HAVE_VENV && "NOT_RUN: no OMEGA_LANGGRAPH_VENV", timeout: 180_000 }, () => {
  const out = python(bridge, `
thread, run, state, rows = waiting("single", {"input": {"log": []}})
resolved = client.interrupts.resolve(state["interrupts"][0]["id"], {"decision": "answer", "answer": "yes"})
left = pending(thread)
thread2, run2, state2, rows2 = waiting("single", {"input": {"log": []}})
resumed = client.runs.wait(None, thread_id=thread2["id"], command={"resume": {state2["interrupts"][0]["id"]: "by id"}})
print(json.dumps({"run": run["id"], "interrupts": state["interrupts"], "rows": rows, "resolved": resolved["run"], "left": left, "resumed": resumed}))
`);
  assert.equal(out.rows.length, 1);
  assert.deepEqual(out.interrupts, [{ value: { question: "ok?" }, id: out.rows[0].id }]);
  assert.match(out.rows[0].id, new RegExp(`^${out.run}:wait:langgraph:id:[0-9a-f]+$`));
  assert.equal(out.resolved.status, "succeeded", bridge.log);
  assert.deepEqual(out.resolved.output.log, ["ask:yes"]);
  assert.deepEqual(out.left, []);
  assert.equal(out.resumed.status, "succeeded", bridge.log);
  assert.deepEqual(out.resumed.output.log, ["ask:by id"]);
});

test("bridged LangGraph, a pair of parallel interrupt()s: one entry each with its row id; resolve by id, and command.resume by ids", { skip: !HAVE_VENV && "NOT_RUN: no OMEGA_LANGGRAPH_VENV", timeout: 180_000 }, () => {
  const out = python(bridge, `
answers = {"first?": "one", "second?": "two"}
thread, run, state, rows = waiting("pair", {"input": {"log": []}})
head, tail = state["interrupts"]
first = client.interrupts.resolve(head["id"], {"decision": "answer", "answer": answers[head["value"]["question"]]})
last = client.interrupts.resolve(tail["id"], {"decision": "answer", "answer": answers[tail["value"]["question"]]})
left = pending(thread)
thread2, run2, state2, rows2 = waiting("pair", {"input": {"log": []}})
resume = {entry["id"]: answers[entry["value"]["question"]] for entry in state2["interrupts"]}
resumed = client.runs.wait(None, thread_id=thread2["id"], command={"resume": resume})
print(json.dumps({"interrupts": state["interrupts"], "rows": rows, "first": first["run"]["status"], "last": last["run"], "left": left,
                  "again": state2["interrupts"], "againRows": rows2, "resumed": resumed}))
`);
  assert.equal(out.rows.length, 2);
  assert.equal(out.interrupts.length, 2);
  assertRowIds(out.interrupts, out.rows);
  assert.deepEqual(out.interrupts.map((entry) => entry.value.question).sort(), ["first?", "second?"]);
  assert.equal(out.first, "waiting", "one answered, one still waits");
  assert.equal(out.last.status, "succeeded", bridge.log);
  assert.deepEqual([...out.last.output.log].sort(), ["first:one", "second:two"]);
  assert.deepEqual(out.left, []);
  assertRowIds(out.again, out.againRows);
  assert.equal(out.resumed.status, "succeeded", bridge.log);
  assert.deepEqual([...out.resumed.output.log].sort(), ["first:one", "second:two"]);
});

test("native approvals: each entry has its bound approval row id; resolve by id, and command.resume by ids", { timeout: 180_000 }, () => {
  const out = python(native, `
thread, run, state, rows = waiting("approval-pair", {"input": {"order": 1}})
first_entry, second_entry = state["interrupts"]
decided_first = client.interrupts.resolve(first_entry["id"], {"decision": "approve"})["interrupt"]["status"]
mid_state = client.threads.get_state(thread["id"])
mid_rows = pending(thread)
try:
    client.interrupts.resolve(second_entry["id"], {"decision": "approve"})
    stale_status = None
except RemoteAgentError as error:
    stale_status = error.status
decided_second = client.interrupts.resolve(mid_state["interrupts"][0]["id"], {"decision": "approve"})["interrupt"]["status"]
finished = client.runs.get(run["id"])
left = pending(thread)
thread2, run2, state2, rows2 = waiting("approval-pair", {"input": {"order": 2}})
one, two = state2["interrupts"]
resumed = client.runs.wait(None, thread_id=thread2["id"], command={"resume": {one["id"]: "approve", two["id"]: {"decision": "approve", "reason": "checked"}}})
thread3, run3, state3, rows3 = waiting("approval-pair", {"input": {"order": 3}})
try:
    client.runs.wait(None, thread_id=thread3["id"], command={"resume": {entry["id"]: {"plan": "pro"} for entry in state3["interrupts"]}})
    refused = None
except RemoteAgentError as error:
    refused = [error.code, error.status]
print(json.dumps({"run": run["id"], "interrupts": state["interrupts"], "rows": rows, "mid": mid_state["interrupts"], "midRows": mid_rows,
                  "staleStatus": stale_status, "decided": [decided_first, decided_second], "finished": finished["status"], "left": left,
                  "again": state2["interrupts"], "againRows": rows2, "resumed": resumed["status"], "refused": refused, "kept": len(pending(thread3))}))
`);
  assert.equal(out.rows.length, 2);
  assertRowIds(out.interrupts, out.rows);
  for (const entry of out.interrupts) assert.match(entry.id, /^approval:v1:[0-9a-f]{64}$/);
  assert.equal(new Set(out.interrupts.map((entry) => entry.id)).size, 2);
  assert.deepEqual(out.interrupts.map((entry) => entry.value.approvalId).sort(), ["discount", "refund"]);
  assert.equal(out.midRows.length, 1);
  assertRowIds(out.mid, out.midRows);
  assert.notEqual(out.mid[0].id, out.interrupts[1].id);
  assert.equal(out.mid[0].value.approvalId, out.interrupts[1].value.approvalId);
  assert.equal(out.staleStatus, 409);
  assert.deepEqual(out.decided, ["resolved", "resolved"]);
  assert.equal(out.finished, "succeeded", native.log);
  assert.deepEqual(out.left, []);
  assertRowIds(out.again, out.againRows);
  assert.equal(out.resumed, "succeeded", native.log);
  assert.deepEqual(out.refused, ["invalid_request", null]);
  assert.equal(out.kept, 2, "a refused resume answers nothing");
});

test("a native wait that waits again (loop passes): each pass's id is its row id; resolve by id, then command.resume by id", { timeout: 180_000 }, () => {
  const out = python(native, `
thread, run, state, rows = waiting("loop-wait", {"input": {"n": 1}})
first = client.interrupts.resolve(state["interrupts"][0]["id"], {"decision": "answer", "answer": "a"})
second = client.threads.get_state(thread["id"])
second_rows = pending(thread)
resumed = client.runs.wait(None, thread_id=thread["id"], command={"resume": {second["interrupts"][0]["id"]: "b"}})
third = client.threads.get_state(thread["id"])
done = client.runs.wait(None, thread_id=thread["id"], command={"resume": {third["interrupts"][0]["id"]: "c"}})
print(json.dumps({"run": run["id"], "ids": [state["interrupts"][0]["id"]], "rows": rows, "state": state["interrupts"], "first": first["run"]["status"],
                  "second": second["interrupts"], "secondRows": second_rows, "resumed": resumed["status"], "third": third["interrupts"], "done": done["status"]}))
`);
  assert.deepEqual(out.ids, [`${out.run}:wait:again#pass1`]);
  assertRowIds(out.state, out.rows);
  assert.equal(out.first, "waiting", "the wait comes back");
  assert.deepEqual(out.second.map((entry) => entry.id), [`${out.run}:wait:again#pass2`]);
  assertRowIds(out.second, out.secondRows);
  assert.equal(out.resumed, "waiting", "pass 3 waits");
  assert.deepEqual(out.third.map((entry) => entry.id), [`${out.run}:wait:again#pass3`]);
  assert.equal(out.done, "succeeded", native.log);
});
