// A bridge graph with a subgraph and a wait, against a real `omega serve` and a real Python LangGraph child on 127.0.0.1: the server sends LangGraph's own ThreadState
// as `native` and its SDK checkpoint ids in the bridge bookkeeping; no such id is in an answer of the `Client` from @omega/sdk/langgraph or of remoteGraph, and a
// checkpoint object those answers return passes back whole to getState, getHistory and updateState; the update at the waiting head gives the outcome `langgraph dev` gives on the
// same graph. connect() keeps the server's page. OMEGA_LANGGRAPH_VENV names a
// venv with the langgraph-python lock packages; without it the case is NOT_RUN. Run: OMEGA_LANGGRAPH_VENV=<venv> node --test packages/sdk/examples/langgraph-client-native-ids.test.mjs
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
import { connect, remoteGraph } from "../dist/index.js";
import { Client } from "../dist/langgraph/index.js";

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


const GRAPHS = `
import operator
from typing import Annotated, TypedDict
from langgraph.graph import END, START, StateGraph
from langgraph.types import interrupt
from langgraph.checkpoint.memory import InMemorySaver

class State(TypedDict):
    log: Annotated[list, operator.add]

def inner_a(state):
    return {"log": ["inner_a"]}

def inner_b(state):
    return {"log": ["inner_b"]}

inner = StateGraph(State)
inner.add_node("inner_a", inner_a)
inner.add_node("inner_b", inner_b)
inner.add_edge(START, "inner_a")
inner.add_edge("inner_a", "inner_b")
inner.add_edge("inner_b", END)

def ask(state):
    return {"log": ["ask:" + str(interrupt({"question": "ok?"}))]}

outer = StateGraph(State)
outer.add_node("sub", inner.compile())
outer.add_node("ask", ask)
outer.add_edge(START, "sub")
outer.add_edge("sub", "ask")
outer.add_edge("ask", END)
graph = outer.compile()
`;

let bridge;
before(async () => {
  if (!HAVE_VENV) return;
  const base = join(REPO, ".omega");
  mkdirSync(base, { recursive: true });
  const project = mkdtempSync(join(base, "native-ids-bridge-"));
  scratch.push(project);
  symlinkSync(VENV, join(project, ".venv"), "dir");
  writeFileSync(join(project, "graphs.py"), GRAPHS);
  writeFileSync(join(project, "langgraph.json"), JSON.stringify({ graphs: { graph: "./graphs.py:graph" } }));
  bridge = await startServe(project, "native-ids");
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

/** Every string value in a JSON answer. */
function strings(value, out = new Set()) {
  if (typeof value === "string") out.add(value);
  else if (Array.isArray(value)) for (const item of value) strings(item, out);
  else if (value !== null && typeof value === "object") for (const item of Object.values(value)) strings(item, out);
  return out;
}

test("a bridge graph with a subgraph and a wait: no native checkpoint id is in an answer of the langgraph Client or remoteGraph, and a returned checkpoint passes back whole", { skip: !HAVE_VENV && "NOT_RUN: no OMEGA_LANGGRAPH_VENV", timeout: 240_000 }, async () => {
  const root = connect(bridge.url, { token: TOKEN });
  const lg = new Client({ apiUrl: bridge.url, apiKey: TOKEN });
  const thread = await root.threads.create({ entryId: "graph" });
  const run = await root.runs.wait({ input: { log: [] } }, { threadId: thread.id, signal: signal() });
  assert.equal(run.status, "waiting", bridge.log);

  // The native ids: every id in the server's own history page (`native` views) and its bookkeeping, read from connect().
  const page = await root.threads.getHistory(thread.id);
  const natives = new Set();
  const idOf = (ref) => (typeof ref?.checkpoint_id === "string" ? [ref.checkpoint_id] : []);
  const collect = (item) => {
    const view = item.native ?? {};
    // LangGraph's own checkpoint ids: the view's checkpoint and parent, each task's checkpoint, the parents of its metadata, and the SDK checkpoint of the bookkeeping.
    const ids = [...idOf(view.checkpoint), ...idOf(view.parent_checkpoint), ...(view.tasks ?? []).flatMap((task) => idOf(task.checkpoint)),
      ...Object.values(view.metadata?.parents ?? {}).filter((value) => typeof value === "string")];
    for (const id of ids) natives.add(id);
    const sdk = item.checkpoint?.state?.bridge?.sdkCheckpoint;
    if (typeof sdk?.checkpointId === "string") natives.add(sdk.checkpointId);
  };
  for (const item of page.items) collect(item);
  const rootState = await root.threads.getState(thread.id);
  const sdkOfState = rootState.state?.values?.bridge?.sdkCheckpoint?.checkpointId;
  if (typeof sdkOfState === "string") natives.add(sdkOfState);
  const omegaIds = new Set(page.items.map((item) => item.checkpoint.id));
  for (const id of omegaIds) natives.delete(id);
  console.info(`NATIVE_IDS ${JSON.stringify({ items: page.items.length, nativeViews: page.items.filter((item) => item.native !== undefined).length, natives: [...natives], omega: [...omegaIds] })}`);
  assert.ok(natives.size > 0, "the server sent native ids to find");
  assert.ok(page.items.some((item) => item.native !== undefined), "connect() keeps the native view");

  const answers = {};
  answers.getHistory = await lg.threads.getHistory(thread.id);
  answers.getState = await lg.threads.getState(thread.id);
  const first = answers.getHistory[0];
  answers.getStateAt = await lg.threads.getState(thread.id, first.checkpoint);
  answers.getHistoryBefore = await lg.threads.getHistory(thread.id, { before: first.checkpoint });
  for (const [label, client] of [["remoteGraph(root)", root], ["remoteGraph(langgraph)", lg]]) {
    const graph = remoteGraph(client, { entry: "graph" });
    answers[`${label}.getStateHistory`] = await graph.getStateHistory({ configurable: { thread_id: thread.id } });
    answers[`${label}.getState`] = await graph.getState({ configurable: { thread_id: thread.id } });
  }
  const table = {};
  for (const [label, answer] of Object.entries(answers)) {
    const text = JSON.stringify(answer);
    const hits = [...natives].filter((id) => text.includes(id));
    table[label] = hits.length;
    assert.deepEqual(hits, [], `${label} holds native ids: ${hits.join(", ")}`);
  }
  console.info(`NATIVE_ID_HITS ${JSON.stringify(table)}`);

  // The checkpoint objects the Client returned pass back whole.
  const whole = first.checkpoint;
  assert.deepEqual(Object.keys(whole).sort(), ["checkpoint_id", "checkpoint_map", "checkpoint_ns", "thread_id"]);
  const trips = {};
  trips.getState = (await lg.threads.getState(thread.id, whole)).checkpoint.checkpoint_id;
  trips.getHistoryBefore = (await lg.threads.getHistory(thread.id, { before: whole })).length;
  trips.getHistoryCheckpoint = await lg.threads.getHistory(thread.id, { checkpoint: whole }).then((list) => list.length, (error) => `${error.code}:${error.status ?? "client"}`);
  trips.updateState = await lg.threads.updateState(thread.id, { values: { log: ["edited"] }, checkpoint: whole }).then(() => "accepted", (error) => `${error.code}:${error.status ?? "client"}`);
  console.info(`ROUND_TRIP ${JSON.stringify(trips)}`);
  assert.equal(trips.getState, whole.checkpoint_id);
  // The outcomes, as documented: the update at the waiting head is accepted by the server; getHistory({ checkpoint }) is refused by the server on a bridge thread, as checkpoint_not_found (the namespace read has no such checkpoint).
  assert.equal(trips.updateState, "accepted");
  assert.equal(trips.getHistoryCheckpoint, "checkpoint_not_found:404");

  // Run records and event streams carry no native id either.
  const runs = await lg.runs.list(thread.id);
  const runRecord = await lg.runs.get(thread.id, run.id);
  const streams = {};
  for (const mode of ["values", "updates", "checkpoints", "debug", "tasks", "events", "messages", "custom"]) {
    const parts = [];
    for await (const part of lg.runs.joinStream(thread.id, run.id, { streamMode: [mode] })) parts.push(part);
    streams[`runs.joinStream(${mode})`] = parts;
  }
  const runTable = {};
  for (const [label, answer] of Object.entries({ "runs.list": runs, "runs.get": runRecord, ...streams })) {
    const text = JSON.stringify(answer);
    runTable[label] = [...natives].filter((id) => text.includes(id)).length + (text.includes("sdkCheckpoint") ? 1 : 0);
  }
  console.info(`RUN_ANSWER_HITS ${JSON.stringify(runTable)}`);
  assert.deepEqual(Object.values(runTable), Object.values(runTable).map(() => 0), JSON.stringify(runTable));
});

const ORACLE_PYTHON = join(VENV ?? "", "bin/python");
const HAVE_ORACLE = HAVE_VENV && existsSync(join(VENV, "bin/langgraph"));

test("getState then updateState({ checkpoint }) on a waiting bridge thread gives the outcome langgraph dev gives on the same graph", { skip: !HAVE_ORACLE && "NOT_RUN: needs OMEGA_LANGGRAPH_VENV with langgraph-cli", timeout: 300_000 }, async () => {
  const odir = mkdtempSync(join(join(REPO, ".omega"), "native-ids-oracle-"));
  scratch.push(odir);
  writeFileSync(join(odir, "graphs.py"), GRAPHS);
  writeFileSync(join(odir, "langgraph.json"), JSON.stringify({ graphs: { graph: "./graphs.py:graph" }, dependencies: ["."] }));
  const oracle = { url: `http://127.0.0.1:${await freePort()}`, log: "" };
  oracle.port = Number(new URL(oracle.url).port);
  const child = spawn(join(VENV, "bin/langgraph"), ["dev", "--host", "127.0.0.1", "--port", String(oracle.port), "--no-browser", "--no-reload", "--config", join(odir, "langgraph.json")],
    { cwd: odir, env: { ...process.env, PATH: `${join(VENV, "bin")}:${process.env.PATH}`, LANGSMITH_TRACING: "false", LANGSMITH_API_KEY: "", LANGCHAIN_API_KEY: "" }, stdio: ["ignore", "pipe", "pipe"] });
  child.stdout.setEncoding("utf8").on("data", (chunk) => { oracle.log += chunk; });
  child.stderr.setEncoding("utf8").on("data", (chunk) => { oracle.log += chunk; });
  servers.push({ child, log: "", url: oracle.url });
  const deadline = Date.now() + 120_000;
  while (child.exitCode === null && Date.now() < deadline && (await fetch(`${oracle.url}/ok`, { signal: AbortSignal.timeout(2_000) }).catch(() => undefined))?.status !== 200) await sleep(200);
  assert.equal(child.exitCode, null, oracle.log);
  const call = async (method, path, body) => {
    const response = await fetch(`${oracle.url}${path}`, { method, headers: { "content-type": "application/json" }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
    return { status: response.status, body: await response.json().catch(() => undefined) };
  };

  // The oracle: wait at the interrupt, read the state, update at its checkpoint, read the state again.
  const theirs = (await call("POST", "/threads", {})).body.thread_id;
  await call("POST", `/threads/${theirs}/runs/wait`, { assistant_id: "graph", input: { log: [] } });
  const theirState = (await call("GET", `/threads/${theirs}/state`)).body;
  const theirUpdate = await call("POST", `/threads/${theirs}/state`, { values: { log: ["edited"] }, checkpoint: theirState.checkpoint });
  const theirAfter = (await call("GET", `/threads/${theirs}/state`)).body;

  // Omega: the same, through the client of @omega/sdk/langgraph.
  const lg = new Client({ apiUrl: bridge.url, apiKey: TOKEN });
  const root = connect(bridge.url, { token: TOKEN });
  const thread = await root.threads.create({ entryId: "graph" });
  const run = await root.runs.wait({ input: { log: [] } }, { threadId: thread.id, signal: signal() });
  assert.equal(run.status, "waiting", bridge.log);
  const ourState = await lg.threads.getState(thread.id);
  const ourUpdate = await lg.threads.updateState(thread.id, { values: { log: ["edited"] }, checkpoint: ourState.checkpoint }).then(() => ({ status: 200 }), (error) => ({ status: error.status ?? error.code, code: error.code }));
  const ourAfter = await lg.threads.getState(thread.id);
  const table = {
    status: [theirUpdate.status, ourUpdate.status],
    next: [theirAfter.next, ourAfter.next],
    log: [theirAfter.values.log, ourAfter.values.log],
    nextBefore: [theirState.next, ourState.next]
  };
  console.info(`ORACLE_ROUND_TRIP ${JSON.stringify(table)}`);
  assert.equal(theirUpdate.status, 200, oracle.log);
  assert.equal(ourUpdate.status, 200, bridge.log);
  assert.deepEqual(ourAfter.next, theirAfter.next);
  assert.deepEqual(ourAfter.values.log, theirAfter.values.log);
  assert.deepEqual(ourState.next, theirState.next);
});
