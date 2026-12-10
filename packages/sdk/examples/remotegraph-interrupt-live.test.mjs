// RemoteGraph interrupts against real servers on 127.0.0.1: `omega serve` of a Python LangGraph bridge entry and of a
// native workflow with an approval step, and `langgraph dev` (the oracle) running the same graph.py. A waiting run's
// `__interrupt__` item is LangGraph's shape { value, id } with the interrupt's own payload as `value`, not the Omega
// record, and a pause is announced by exactly one interrupt frame per mode in a langgraph-view stream, for a bridge
// entry (the server already sends one) and for a native entry (the client adds one). Deterministic, no model call.
// Opt in with OMEGA_CLOUD_PROCESS_TESTS=1 and a provisioned Python 3.12 venv with langgraph-cli (PYTHON, default
// $HOME/py312/bin/python); OMEGA_LIVE_PORT_BASE picks the first of the loopback ports used (default: free ports).
// Run: node --test packages/sdk/examples/remotegraph-interrupt-live.test.mjs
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

def ask(state: State):
    answer = interrupt({"question": "Approve?", "options": ["a", "b"]})
    return {"steps": ["ask:" + str(answer)]}

builder = StateGraph(State)
builder.add_node("ask", ask)
builder.add_edge(START, "ask")
builder.add_edge("ask", END)
ask_graph = builder.compile()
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
  const home = mkdtempSync(join(tmpdir(), "omega-interrupt-live-"));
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
  bridge = await serveProject("interrupt-live-bridge", {
    "graph.py": GRAPH, "langgraph.json": JSON.stringify({ graphs: { ask: "./graph.py:ask_graph" } }),
    "omega.studio.json": JSON.stringify({ entries: [], foreignSources: [{ format: "langgraph", path: "./langgraph.json" }] })
  }, true);
  native = await serveProject("interrupt-live-native", {
    "review.ts": WORKFLOW,
    "omega.studio.json": JSON.stringify({ entries: [{ id: "review", kind: "workflow", module: "./review.ts", export: "workflow" }] })
  }, false);
  const dir = mkdtempSync(join(REPO, ".omega", "interrupt-live-oracle-"));
  scratch.push(dir);
  writeFileSync(join(dir, "graph.py"), GRAPH);
  writeFileSync(join(dir, "langgraph.json"), JSON.stringify({ graphs: { ask: "./graph.py:ask_graph" }, dependencies: ["."] }));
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

// LangGraph's own answer for the same graph: the oracle's waiting run, by the LangGraph HTTP API.
async function oracleInterrupts() {
  const thread = await (await fetch(`${oracle.url}/threads`, { method: "POST", headers: { "content-type": "application/json" }, body: "{}" })).json();
  const run = await (await fetch(`${oracle.url}/threads/${thread.thread_id}/runs/wait`, {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ assistant_id: "ask", input: INPUT })
  })).json();
  assert.ok(Array.isArray(run.__interrupt__), JSON.stringify(run));
  return run.__interrupt__;
}

const interruptsIn = (parts, mode) => parts.filter((part) => part.event === mode && part.data !== null && typeof part.data === "object" &&
  Object.hasOwn(part.data, "__interrupt__")).flatMap((part) => part.data.__interrupt__);

async function streamed(server, entry) {
  const graph = remoteGraph(server.client, { entry });
  const parts = [];
  for await (const part of graph.stream(INPUT, await threadFor(server, entry), { streamMode: ["updates", "values"], frameView: "langgraph" })) parts.push(part);
  return parts;
}

test("a bridge entry's invoke interrupt is LangGraph's { value, id }, with the same value as langgraph dev", { skip: !ready, timeout: 180_000 }, async () => {
  const expected = await oracleInterrupts();
  const answer = await remoteGraph(bridge.client, { entry: "ask" }).invoke(INPUT, await threadFor(bridge, "ask"));
  assert.equal(answer.__interrupt__.length, 1, JSON.stringify(answer));
  const [item] = answer.__interrupt__;
  assert.deepEqual(item.value, expected[0].value, "value is the payload langgraph dev reports for the same graph");
  assert.deepEqual(Object.keys(item).sort(), ["id", "value"], JSON.stringify(item));
  const listed = (await (await get(bridge, `/studio/v1/interrupts?runId=${encodeURIComponent(answer.runId)}`)).json()).interrupts;
  assert.equal(item.id, listed[0].id);
});

test("a native workflow's invoke interrupt is { value, id } with the approval's input, not the Omega record", { skip: !ready, timeout: 180_000 }, async () => {
  const answer = await remoteGraph(native.client, { entry: "review" }).invoke(INPUT);
  assert.equal(answer.__interrupt__.length, 1, JSON.stringify(answer));
  const [item] = answer.__interrupt__;
  assert.deepEqual(Object.keys(item).sort(), ["id", "value"], JSON.stringify(item));
  const listed = (await (await get(native, `/studio/v1/interrupts?runId=${encodeURIComponent(answer.runId)}`)).json()).interrupts;
  assert.deepEqual(item.value, listed[0].input);
  assert.equal(item.id, listed[0].id);
});

test("a langgraph-view stream of a bridge entry carries one interrupt frame per mode, shaped as LangGraph's, with a resolvable id", { skip: !ready, timeout: 180_000 }, async () => {
  const expected = await oracleInterrupts();
  const parts = await streamed(bridge, "ask");
  for (const mode of ["updates", "values"]) {
    const items = interruptsIn(parts, mode);
    assert.equal(items.length, 1, `${mode}: ${JSON.stringify(parts.map((part) => [part.event, part.data]))}`);
    assert.deepEqual(items[0].value, expected[0].value);
    assert.equal((await get(bridge, `/studio/v1/interrupts/${encodeURIComponent(items[0].id)}`)).status, 200, `${mode} id ${items[0].id} resolves`);
  }
});

test("a langgraph-view stream of a native entry carries one interrupt frame per mode", { skip: !ready, timeout: 180_000 }, async () => {
  const parts = await streamed(native, "review");
  for (const mode of ["updates", "values"]) {
    const items = interruptsIn(parts, mode);
    assert.equal(items.length, 1, `${mode}: ${JSON.stringify(parts.map((part) => [part.event, part.data]))}`);
    assert.deepEqual(Object.keys(items[0]).sort(), ["id", "value"]);
    const listed = (await (await get(native, `/studio/v1/interrupts/${encodeURIComponent(items[0].id)}`)).json());
    assert.deepEqual(items[0].value, listed.input, `${mode} value is the interrupt's payload`);
  }
});

test("the Python client has the same interrupt shape and frame count on both entries", { skip: !ready, timeout: 180_000 }, () => {
  const program = `
import json, os, sys
sys.path.insert(0, os.environ["OMEGA_PY_CLIENT"])
from omega_client import connect, RemoteGraph
out = {}
for name, entry, url in (("bridge", "ask", os.environ["BRIDGE_URL"]), ("native", "review", os.environ["NATIVE_URL"])):
    client = connect(url, os.environ["OMEGA_TOKEN"])
    def config():
        return {"configurable": {"thread_id": client.threads.create({"entryId": entry})["id"]}}
    graph = RemoteGraph(client, entry=entry)
    answer = graph.invoke({"steps": []}, config())
    parts = [(part[0], part[1]) for part in graph.stream({"steps": []}, config(), stream_mode=["updates", "values"], frame_view="langgraph")]
    frames = {mode: [item for event, data in parts if event == mode and isinstance(data, dict) and "__interrupt__" in data for item in data["__interrupt__"]]
              for mode in ("updates", "values")}
    runs = client.request("GET", "/studio/v1/interrupts?status=pending")["interrupts"]
    out[name] = {"invoke": [dict(item) for item in answer["__interrupt__"]], "frames": frames,
                 "pending": [{"id": row["id"], "input": row["input"]} for row in runs]}
print(json.dumps(out))
`;
  const run = spawnSync(PYTHON, ["-I", "-c", program], { encoding: "utf8", timeout: 120_000, env: {
    PATH: process.env.PATH ?? "/usr/bin:/bin", OMEGA_PY_CLIENT: PYTHON_CLIENT, OMEGA_TOKEN: TOKEN, BRIDGE_URL: bridge.url, NATIVE_URL: native.url } });
  assert.equal(run.status, 0, `exit ${run.status}\n${run.stdout}\n${run.stderr}`);
  const out = JSON.parse(run.stdout.trim().split("\n").at(-1));
  for (const [name, seen] of Object.entries(out)) {
    const ids = new Set(seen.pending.map((row) => row.id));
    assert.equal(seen.invoke.length, 1, name);
    assert.deepEqual(Object.keys(seen.invoke[0]).sort(), ["id", "value"], `${name} invoke: ${JSON.stringify(seen.invoke[0])}`);
    assert.ok(ids.has(seen.invoke[0].id), `${name} invoke id is a listed interrupt id`);
    for (const mode of ["updates", "values"]) {
      assert.equal(seen.frames[mode].length, 1, `${name} ${mode} frames: ${JSON.stringify(seen.frames[mode])}`);
      // A bridge entry's server frame keeps its own `response_schema` key beside id and value.
      assert.deepEqual(Object.keys(seen.frames[mode][0]).filter((key) => key !== "response_schema").sort(), ["id", "value"], `${name} ${mode}`);
      assert.ok(ids.has(seen.frames[mode][0].id), `${name} ${mode} frame id is a listed interrupt id`);
    }
  }
  for (const name of ["bridge", "native"]) {
    for (const mode of ["updates", "values"]) assert.deepEqual(out[name].frames[mode][0].value, out[name].pending[0].input, `${name} ${mode} value`);
  }
  assert.deepEqual(out.bridge.invoke[0].value, { question: "Approve?", options: ["a", "b"] });
});
