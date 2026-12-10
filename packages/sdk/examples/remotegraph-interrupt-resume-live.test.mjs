// A resume map keyed by the `__interrupt__` ids a RemoteGraph handed out, against real servers on 127.0.0.1: `omega serve` of a
// Python LangGraph bridge entry with two interrupts in one pass and of a native workflow with a wait step, and
// `langgraph dev` (the oracle) running the same graph.py. LangGraph users write
// Command(resume={i.id: v for i in state["__interrupt__"]}); the ids come from an invoke result, getState tasks and a stream
// part, and resuming with them gives the oracle's final state, one id at a time or all together, in both clients. A map keyed by
// the LangGraph id keeps working, and an unknown id is refused. Deterministic, no model call.
// Opt in with OMEGA_CLOUD_PROCESS_TESTS=1 and a provisioned Python 3.12 venv with langgraph-cli, langgraph-checkpoint-sqlite and aiosqlite (PYTHON, default
// $HOME/py312/bin/python); OMEGA_LIVE_PORT_BASE picks the first of the loopback ports used (default: free ports).
// Run: node --test packages/sdk/examples/remotegraph-interrupt-resume-live.test.mjs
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
import { connect, remoteGraph } from "../dist/index.js";
import { Client as LangGraphClient } from "../dist/langgraph/index.js";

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

def one_node(state: State):
    return {"steps": ["one:" + repr(interrupt({"question": "One?"}))]}

single = StateGraph(State)
single.add_node("one", one_node)
single.add_edge(START, "one")
single.add_edge("one", END)
one_graph = single.compile()
`;
const WORKFLOW = `import { createOmega, defineWorkflow, InMemoryTraceSink, inputStep, outputStep, waitStep } from '@omega/core';
export const workflow = defineWorkflow({ id: 'review', name: 'Review', steps: [inputStep('input'),
  waitStep('plan', { label: 'Plan', resumeKey: 'plan-change', reason: 'Which plan?' }), outputStep('final')] });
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
  const home = mkdtempSync(join(tmpdir(), "omega-interrupt-resume-live-"));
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
  bridge = await serveProject("interrupt-resume-live-bridge", {
    "graph.py": GRAPH, "langgraph.json": JSON.stringify({ graphs: { two: "./graph.py:two_graph", one: "./graph.py:one_graph" } }),
    "omega.studio.json": JSON.stringify({ entries: [], foreignSources: [{ format: "langgraph", path: "./langgraph.json" }] })
  }, true);
  native = await serveProject("interrupt-resume-live-native", {
    "review.ts": WORKFLOW,
    "omega.studio.json": JSON.stringify({ entries: [{ id: "review", kind: "workflow", module: "./review.ts", export: "workflow" }] })
  }, false);
  const dir = mkdtempSync(join(REPO, ".omega", "interrupt-resume-live-oracle-"));
  scratch.push(dir);
  writeFileSync(join(dir, "graph.py"), GRAPH);
  writeFileSync(join(dir, "langgraph.json"), JSON.stringify({ graphs: { two: "./graph.py:two_graph", one: "./graph.py:one_graph" }, dependencies: ["."] }));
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

const get = async (server, path) => (await fetch(server.url + path, { headers: { authorization: `Bearer ${TOKEN}` } }));
const threadFor = async (server, entryId) => ({ configurable: { thread_id: (await server.client.threads.create({ entryId })).id } });
const finalSteps = (state) => [...state.steps].sort();

// LangGraph's own answer for the same graph, over the LangGraph HTTP API: the final state after resuming with the ids it handed out.
async function oracleRun(body, threadId) {
  const call = async (path, payload) => (await fetch(`${oracle.url}${path}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(payload) })).json();
  const id = threadId ?? (await call("/threads", {})).thread_id;
  return { id, answer: await call(`/threads/${id}/runs/wait`, { assistant_id: "two", ...body }) };
}
const answers = (items) => Object.fromEntries(items.map((item) => [item.id, `v-${item.value.question}`]));
const expectedSteps = ["left:v-Left?", "right:v-Right?"];

test("the oracle: resuming with the ids it handed out finishes both interrupts, or one at a time", { skip: !ready, timeout: 180_000 }, async () => {
  const first = await oracleRun({ input: INPUT });
  assert.equal(first.answer.__interrupt__.length, 2, JSON.stringify(first.answer));
  const done = await oracleRun({ command: { resume: answers(first.answer.__interrupt__) } }, first.id);
  assert.deepEqual(finalSteps(done.answer), expectedSteps);
  const split = await oracleRun({ input: INPUT });
  const [one, other] = split.answer.__interrupt__;
  const half = await oracleRun({ command: { resume: answers([one]) } }, split.id);
  assert.equal(half.answer.__interrupt__.length, 1, JSON.stringify(half.answer));
  const rest = await oracleRun({ command: { resume: answers([other]) } }, split.id);
  assert.deepEqual(finalSteps(rest.answer), expectedSteps);
});

test("remoteGraph (JavaScript) resumes a bridge entry with a map keyed by the invoke result's ids", { skip: !ready, timeout: 180_000 }, async () => {
  const graph = remoteGraph(bridge.client, { entry: "two" });
  const config = await threadFor(bridge, "two");
  const waiting = await graph.invoke(INPUT, config);
  assert.equal(waiting.__interrupt__.length, 2, JSON.stringify(waiting));
  const done = await graph.invoke({ resume: answers(waiting.__interrupt__) }, config);
  assert.deepEqual(finalSteps(done), expectedSteps, JSON.stringify(done));
});

test("remoteGraph (JavaScript) resumes with the ids of getState tasks and of a stream part", { skip: !ready, timeout: 180_000 }, async () => {
  const graph = remoteGraph(bridge.client, { entry: "two" });
  const config = await threadFor(bridge, "two");
  await graph.invoke(INPUT, config);
  const state = await graph.getState(config);
  const fromState = state.tasks.flatMap((task) => task.interrupts ?? []);
  assert.equal(fromState.length, 2, JSON.stringify(state.tasks));
  const done = await graph.invoke({ resume: answers(fromState) }, config);
  assert.deepEqual(finalSteps(done), expectedSteps, JSON.stringify(done));
  const other = await threadFor(bridge, "two");
  const parts = [];
  for await (const part of graph.stream(INPUT, other, { streamMode: ["updates"], frameView: "langgraph" })) parts.push(part);
  const fromStream = parts.filter((part) => part.event === "updates" && part.data !== null && typeof part.data === "object" && Object.hasOwn(part.data, "__interrupt__")).flatMap((part) => part.data.__interrupt__);
  assert.equal(fromStream.length, 2, JSON.stringify(parts.map((part) => [part.event, part.data])));
  const streamed = await graph.invoke({ resume: answers(fromStream) }, other);
  assert.deepEqual(finalSteps(streamed), expectedSteps, JSON.stringify(streamed));
});

test("remoteGraph (JavaScript): one id resumed leaves the other pending, and the second resume completes the run", { skip: !ready, timeout: 180_000 }, async () => {
  const graph = remoteGraph(bridge.client, { entry: "two" });
  const config = await threadFor(bridge, "two");
  const waiting = await graph.invoke(INPUT, config);
  const [one, other] = waiting.__interrupt__;
  const half = await graph.invoke({ resume: answers([one]) }, config);
  assert.equal(half.__interrupt__?.length, 1, JSON.stringify(half));
  assert.equal(half.__interrupt__[0].id, other.id);
  const done = await graph.invoke({ resume: answers([other]) }, config);
  assert.deepEqual(finalSteps(done), expectedSteps, JSON.stringify(done));
});

test("a map keyed by the LangGraph id still resumes, and an unknown id is refused with nothing decided and no answer value in the error", { skip: !ready, timeout: 180_000 }, async () => {
  const graph = remoteGraph(bridge.client, { entry: "two" });
  const config = await threadFor(bridge, "two");
  const waiting = await graph.invoke(INPUT, config);
  const rows = (await (await get(bridge, `/studio/v1/interrupts?runId=${encodeURIComponent(waiting.runId)}`)).json()).interrupts;
  const byLangGraphId = Object.fromEntries(rows.map((row) => [row.key.slice("langgraph:id:".length), `v-${row.input.question}`]));
  await assert.rejects(graph.invoke({ resume: { "no-such-interrupt": "secret-answer-value", ...answers(waiting.__interrupt__.slice(0, 1)) } }, config),
    (error) => error.code === "invalid_interrupt_batch" && !String(error.message).includes("secret-answer-value"));
  const still = (await (await get(bridge, `/studio/v1/interrupts?runId=${encodeURIComponent(waiting.runId)}&status=pending`)).json()).interrupts;
  assert.equal(still.length, 2, "the refused batch decided nothing");
  const done = await graph.invoke({ resume: byLangGraphId }, config);
  assert.deepEqual(finalSteps(done), expectedSteps, JSON.stringify(done));
});

test("a native entry's single wait resumes with a map keyed by its listed id", { skip: !ready, timeout: 180_000 }, async () => {
  const graph = remoteGraph(native.client, { entry: "review" });
  const config = await threadFor(native, "review");
  const waiting = await graph.invoke(INPUT, config);
  assert.equal(waiting.__interrupt__.length, 1, JSON.stringify(waiting));
  const [item] = waiting.__interrupt__;
  const done = await graph.invoke({ resume: { [item.id]: "team" } }, config);
  assert.equal(done.__interrupt__, undefined, JSON.stringify(done));
});

test("the Python client resumes a bridge entry with maps keyed by the invoke result's ids, one at a time and together", { skip: !ready, timeout: 240_000 }, () => {
  const program = `
import json, os, sys
sys.path.insert(0, os.environ["OMEGA_PY_CLIENT"])
from omega_client import connect, RemoteGraph
client = connect(os.environ["BRIDGE_URL"], os.environ["OMEGA_TOKEN"])
graph = RemoteGraph(client, entry="two")
def config():
    return {"configurable": {"thread_id": client.threads.create({"entryId": "two"})["id"]}}
def answers(items):
    return {item["id"]: "v-" + item["value"]["question"] for item in items}
out = {}
cfg = config()
waiting = graph.invoke({"steps": []}, cfg)
out["together"] = graph.invoke({"resume": answers(waiting["__interrupt__"])}, cfg)
cfg = config()
waiting = graph.invoke({"steps": []}, cfg)
one, other = waiting["__interrupt__"]
out["half"] = graph.invoke({"resume": answers([one])}, cfg)
out["rest"] = graph.invoke({"resume": answers([other])}, cfg)
print(json.dumps(out))
`;
  const run = spawnSync(PYTHON, ["-I", "-c", program], { encoding: "utf8", timeout: 200_000, env: {
    PATH: process.env.PATH ?? "/usr/bin:/bin", OMEGA_PY_CLIENT: PYTHON_CLIENT, OMEGA_TOKEN: TOKEN, BRIDGE_URL: bridge.url } });
  assert.equal(run.status, 0, `exit ${run.status}\n${run.stdout}\n${run.stderr}`);
  const out = JSON.parse(run.stdout.trim().split("\n").at(-1));
  assert.deepEqual(finalSteps(out.together), expectedSteps, JSON.stringify(out.together));
  assert.equal(out.half.__interrupt__.length, 1, JSON.stringify(out.half));
  assert.deepEqual(finalSteps(out.rest), expectedSteps, JSON.stringify(out.rest));
});

const pendingOf = async (server, threadId) =>
  (await (await get(server, `/studio/v1/interrupts?status=pending&threadId=${encodeURIComponent(threadId)}`)).json()).interrupts;

test("the oracle: an interrupt id of another thread resolves nothing", { skip: !ready, timeout: 180_000 }, async () => {
  const a = await oracleRun({ input: INPUT });
  const b = await oracleRun({ input: INPUT });
  const foreign = a.answer.__interrupt__[0].id;
  const own = new Set(b.answer.__interrupt__.map((item) => item.id));
  const after = await oracleRun({ command: { resume: { [foreign]: "x" } } }, b.id);
  console.info(`oracle foreign id shared with B: ${own.has(foreign)}; answer: ${JSON.stringify(after.answer)}`);
  const pending = async (id) => (await (await fetch(`${oracle.url}/threads/${id}/state`)).json()).tasks.flatMap((task) => task.interrupts);
  assert.equal((await pending(a.id)).length, 2, "thread A is unchanged");
  if (!own.has(foreign)) assert.equal((await pending(b.id)).length, 2, "thread B is unchanged");
});

test("remoteGraph (JavaScript): a resume map naming another thread's interrupt is refused, and neither thread changes", { skip: !ready, timeout: 180_000 }, async () => {
  const graph = remoteGraph(bridge.client, { entry: "two" });
  const configA = await threadFor(bridge, "two");
  const configB = await threadFor(bridge, "two");
  const a = await graph.invoke(INPUT, configA);
  const b = await graph.invoke(INPUT, configB);
  assert.equal(a.__interrupt__.length, 2);
  assert.equal(b.__interrupt__.length, 2);
  const idA = configA.configurable.thread_id, idB = configB.configurable.thread_id;
  const beforeA = (await pendingOf(bridge, idA)).map((row) => row.id).sort();
  const beforeB = (await pendingOf(bridge, idB)).map((row) => row.id).sort();
  await assert.rejects(graph.invoke({ resume: { [a.__interrupt__[0].id]: "x" } }, configB),
    (error) => error.code === "invalid_interrupt_batch");
  assert.deepEqual((await pendingOf(bridge, idA)).map((row) => row.id).sort(), beforeA, "thread A still has both");
  assert.deepEqual((await pendingOf(bridge, idB)).map((row) => row.id).sort(), beforeB, "thread B is unchanged");
  const rowA = (await pendingOf(bridge, idA))[0];
  await assert.rejects(graph.invoke({ resume: { [rowA.key.slice("langgraph:id:".length)]: "x" } }, configB),
    (error) => error.code === "invalid_interrupt_batch");
  assert.equal((await pendingOf(bridge, idA)).length, 2);
  const done = await graph.invoke({ resume: answers(a.__interrupt__) }, configA);
  assert.deepEqual(finalSteps(done), expectedSteps, JSON.stringify(done));
});

test("the Python client: a resume map naming another thread's interrupt is refused, and neither thread changes", { skip: !ready, timeout: 240_000 }, () => {
  const program = `
import json, os, sys
sys.path.insert(0, os.environ["OMEGA_PY_CLIENT"])
from omega_client import connect, RemoteGraph
client = connect(os.environ["BRIDGE_URL"], os.environ["OMEGA_TOKEN"])
graph = RemoteGraph(client, entry="two")
def config():
    return {"configurable": {"thread_id": client.threads.create({"entryId": "two"})["id"]}}
def pending(cfg):
    tid = cfg["configurable"]["thread_id"]
    return sorted(row["id"] for row in client.request("GET", "/studio/v1/interrupts?status=pending&threadId=" + tid)["interrupts"])
ca, cb = config(), config()
a = graph.invoke({"steps": []}, ca)
b = graph.invoke({"steps": []}, cb)
before = [pending(ca), pending(cb)]
code = None
try:
    graph.invoke({"resume": {a["__interrupt__"][0]["id"]: "x"}}, cb)
except Exception as error:
    code = getattr(error, "code", repr(error))
print(json.dumps({"code": code, "same": [pending(ca), pending(cb)] == before, "count": len(before[0])}))
`;
  const run = spawnSync(PYTHON, ["-I", "-c", program], { encoding: "utf8", timeout: 200_000, env: {
    PATH: process.env.PATH ?? "/usr/bin:/bin", OMEGA_PY_CLIENT: PYTHON_CLIENT, OMEGA_TOKEN: TOKEN, BRIDGE_URL: bridge.url } });
  assert.equal(run.status, 0, `exit ${run.status}\n${run.stdout}\n${run.stderr}`);
  const out = JSON.parse(run.stdout.trim().split("\n").at(-1));
  assert.equal(out.code, "invalid_interrupt_batch", JSON.stringify(out));
  assert.equal(out.same, true, JSON.stringify(out));
  assert.equal(out.count, 2);
});

const leftOf = (items) => items.find((item) => item.value.question === "Left?");
const rightOf = (items) => items.find((item) => item.value.question === "Right?");

test("the oracle: an id already answered, sent again with one interrupt waiting, leaves it pending; a map of other keys is the answer", { skip: !ready, timeout: 180_000 }, async () => {
  const first = await oracleRun({ input: INPUT });
  const left = leftOf(first.answer.__interrupt__);
  const half = await oracleRun({ command: { resume: answers([left]) } }, first.id);
  assert.equal(half.answer.__interrupt__.length, 1, JSON.stringify(half.answer));
  const again = await oracleRun({ command: { resume: { [left.id]: "L2" } } }, first.id);
  console.info(`oracle answered id again: ${JSON.stringify(again.answer)}`);
  assert.equal(again.answer.__interrupt__?.length, 1, JSON.stringify(again.answer));
  const other = await oracleRun({ input: INPUT });
  const l = leftOf(other.answer.__interrupt__);
  await oracleRun({ command: { resume: answers([l]) } }, other.id);
  const done = await oracleRun({ command: { resume: { nope: "x" } } }, other.id);
  console.info(`oracle non-id map: ${JSON.stringify(done.answer)}`);
  assert.ok(done.answer.steps.some((step) => step.startsWith("right:") && step.includes("nope")), JSON.stringify(done.answer));
});

test("remoteGraph (JavaScript): an id already answered, sent again with one interrupt waiting, is refused and the other stays pending; a map of other keys is the answer", { skip: !ready, timeout: 180_000 }, async () => {
  const graph = remoteGraph(bridge.client, { entry: "two" });
  const config = await threadFor(bridge, "two");
  const waiting = await graph.invoke(INPUT, config);
  const left = leftOf(waiting.__interrupt__), right = rightOf(waiting.__interrupt__);
  const half = await graph.invoke({ resume: answers([left]) }, config);
  assert.equal(half.__interrupt__?.length, 1, JSON.stringify(half));
  const threadId = config.configurable.thread_id;
  await assert.rejects(graph.invoke({ resume: { [left.id]: "L2" } }, config), (error) => error.code === "invalid_interrupt_batch");
  const pending = await pendingOf(bridge, threadId);
  assert.equal(pending.length, 1, JSON.stringify(pending));
  const done = await graph.invoke({ resume: { [right.id]: "R" } }, config);
  assert.deepEqual(finalSteps(done), ["left:v-Left?", "right:R"], JSON.stringify(done));
  const other = await threadFor(bridge, "two");
  const w2 = await graph.invoke(INPUT, other);
  await graph.invoke({ resume: answers([leftOf(w2.__interrupt__)]) }, other);
  const value = await graph.invoke({ resume: { nope: "x" } }, other);
  assert.ok(value.steps.some((step) => step.startsWith("right:") && step.includes("nope")), JSON.stringify(value));
});

test("the Python client: an id already answered, sent again with one interrupt waiting, is refused and the other stays pending; a map of other keys is the answer", { skip: !ready, timeout: 240_000 }, () => {
  const program = `
import json, os, sys
sys.path.insert(0, os.environ["OMEGA_PY_CLIENT"])
from omega_client import connect, RemoteGraph
client = connect(os.environ["BRIDGE_URL"], os.environ["OMEGA_TOKEN"])
graph = RemoteGraph(client, entry="two")
def config():
    return {"configurable": {"thread_id": client.threads.create({"entryId": "two"})["id"]}}
def pending(cfg):
    tid = cfg["configurable"]["thread_id"]
    return len(client.request("GET", "/studio/v1/interrupts?status=pending&threadId=" + tid)["interrupts"])
def pick(items, q):
    return next(i for i in items if i["value"]["question"] == q)
out = {}
cfg = config()
w = graph.invoke({"steps": []}, cfg)
left, right = pick(w["__interrupt__"], "Left?"), pick(w["__interrupt__"], "Right?")
graph.invoke({"resume": {left["id"]: "v-Left?"}}, cfg)
try:
    graph.invoke({"resume": {left["id"]: "L2"}}, cfg)
    out["code"] = None
except Exception as error:
    out["code"] = getattr(error, "code", repr(error))
out["pending"] = pending(cfg)
out["done"] = sorted(graph.invoke({"resume": {right["id"]: "R"}}, cfg)["steps"])
cfg = config()
w = graph.invoke({"steps": []}, cfg)
graph.invoke({"resume": {pick(w["__interrupt__"], "Left?")["id"]: "v-Left?"}}, cfg)
out["value"] = sorted(graph.invoke({"resume": {"nope": "x"}}, cfg)["steps"])
print(json.dumps(out))
`;
  const run = spawnSync(PYTHON, ["-I", "-c", program], { encoding: "utf8", timeout: 200_000, env: {
    PATH: process.env.PATH ?? "/usr/bin:/bin", OMEGA_PY_CLIENT: PYTHON_CLIENT, OMEGA_TOKEN: TOKEN, BRIDGE_URL: bridge.url } });
  assert.equal(run.status, 0, `exit ${run.status}\n${run.stdout}\n${run.stderr}`);
  const out = JSON.parse(run.stdout.trim().split("\n").at(-1));
  assert.equal(out.code, "invalid_interrupt_batch", JSON.stringify(out));
  assert.equal(out.pending, 1, JSON.stringify(out));
  assert.deepEqual(out.done, ["left:v-Left?", "right:R"], JSON.stringify(out));
  assert.ok(out.value.some((step) => step.startsWith("right:") && step.includes("nope")), JSON.stringify(out));
});

// With one interrupt waiting, an object is an interrupt-id map only when every key is an interrupt id (LangGraph's rule); any other
// object is the answer value. The oracle's final state is the reference for each object.
const HEX = "a".repeat(32);
const VALUES = { mixed: { [HEX]: "v1", plain: "v2" }, waitKey: { "release:wait:notes": "n" }, plain: { k: 1 } };

async function oracleOne(value) {
  const call = async (path, payload) => (await fetch(`${oracle.url}${path}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(payload) })).json();
  const id = (await call("/threads", {})).thread_id;
  await call(`/threads/${id}/runs/wait`, { assistant_id: "one", input: INPUT });
  return call(`/threads/${id}/runs/wait`, { assistant_id: "one", command: { resume: value } });
}

test("remoteGraph (JavaScript): with one interrupt waiting, an object that is not all interrupt ids is the answer value, as in the oracle", { skip: !ready, timeout: 240_000 }, async () => {
  const graph = remoteGraph(bridge.client, { entry: "one" });
  for (const [name, value] of Object.entries(VALUES)) {
    const config = await threadFor(bridge, "one");
    const waiting = await graph.invoke(INPUT, config);
    assert.equal(waiting.__interrupt__.length, 1, name);
    const done = await graph.invoke({ resume: value }, config);
    const expected = await oracleOne(value);
    assert.deepEqual(done.steps, expected.steps, `${name}: ${JSON.stringify(done)} vs oracle ${JSON.stringify(expected)}`);
    assert.equal(done.steps.length, 1, name);
  }
});

test("with one interrupt waiting, an object whose keys are all interrupt ids and none waits is refused in both clients, and the oracle resolves nothing", { skip: !ready, timeout: 240_000 }, async () => {
  const value = { [HEX]: "v1", ["b".repeat(32)]: "v2" };
  const expected = await oracleOne(value);
  assert.deepEqual(expected.steps, [], JSON.stringify(expected));
  const graph = remoteGraph(bridge.client, { entry: "one" });
  const config = await threadFor(bridge, "one");
  await graph.invoke(INPUT, config);
  await assert.rejects(graph.invoke({ resume: value }, config), (error) => error.code === "invalid_interrupt_batch");
  assert.equal((await pendingOf(bridge, config.configurable.thread_id)).length, 1, "nothing was decided");
  const program = `
import json, os, sys
sys.path.insert(0, os.environ["OMEGA_PY_CLIENT"])
from omega_client import connect, RemoteGraph, RemoteAgentError
client = connect(os.environ["BRIDGE_URL"], os.environ["OMEGA_TOKEN"])
graph = RemoteGraph(client, entry="one")
def waiting():
    cfg = {"configurable": {"thread_id": client.threads.create({"entryId": "one"})["id"]}}
    graph.invoke({"steps": []}, cfg)
    return cfg
out = {}
cfg = waiting()
try:
    graph.invoke({"resume": json.loads(os.environ["ALL_IDS"])}, cfg); out["all_ids"] = "sent"
except RemoteAgentError as error:
    out["all_ids"] = error.code
for name, value in json.loads(os.environ["VALUES"]).items():
    out[name] = graph.invoke({"resume": value}, waiting())["steps"]
out["newline"] = graph.invoke({"resume": {"a" * 32 + "\\n": "v"}}, waiting())["steps"]
print(json.dumps(out))
`;
  const run = spawnSync(PYTHON, ["-I", "-c", program], { encoding: "utf8", timeout: 200_000, env: {
    PATH: process.env.PATH ?? "/usr/bin:/bin", OMEGA_PY_CLIENT: PYTHON_CLIENT, OMEGA_TOKEN: TOKEN, BRIDGE_URL: bridge.url,
    ALL_IDS: JSON.stringify(value), VALUES: JSON.stringify(VALUES) } });
  assert.equal(run.status, 0, `exit ${run.status}\n${run.stdout}\n${run.stderr}`);
  const out = JSON.parse(run.stdout.trim().split("\n").at(-1));
  assert.equal(out.all_ids, "invalid_interrupt_batch");
  for (const [name, v] of Object.entries(VALUES)) assert.deepEqual(out[name], (await oracleOne(v)).steps, name);
  assert.equal(out.newline.length, 1, JSON.stringify(out));
});

// Native runs are `workflow_run_<uuid>` (createId in packages/core/src/id.ts, used by packages/studio/src/threads/run-start.ts) and their
// listed interrupt ids are `<runId>:wait:<key>`: with one interrupt waiting, a listed id of another thread or of an earlier answered run
// is an id that does not wait, so it is refused where it was once the answer value.
test("remoteGraph (JavaScript), native entry: another thread's listed id and an earlier run's id are refused with one waiting; the thread's own id answers", { skip: !ready, timeout: 240_000 }, async () => {
  const graph = remoteGraph(native.client, { entry: "review" });
  const configA = await threadFor(native, "review");
  const configB = await threadFor(native, "review");
  const idA = configA.configurable.thread_id, idB = configB.configurable.thread_id;
  const a = await graph.invoke(INPUT, configA);
  const b = await graph.invoke(INPUT, configB);
  assert.match(a.__interrupt__[0].id, /^workflow_run_[0-9a-f-]{36}:wait:plan-change$/);
  const beforeA = (await pendingOf(native, idA)).map((row) => row.id), beforeB = (await pendingOf(native, idB)).map((row) => row.id);
  assert.equal(beforeA.length, 1);
  await assert.rejects(graph.invoke({ resume: { [a.__interrupt__[0].id]: "x" } }, configB), (error) => error.code === "invalid_interrupt_batch");
  assert.deepEqual((await pendingOf(native, idA)).map((row) => row.id), beforeA, "thread A is unchanged");
  assert.deepEqual((await pendingOf(native, idB)).map((row) => row.id), beforeB, "thread B is unchanged");
  const first = a.__interrupt__[0].id;
  assert.equal((await graph.invoke({ resume: { [first]: "team" } }, configA)).__interrupt__, undefined);
  const again = await graph.invoke(INPUT, configA);
  assert.notEqual(again.__interrupt__[0].id, first);
  await assert.rejects(graph.invoke({ resume: { [first]: "x" } }, configA), (error) => error.code === "invalid_interrupt_batch");
  assert.deepEqual((await pendingOf(native, idA)).map((row) => row.id), [again.__interrupt__[0].id], "the new wait is still pending");
  assert.equal((await pendingOf(native, idA)).length, 1);
  assert.equal((await graph.invoke({ resume: { [again.__interrupt__[0].id]: "team" } }, configA)).__interrupt__, undefined);
  assert.equal((await graph.invoke({ resume: { [b.__interrupt__[0].id]: "team" } }, configB)).__interrupt__, undefined);
});

test("the Python client, native entry: another thread's listed id and an earlier run's id are refused with one waiting; the thread's own id answers", { skip: !ready, timeout: 240_000 }, () => {
  const program = `
import json, os, sys
sys.path.insert(0, os.environ["OMEGA_PY_CLIENT"])
from omega_client import connect, RemoteGraph, RemoteAgentError
client = connect(os.environ["NATIVE_URL"], os.environ["OMEGA_TOKEN"])
graph = RemoteGraph(client, entry="review")
def config():
    return {"configurable": {"thread_id": client.threads.create({"entryId": "review"})["id"]}}
def pending(cfg):
    tid = cfg["configurable"]["thread_id"]
    return sorted(row["id"] for row in client.request("GET", "/studio/v1/interrupts?status=pending&threadId=" + tid)["interrupts"])
def code_of(call):
    try:
        call(); return "sent"
    except RemoteAgentError as error:
        return error.code
ca, cb = config(), config()
a = graph.invoke({"steps": []}, ca)
b = graph.invoke({"steps": []}, cb)
before = [pending(ca), pending(cb)]
out = {}
out["foreign"] = code_of(lambda: graph.invoke({"resume": {a["__interrupt__"][0]["id"]: "x"}}, cb))
out["foreign_same"] = [pending(ca), pending(cb)] == before
first = a["__interrupt__"][0]["id"]
graph.invoke({"resume": {first: "team"}}, ca)
again = graph.invoke({"steps": []}, ca)
newest = again["__interrupt__"][0]["id"]
out["earlier"] = code_of(lambda: graph.invoke({"resume": {first: "x"}}, ca))
out["earlier_same"] = pending(ca) == [newest]
out["own"] = graph.invoke({"resume": {newest: "team"}}, ca).get("__interrupt__")
print(json.dumps(out))
`;
  const run = spawnSync(PYTHON, ["-I", "-c", program], { encoding: "utf8", timeout: 200_000, env: {
    PATH: process.env.PATH ?? "/usr/bin:/bin", OMEGA_PY_CLIENT: PYTHON_CLIENT, OMEGA_TOKEN: TOKEN, NATIVE_URL: native.url } });
  assert.equal(run.status, 0, `exit ${run.status}\n${run.stdout}\n${run.stderr}`);
  const out = JSON.parse(run.stdout.trim().split("\n").at(-1));
  assert.deepEqual(out, { foreign: "invalid_interrupt_batch", foreign_same: true, earlier: "invalid_interrupt_batch", earlier_same: true, own: null }, JSON.stringify(out));
});

// remoteGraph runs on the client of connect() and on the LangGraph-compatible client of @omega/sdk/langgraph alike, whose threads.getHistory answers a
// list: state history reads the history page by path, so both give the same checkpoints.
test("remoteGraph runs one invoke, a resume and a state history on connect() and on the client of @omega/sdk/langgraph", { skip: !ready, timeout: 240_000 }, async () => {
  const clients = { connect: native.client, langgraph: new LangGraphClient({ apiUrl: native.url, apiKey: TOKEN }) };
  const histories = {};
  for (const [name, client] of Object.entries(clients)) {
    const graph = remoteGraph(client, { entry: "review" });
    const config = await threadFor(native, "review");
    const waiting = await graph.invoke(INPUT, config);
    assert.equal(waiting.__interrupt__.length, 1, `${name}: ${JSON.stringify(waiting)}`);
    const done = await graph.invoke({ resume: { [waiting.__interrupt__[0].id]: "team" } }, config);
    assert.equal(done.__interrupt__, undefined, `${name}: ${JSON.stringify(done)}`);
    const history = await graph.getStateHistory(config, { limit: 5 });
    assert.ok(history.length > 0, `${name}: state history is empty`);
    histories[name] = history.length;
  }
  assert.equal(histories.langgraph, histories.connect);
});
