// A langgraph-view stream that ends failed by the recursion limit, against real servers on 127.0.0.1: `omega serve` of a Python
// LangGraph bridge entry that loops, and `langgraph dev` (the oracle) running the same graph.py. The stream's error frame is
// the oracle's: error GraphRecursionError and the message that names the limit; a failure of another kind keeps RunFailed.
// Both clients, JavaScript and Python. Deterministic, no model call.
// Opt in with OMEGA_CLOUD_PROCESS_TESTS=1 and a provisioned Python 3.12 venv with langgraph-cli (PYTHON, default
// $HOME/py312/bin/python); OMEGA_LIVE_PORT_BASE picks the first of the loopback ports used (default: free ports).
// Run: node --test packages/sdk/examples/remotegraph-recursion-stream-live.test.mjs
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


const GRAPH = `from typing import TypedDict
from langgraph.graph import StateGraph, START, END

class State(TypedDict):
    n: int

def step(state: State):
    return {"n": state["n"] + 1}

builder = StateGraph(State)
builder.add_node("step", step)
builder.add_edge(START, "step")
builder.add_conditional_edges("step", lambda state: "step", {"step": "step"})
loop_graph = builder.compile()
`;
const LIMIT = 5;
const INPUT = { n: 0 };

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
let bridge, oracle;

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
  bridge = await serveProject("recursion-stream-bridge", {
    "graph.py": GRAPH, "langgraph.json": JSON.stringify({ graphs: { loop: "./graph.py:loop_graph" } }),
    "omega.studio.json": JSON.stringify({ entries: [], foreignSources: [{ format: "langgraph", path: "./langgraph.json" }] })
  }, true);
  const dir = mkdtempSync(join(REPO, ".omega", "recursion-stream-oracle-"));
  scratch.push(dir);
  writeFileSync(join(dir, "graph.py"), GRAPH);
  writeFileSync(join(dir, "langgraph.json"), JSON.stringify({ graphs: { loop: "./graph.py:loop_graph" }, dependencies: ["."] }));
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


const threadFor = async (server, entryId) => ({ configurable: { thread_id: (await server.client.threads.create({ entryId })).id } });

// The oracle's error frame for the same graph under the same limit, read from its SSE stream.
async function oracleError() {
  const thread = await (await fetch(`${oracle.url}/threads`, { method: "POST", headers: { "content-type": "application/json" }, body: "{}" })).json();
  const response = await fetch(`${oracle.url}/threads/${thread.thread_id}/runs/stream`, {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ assistant_id: "loop", input: INPUT, stream_mode: ["values"], config: { recursion_limit: LIMIT } })
  });
  const text = (await response.text()).replaceAll("\r\n", "\n");
  const blocks = text.split("\n\n").map((block) => block.split("\n")).filter((lines) => lines.some((line) => line === "event: error"));
  assert.equal(blocks.length, 1, text);
  return JSON.parse(blocks[0].find((line) => line.startsWith("data:")).slice(5).trim());
}

test("the oracle's recursion error frame names GraphRecursionError and the limit", { skip: !ready, timeout: 180_000 }, async () => {
  const frame = await oracleError();
  assert.equal(frame.error, "GraphRecursionError", JSON.stringify(frame));
  assert.match(frame.message, new RegExp(`^Recursion limit of ${LIMIT} reached without hitting a stop condition`));
});

test("a langgraph-view stream of a looping bridge entry ends with the oracle's recursion error frame", { skip: !ready, timeout: 180_000 }, async () => {
  const expected = await oracleError();
  const graph = remoteGraph(bridge.client, { entry: "loop" });
  const parts = [];
  for await (const part of graph.stream(INPUT, { ...(await threadFor(bridge, "loop")), recursionLimit: LIMIT }, { streamMode: ["values"], frameView: "langgraph" })) parts.push(part);
  const errors = parts.filter((part) => part.event === "error");
  assert.equal(errors.length, 1, JSON.stringify(parts.map((part) => [part.event, part.data])));
  assert.equal(errors[0].data.error, expected.error, JSON.stringify(errors[0].data));
  assert.match(errors[0].data.message, new RegExp(`^Recursion limit of ${LIMIT} reached without hitting a stop condition`));
  assert.equal(parts.at(-1).event, "end");
});

test("the Python client's langgraph-view run stream of a looping bridge entry ends with the oracle's recursion error frame", { skip: !ready, timeout: 180_000 }, async () => {
  const expected = await oracleError();
  const program = `
import json, os, sys
sys.path.insert(0, os.environ["OMEGA_PY_CLIENT"])
from omega_client import connect, RemoteGraph
client = connect(os.environ["BRIDGE_URL"], os.environ["OMEGA_TOKEN"])
thread = client.threads.create({"entryId": "loop"})["id"]
parts = [(part[0], part[1]) for part in client.runs.stream(thread, "loop", input={"n": 0}, metadata={"recursionLimit": ${LIMIT}},
                                                          stream_mode=["values"], frame_view="langgraph")]
print(json.dumps(parts))
`;
  const run = spawnSync(PYTHON, ["-I", "-c", program], { encoding: "utf8", timeout: 120_000, env: {
    PATH: process.env.PATH ?? "/usr/bin:/bin", OMEGA_PY_CLIENT: PYTHON_CLIENT, OMEGA_TOKEN: TOKEN, BRIDGE_URL: bridge.url } });
  assert.equal(run.status, 0, `exit ${run.status}\n${run.stdout}\n${run.stderr}`);
  const parts = JSON.parse(run.stdout.trim().split("\n").at(-1));
  const errors = parts.filter(([event]) => event === "error");
  assert.equal(errors.length, 1, JSON.stringify(parts));
  assert.equal(errors[0][1].error, expected.error, JSON.stringify(errors[0][1]));
  assert.match(errors[0][1].message, new RegExp(`^Recursion limit of ${LIMIT} reached without hitting a stop condition`));
  assert.equal(parts.at(-1)[0], "end");
});
