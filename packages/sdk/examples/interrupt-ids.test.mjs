// getState's interrupt ids against real `omega serve` processes on 127.0.0.1: each id is the row id of GET /studio/v1/interrupts, so
// interrupts.resolve(id) answers it (200) and command.resume keyed by it resumes the run. Four kinds of pause:
//   - a bridged LangGraph graph with one interrupt() (row key langgraph:id:<id>) and with a pair of parallel interrupt()s;
//   - a native approval pair (rows run:approval:<approvalId>);
//   - a native wait that waits again in a loop (rows run:wait:again#pass1, #pass2, ...).
// The bridged graphs run in a REAL Python LangGraph child: OMEGA_LANGGRAPH_VENV names a venv holding langgraph, langgraph-checkpoint-sqlite and aiosqlite (both are in that lock; a venv built by hand with only langgraph fails the bridge cases) (made by
// scripts/python-fixtures/setup-venvs.sh <dir> langgraph-python); without it those two cases are NOT_RUN, not a pass. The native
// entries are deterministic workflows (no model, no key, nothing leaves the machine). The project copies live in the ignored
// .omega directory. Needs a built checkout (pnpm install && pnpm build).
// Run: OMEGA_LANGGRAPH_VENV=<dir>/langgraph-python node --test packages/sdk/examples/interrupt-ids.test.mjs
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { once } from "node:events";
import { cpSync, existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { connect } from "../dist/index.js";

const REPO = fileURLToPath(new URL("../../../", import.meta.url));
const CLI = join(REPO, "packages/cli/dist/index.js");
const FIXTURES = join(REPO, "packages/studio/fixtures/studio-fixture/entries");
const TOKEN = randomBytes(32).toString("base64url");
const DIGEST = createHash("sha256").update(TOKEN).digest("hex");
const VENV = process.env.OMEGA_LANGGRAPH_VENV;
const HAVE_VENV = VENV !== undefined && existsSync(join(VENV, "bin/python"));
if (!HAVE_VENV) console.info("NOT_RUN: the bridged interrupt cases need OMEGA_LANGGRAPH_VENV (a venv with langgraph, from setup-venvs.sh langgraph-python)");
const TIMEOUT_MS = 30_000;
const signal = () => AbortSignal.timeout(TIMEOUT_MS);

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
  const root = mkdtempSync(join(tmpdir(), `omega-interrupt-ids-${label}-`));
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
  const nativeProject = mkdtempSync(join(base, "interrupt-ids-native-"));
  scratch.push(nativeProject);
  mkdirSync(join(nativeProject, "entries"));
  cpSync(join(FIXTURES, "approval-pair.ts"), join(nativeProject, "entries/approval-pair.ts"));
  writeFileSync(join(nativeProject, "entries/loop-wait.ts"), LOOP_WAIT);
  writeFileSync(join(nativeProject, "omega.studio.json"), JSON.stringify({ name: "interrupt-ids-native", entries: [
    { id: "approval-pair", kind: "workflow", module: "./entries/approval-pair.ts", export: "workflow", label: "Approval pair" },
    { id: "loop-wait", kind: "workflow", module: "./entries/loop-wait.ts", export: "workflow", label: "Loop wait" }
  ] }, null, 2));
  native = await startServe(nativeProject, "native");
  if (!HAVE_VENV) return;
  const bridgeProject = mkdtempSync(join(base, "interrupt-ids-bridge-"));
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

/** A thread waiting at `entryId`: its run, its getState interrupts, and the pending rows of GET /studio/v1/interrupts. */
async function waiting(server, entryId, input) {
  const client = connect(server.url, { token: TOKEN });
  const thread = await client.threads.create({ entryId });
  const run = await client.runs.wait({ input }, { threadId: thread.id, signal: signal() });
  assert.equal(run.status, "waiting", server.log);
  const state = await client.threads.getState(thread.id);
  const rows = (await client.interrupts.list({ threadId: thread.id, status: "pending" })).interrupts;
  return { client, thread, run, state, rows };
}

/** The ids of getState's interrupts are the pending rows' ids, in the same set. */
function assertRowIds(state, rows) {
  assert.deepEqual([...state.interrupts.map((entry) => entry.id)].sort(), rows.map((row) => row.id).sort(), JSON.stringify(state.interrupts));
}

test("bridged LangGraph, one interrupt(): the unwrapped value with the row id; resolve by id, and command.resume by id", { skip: !HAVE_VENV && "NOT_RUN: no OMEGA_LANGGRAPH_VENV", timeout: 180_000 }, async () => {
  const { client, thread, run, state, rows } = await waiting(bridge, "single", { log: [] });
  assert.equal(rows.length, 1);
  assert.deepEqual(state.interrupts, [{ value: { question: "ok?" }, id: rows[0].id }]);
  assert.match(rows[0].id, new RegExp(`^${run.id}:wait:langgraph:id:[0-9a-f]+$`));
  const resolved = await client.interrupts.resolve(state.interrupts[0].id, { decision: "answer", answer: "yes" });
  assert.equal(resolved.run.status, "succeeded", bridge.log);
  assert.deepEqual(resolved.run.output.log, ["ask:yes"]);
  assert.deepEqual((await client.interrupts.list({ threadId: thread.id, status: "pending" })).interrupts, []);

  const other = await waiting(bridge, "single", { log: [] });
  const resumed = await other.client.runs.wait({ command: { resume: { [other.state.interrupts[0].id]: "by id" } } }, { threadId: other.thread.id, signal: signal() });
  assert.equal(resumed.status, "succeeded", bridge.log);
  assert.deepEqual(resumed.output.log, ["ask:by id"]);
});

test("bridged LangGraph, a pair of parallel interrupt()s: one entry each with its row id; resolve by id, and command.resume by ids", { skip: !HAVE_VENV && "NOT_RUN: no OMEGA_LANGGRAPH_VENV", timeout: 180_000 }, async () => {
  const { client, thread, state, rows } = await waiting(bridge, "pair", { log: [] });
  assert.equal(rows.length, 2);
  assert.equal(state.interrupts.length, 2);
  assertRowIds(state, rows);
  assert.deepEqual(state.interrupts.map((entry) => entry.value.question).sort(), ["first?", "second?"]);
  const answers = { "first?": "one", "second?": "two" };
  const [head, tail] = state.interrupts;
  const first = await client.interrupts.resolve(head.id, { decision: "answer", answer: answers[head.value.question] });
  assert.equal(first.run.status, "waiting", "one answered, one still waits");
  const last = await client.interrupts.resolve(tail.id, { decision: "answer", answer: answers[tail.value.question] });
  assert.equal(last.run.status, "succeeded", bridge.log);
  assert.deepEqual([...last.run.output.log].sort(), ["first:one", "second:two"]);
  assert.deepEqual((await client.interrupts.list({ threadId: thread.id, status: "pending" })).interrupts, []);

  const other = await waiting(bridge, "pair", { log: [] });
  assertRowIds(other.state, other.rows);
  const resume = Object.fromEntries(other.state.interrupts.map((entry) => [entry.id, answers[entry.value.question]]));
  const resumed = await other.client.runs.wait({ command: { resume } }, { threadId: other.thread.id, signal: signal() });
  assert.equal(resumed.status, "succeeded", bridge.log);
  assert.deepEqual([...resumed.output.log].sort(), ["first:one", "second:two"]);
});

test("native approvals: each entry has its bound approval row id; resolve by id, and command.resume by ids", { timeout: 180_000 }, async () => {
  const { client, thread, run, state, rows } = await waiting(native, "approval-pair", { order: 1 });
  assert.equal(rows.length, 2);
  assertRowIds(state, rows);
  for (const entry of state.interrupts) assert.match(entry.id, /^approval:v1:[0-9a-f]{64}$/);
  assert.equal(new Set(state.interrupts.map((entry) => entry.id)).size, 2);
  assert.deepEqual(state.interrupts.map((entry) => entry.value.approvalId).sort(), ["discount", "refund"]);
  const [firstApproval, secondApproval] = state.interrupts;
  const decidedFirst = await client.interrupts.resolve(firstApproval.id, { decision: "approve" });
  assert.equal(decidedFirst.interrupt.status, "resolved");
  // Resolving one approval moves the run to a new checkpoint, so the remaining approval gets a fresh bound id.
  const nextState = await client.threads.getState(thread.id);
  const nextRows = (await client.interrupts.list({ threadId: thread.id, status: "pending" })).interrupts;
  assert.equal(nextRows.length, 1);
  assertRowIds(nextState, nextRows);
  assert.notEqual(nextState.interrupts[0].id, secondApproval.id);
  assert.equal(nextState.interrupts[0].value.approvalId, secondApproval.value.approvalId);
  await assert.rejects(client.interrupts.resolve(secondApproval.id, { decision: "approve" }), (error) => error.status === 409);
  const decidedSecond = await client.interrupts.resolve(nextState.interrupts[0].id, { decision: "approve" });
  assert.equal(decidedSecond.interrupt.status, "resolved");
  assert.equal((await client.runs.get(run.id)).status, "succeeded", native.log);
  assert.deepEqual((await client.interrupts.list({ threadId: thread.id, status: "pending" })).interrupts, []);

  const other = await waiting(native, "approval-pair", { order: 2 });
  assertRowIds(other.state, other.rows);
  const [one, two] = other.state.interrupts;
  const resumed = await other.client.runs.wait({ command: { resume: { [one.id]: "approve", [two.id]: { decision: "approve", reason: "checked" } } } },
    { threadId: other.thread.id, signal: signal() });
  assert.equal(resumed.status, "succeeded", native.log);
  const refused = await waiting(native, "approval-pair", { order: 3 });
  await assert.rejects(refused.client.runs.wait({ command: { resume: Object.fromEntries(refused.state.interrupts.map((entry) => [entry.id, { plan: "pro" }])) } },
    { threadId: refused.thread.id, signal: signal() }), (error) => error.code === "invalid_request" && error.status === null);
  assert.equal((await refused.client.interrupts.list({ threadId: refused.thread.id, status: "pending" })).interrupts.length, 2, "a refused resume answers nothing");
});

test("a native wait that waits again (loop passes): each pass's id is its row id; resolve by id, then command.resume by id", { timeout: 180_000 }, async () => {
  const { client, thread, run, state, rows } = await waiting(native, "loop-wait", { n: 1 });
  assert.deepEqual(state.interrupts.map((entry) => entry.id), [`${run.id}:wait:again#pass1`]);
  assertRowIds(state, rows);
  const first = await client.interrupts.resolve(state.interrupts[0].id, { decision: "answer", answer: "a" });
  assert.equal(first.run.status, "waiting", "the wait comes back");
  const second = await client.threads.getState(thread.id);
  assert.deepEqual(second.interrupts.map((entry) => entry.id), [`${run.id}:wait:again#pass2`]);
  assertRowIds(second, (await client.interrupts.list({ threadId: thread.id, status: "pending" })).interrupts);
  const resumed = await client.runs.wait({ command: { resume: { [second.interrupts[0].id]: "b" } } }, { threadId: thread.id, signal: signal() });
  assert.equal(resumed.status, "waiting", "pass 3 waits");
  const third = await client.threads.getState(thread.id);
  assert.deepEqual(third.interrupts.map((entry) => entry.id), [`${run.id}:wait:again#pass3`]);
  const done = await client.runs.wait({ command: { resume: { [third.interrupts[0].id]: "c" } } }, { threadId: thread.id, signal: signal() });
  assert.equal(done.status, "succeeded", native.log);
});
