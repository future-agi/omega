// The LangGraph-compatible client of @omega/sdk/langgraph against a real `omega serve` (a Python LangGraph graph as a bridge entry) and the
// same graph.py on a real `langgraph dev`, all on 127.0.0.1: threads.search and threads.getHistory answer real arrays on both, whose JSON is
// a list; the ThreadState items carry the keys the oracle's do. The client of connect() answers the page. Deterministic, no model call.
// Opt in with OMEGA_CLOUD_PROCESS_TESTS=1 and a provisioned Python 3.12 venv (PYTHON, default
// $HOME/py312/bin/python; ORACLE_PYTHON names the one with langgraph-cli, default PYTHON); OMEGA_LIVE_PORT_BASE picks the first of the loopback ports used (default: free ports).
// Run: node --test packages/sdk/examples/langgraph-client-oracle.test.mjs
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
import { Client } from "../dist/langgraph/index.js";

const REPO = fileURLToPath(new URL("../../../", import.meta.url));
const CLI = join(REPO, "packages/cli/dist/index.js");
const PYTHON_CLIENT = join(REPO, "sdks/python/omega_client/src");
const PYTHON = process.env.PYTHON ?? join(homedir(), "py312", "bin", "python");
// The venv with langgraph-cli, which runs `langgraph dev`; the bridge uses PYTHON. They may be one venv.
const ORACLE_PYTHON = process.env.ORACLE_PYTHON ?? PYTHON;
const ready = process.env.OMEGA_CLOUD_PROCESS_TESTS !== undefined && process.platform === "linux" && existsSync(PYTHON) && existsSync(ORACLE_PYTHON);
const TOKEN = randomBytes(32).toString("base64url");
const DIGEST = createHash("sha256").update(TOKEN).digest("hex");

const GRAPH = `from typing import TypedDict
from langgraph.graph import StateGraph, START, END

class State(TypedDict):
    total: int

def step(state: State):
    return {"total": state.get("total", 0) + 1}

builder = StateGraph(State)
builder.add_node("step", step)
builder.add_edge(START, "step")
builder.add_edge("step", END)
agent = builder.compile()
`;
const INPUT = { total: 1 };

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

before(async () => {
  if (!ready) { console.info("NOT_RUN: needs OMEGA_CLOUD_PROCESS_TESTS, Linux and a provisioned Python venv (PYTHON) with langgraph-cli"); return; }
  mkdirSync(join(REPO, ".omega"), { recursive: true });
  const dir = mkdtempSync(join(REPO, ".omega", "lgclient-bridge-"));
  scratch.push(dir);
  writeFileSync(join(dir, "graph.py"), GRAPH);
  writeFileSync(join(dir, "langgraph.json"), JSON.stringify({ graphs: { agent: "./graph.py:agent" } }));
  writeFileSync(join(dir, "omega.studio.json"), JSON.stringify({ entries: [], foreignSources: [{ format: "langgraph", path: "./langgraph.json" }] }));
  symlinkSync(dirname(dirname(PYTHON)), join(dir, ".venv"), "dir");
  const home = mkdtempSync(join(tmpdir(), "omega-lgclient-"));
  scratch.push(home);
  const p = await port();
  const env = {
    PATH: [dirname(process.execPath), dirname(PYTHON), "/usr/bin", "/bin"].join(":"), HOME: home, TMPDIR: tmpdir(),
    OMEGA_NO_UPDATE_CHECK: "1", NO_COLOR: "1", NODE_NO_WARNINGS: "1", OMEGA_SERVE_TOKEN: `sha256:${DIGEST}`,
    LANGSMITH_TRACING: "false", LANGCHAIN_TRACING_V2: "false"
  };
  const handle = launch(process.execPath, [CLI, "serve", "--project", dir, "--host", "127.0.0.1", "--port", String(p), "--store", join(home, "runs.sqlite")], { cwd: REPO, env });
  bridge = { url: `http://127.0.0.1:${p}`, handle };
  await until(handle, bridge.url, "/health");
  const odir = mkdtempSync(join(REPO, ".omega", "lgclient-oracle-"));
  scratch.push(odir);
  writeFileSync(join(odir, "graph.py"), GRAPH);
  writeFileSync(join(odir, "langgraph.json"), JSON.stringify({ graphs: { agent: "./graph.py:agent" }, dependencies: ["."] }));
  const op = await port();
  const oracleHandle = launch(join(dirname(ORACLE_PYTHON), "langgraph"), ["dev", "--host", "127.0.0.1", "--port", String(op), "--no-browser", "--no-reload",
    "--config", join(odir, "langgraph.json")], { cwd: odir, env: { ...process.env, PATH: `${dirname(ORACLE_PYTHON)}:${process.env.PATH}`, LANGSMITH_TRACING: "false", LANGSMITH_API_KEY: "", LANGCHAIN_API_KEY: "" } });
  oracle = { url: `http://127.0.0.1:${op}`, handle: oracleHandle };
  await until(oracleHandle, oracle.url, "/ok");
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

const post = async (path, body) => {
  const response = await fetch(`${oracle.url}${path}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  assert.equal(response.status, 200, `${path} ${await response.clone().text()}`);
  return await response.json();
};

test("the LangGraph-compatible client and langgraph dev both answer JSON lists for search and getHistory", { skip: !ready && "NOT_RUN: needs OMEGA_CLOUD_PROCESS_TESTS and a Python venv with langgraph-cli", timeout: 240_000 }, async () => {
  const lg = new Client({ apiUrl: bridge.url, apiKey: TOKEN });
  const created = await lg.threads.create({ entryId: "agent" });
  await lg.runs.wait(created.id, "agent", { input: INPUT }).catch((error) => { throw new Error(`${error.message}\n${bridge.handle.log}`); });
  const found = await lg.threads.search({ limit: 5, select: ["thread_id", "created_at", "updated_at", "status"] });
  const history = await lg.threads.getHistory(created.id, { limit: 5 });

  const theirs = (await post("/threads", {})).thread_id;
  await post(`/threads/${theirs}/runs/wait`, { assistant_id: "agent", input: INPUT });
  const theirFound = await post("/threads/search", { limit: 5, sort_by: "created_at" });
  const theirHistory = await post(`/threads/${theirs}/history`, { limit: 5 });

  for (const [name, value] of [["omega search", found], ["omega history", history], ["oracle search", theirFound], ["oracle history", theirHistory]]) {
    assert.ok(Array.isArray(value), `${name} is an Array`);
    assert.ok(Array.isArray(JSON.parse(JSON.stringify(value))), `${name} serialises as a list`);
    assert.ok(value.length >= 1, `${name} has items`);
  }
  // The ThreadState keys of the oracle's history items are on ours.
  const oracleKeys = Object.keys(theirHistory[0]);
  for (const key of ["values", "next", "tasks", "checkpoint", "metadata", "created_at", "parent_checkpoint"]) {
    assert.ok(oracleKeys.includes(key), `the oracle's item has ${key}`);
    assert.ok(Object.hasOwn(history[0], key), `our item has ${key}`);
  }
  // The checkpoint reference has the oracle's key names. The `values` of a bridged run's item is the run's state record, which differs
  // from the graph's own state the oracle holds.
  for (const key of ["thread_id", "checkpoint_ns", "checkpoint_id"]) {
    assert.ok(Object.hasOwn(theirHistory[0].checkpoint, key), `the oracle's checkpoint has ${key}`);
    assert.ok(Object.hasOwn(history[0].checkpoint, key), `our checkpoint has ${key}`);
  }
  // The thread items: the aliases asked for carry the oracle's search keys.
  for (const key of ["thread_id", "created_at", "updated_at", "status"]) {
    assert.ok(Object.hasOwn(theirFound[0], key), `the oracle's thread has ${key}`);
    assert.ok(Object.hasOwn(found[0], key), `our thread has ${key}`);
  }
  assert.equal(found[0].thread_id, found[0].id);
  // connect() keeps the page.
  const page = await connect(bridge.url, { token: TOKEN }).threads.search({ limit: 5 });
  assert.equal(Array.isArray(page), false);
  assert.ok(Array.isArray(page.threads) && typeof page.total === "number");
});
