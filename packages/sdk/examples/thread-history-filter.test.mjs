// Thread history's metadata filter and checkpoint selector through both clients against a real `omega serve` of a
// copy of the keyless support-bot project on 127.0.0.1. Two runs on one thread, each started with its own metadata.
// No API key, no model call (the support-bot model echoes). Needs a built checkout (pnpm install && pnpm build) and
// python3.
// Run: node --test packages/sdk/examples/thread-history-filter.test.mjs
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { once } from "node:events";
import { cpSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { Client } from "../dist/langgraph/index.js";

const REPO = fileURLToPath(new URL("../../../", import.meta.url));
const CLI = join(REPO, "packages/cli/dist/index.js");
const SOURCE_PROJECT = join(REPO, "examples/docs/deploy/omega-deploy/support-bot");
const PYTHON_CLIENT = join(REPO, "sdks/python/omega_client/src");
const TOKEN = randomBytes(32).toString("base64url");
const DIGEST = createHash("sha256").update(TOKEN).digest("hex");

let root = "";
let project = "";
let url = "";
let serve;
let serveLog = "";

async function freePort() {
  const server = createServer();
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  await new Promise((resolve) => server.close(resolve));
  return port;
}

before(async () => {
  root = mkdtempSync(join(tmpdir(), "omega-thread-history-filter-"));
  // Inside the checkout so the copied agent resolves @omega/core from the workspace.
  const scratch = join(REPO, ".omega");
  mkdirSync(scratch, { recursive: true });
  project = mkdtempSync(join(scratch, "thread-history-filter-project-"));
  cpSync(SOURCE_PROJECT, project, { recursive: true });
  const port = await freePort();
  const env = {
    PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: root, TMPDIR: tmpdir(), OMEGA_NO_UPDATE_CHECK: "1", NO_COLOR: "1",
    NODE_NO_WARNINGS: "1", OMEGA_SERVE_TOKEN: `sha256:${DIGEST}`,
    ...(process.env.NODE_OPTIONS === undefined ? {} : { NODE_OPTIONS: process.env.NODE_OPTIONS })
  };
  serve = spawn(process.execPath, [CLI, "serve", "--project", project, "--host", "127.0.0.1", "--port", String(port),
    "--store", join(root, "runs.sqlite")], { cwd: REPO, env, stdio: ["ignore", "pipe", "pipe"] });
  serve.stdout.setEncoding("utf8").on("data", (chunk) => { serveLog += chunk; });
  serve.stderr.setEncoding("utf8").on("data", (chunk) => { serveLog += chunk; });
  url = `http://127.0.0.1:${port}`;
  // One overall startup budget; each probe is bounded by what is left of it.
  const deadline = Date.now() + 60_000;
  while (serve.exitCode === null && serve.signalCode === null && Date.now() < deadline) {
    const left = Math.max(1, Math.min(2_000, deadline - Date.now()));
    if ((await fetch(`${url}/health`, { signal: AbortSignal.timeout(left) }).catch(() => undefined))?.status === 200) return;
    await sleep(100);
  }
  throw new Error(`omega serve did not answer /health:\n${serveLog}`);
});

after(async () => {
  try {
    // A child that already ended (by exit code or by signal) emits no further exit event.
    if (serve !== undefined && serve.exitCode === null && serve.signalCode === null) {
      const exited = once(serve, "exit");
      serve.kill("SIGTERM");
      const kill = setTimeout(() => serve.kill("SIGKILL"), 10_000);
      await exited;
      clearTimeout(kill);
    }
  } finally {
    if (root !== "") rmSync(root, { recursive: true, force: true });
    if (project !== "") rmSync(project, { recursive: true, force: true });
  }
});

// LangGraph's history is a list of ThreadState (checkpoint.checkpoint_id, metadata with run_id and step): the JavaScript answer (the client of
// @omega/sdk/langgraph) and the Python answer are real lists. Both read as items: runId, checkpoint { id, superstep }, metadata.
const itemsOf = (page) => Array.from(page)
  .map((state) => ({ runId: state.metadata.run_id, metadata: state.metadata, checkpoint: { id: state.checkpoint.checkpoint_id, superstep: state.metadata.step } }));
const ids = (page) => itemsOf(page).map((item) => item.checkpoint.id);

/** What both clients must observe on a thread with the two runs `first` and `second`. */
function assertHistory(observed, firstId, secondId) {
  const { all, byRun, byStep, byOwn, fromCheckpoint, selected } = observed;
  const allItems = itemsOf(all);
  const firstItems = allItems.filter((item) => item.runId === firstId);
  const secondItems = allItems.filter((item) => item.runId === secondId);
  assert.ok(firstItems.length > 0 && secondItems.length > 0, `both runs have checkpoints:\n${JSON.stringify(all)}\n${serveLog}`);
  assert.equal(firstItems.length + secondItems.length, allItems.length);
  for (const item of allItems) {
    const own = item.runId === firstId ? "first" : "second";
    assert.equal(item.metadata.run_id, item.runId);
    assert.equal(item.metadata.step, item.checkpoint.superstep);
    assert.equal(item.metadata.source, item.checkpoint.superstep === -1 ? "input" : "loop");
    assert.equal(item.metadata.turn, own, "the run's own start metadata is merged in");
  }
  assert.deepEqual(ids(byRun), firstItems.map((item) => item.checkpoint.id), "metadata {run_id: first} keeps only the first run's checkpoints");
  assert.ok(itemsOf(byRun).length < allItems.length);
  const stepZero = allItems.filter((item) => item.checkpoint.superstep === 0).map((item) => item.checkpoint.id);
  assert.ok(stepZero.length > 0);
  assert.deepEqual(ids(byStep), stepZero, "metadata {step: 0} keeps only the step-0 checkpoints");
  assert.deepEqual(ids(byOwn), ids(byRun), "a key of the run's own metadata filters the same way");
  assert.deepEqual(ids(fromCheckpoint), ids(all).slice(1), "checkpoint starts the page at that checkpoint, inclusive");
  assert.deepEqual(ids(selected), firstItems.map((item) => item.checkpoint.id).slice(1),
    "checkpoint and metadata together: the first run's items from its second-newest checkpoint");
}

test("the JavaScript client filters thread history by metadata and starts it at a checkpoint", { timeout: 120_000 }, async () => {
  const client = new Client({ apiUrl: url, apiKey: TOKEN });
  const bounded = () => ({ signal: AbortSignal.timeout(30_000) });
  const thread = await client.threads.create({ name: "js history" });
  const first = await client.runs.wait({ entry: "support", input: "js first", metadata: { turn: "first" } }, { threadId: thread.id, ...bounded() });
  const second = await client.runs.wait({ entry: "support", input: "js second", metadata: { turn: "second" } }, { threadId: thread.id, ...bounded() });
  assert.equal(first.status, "succeeded", serveLog);
  assert.equal(second.status, "succeeded", serveLog);
  const all = await client.threads.getHistory(thread.id, { limit: 200 });
  const firstIds = itemsOf(all).filter((item) => item.runId === first.id).map((item) => item.checkpoint.id);
  assert.ok(all.length > 0 && Array.isArray(all), "LangGraph's history is a real array of ThreadState");
  assert.ok(all.every((state) => ["values", "next", "tasks", "created_at", "checkpoint", "parent_checkpoint", "metadata"].every((key) => Object.hasOwn(state, key))));
  assertHistory({
    all,
    byRun: await client.threads.getHistory(thread.id, { metadata: { run_id: first.id }, limit: 200 }),
    byStep: await client.threads.getHistory(thread.id, { metadata: { step: 0 }, limit: 200 }),
    byOwn: await client.threads.getHistory(thread.id, { metadata: { turn: "first" }, limit: 200 }),
    fromCheckpoint: await client.threads.getHistory(thread.id, { checkpoint: { checkpoint_id: all[1].checkpoint.checkpoint_id }, limit: 200 }),
    selected: await client.threads.getHistory(thread.id, { checkpoint: firstIds[1], metadata: { run_id: first.id }, limit: 200 })
  }, first.id, second.id);
  await assert.rejects(client.threads.getHistory(thread.id, { checkpoint: "no-such-checkpoint" }),
    (error) => error.status === 404 && error.code === "checkpoint_not_found");
});

test("the Python client filters the same history the same way", { timeout: 120_000 }, () => {
  const program = `
import json, os, sys
sys.path.insert(0, os.environ["OMEGA_PY_CLIENT"])
from omega_client import connect, RemoteAgentError
client = connect(os.environ["OMEGA_URL"], os.environ["OMEGA_TOKEN"])
thread = client.threads.create({"name": "py history"})
first = client.runs.wait({"entry": "support", "input": "py first", "metadata": {"turn": "first"}}, thread_id=thread["id"])
second = client.runs.wait({"entry": "support", "input": "py second", "metadata": {"turn": "second"}}, thread_id=thread["id"])
history = client.threads.get_history
all_items = history(thread["id"], limit=200)
first_ids = [item["checkpoint"]["checkpoint_id"] for item in all_items if item["metadata"]["run_id"] == first["id"]]
try:
    history(thread["id"], checkpoint="no-such-checkpoint")
    missing = "accepted"
except RemoteAgentError as error:
    missing = [error.status, error.code]
print(json.dumps({
    "first": first["id"], "second": second["id"], "statuses": [first["status"], second["status"]], "missing": missing,
    "observed": {
        "all": all_items,
        "byRun": history(thread["id"], metadata={"run_id": first["id"]}, limit=200),
        "byStep": history(thread["id"], metadata={"step": 0}, limit=200),
        "byOwn": history(thread["id"], metadata={"turn": "first"}, limit=200),
        "fromCheckpoint": history(thread["id"], checkpoint={"checkpoint_id": all_items[1]["checkpoint"]["checkpoint_id"]}, limit=200),
        "selected": history(thread["id"], checkpoint=first_ids[1], metadata={"run_id": first["id"]}, limit=200),
    },
}))
`;
  const run = spawnSync("python3", ["-I", "-c", program], {
    encoding: "utf8", timeout: 90_000,
    env: { PATH: process.env.PATH ?? "/usr/bin:/bin", OMEGA_PY_CLIENT: PYTHON_CLIENT, OMEGA_URL: url, OMEGA_TOKEN: TOKEN }
  });
  assert.equal(run.status, 0, `exit ${run.status}\nstdout:\n${run.stdout}\nstderr:\n${run.stderr}\nserver:\n${serveLog}`);
  const out = JSON.parse(run.stdout.trim().split("\n").at(-1));
  assert.deepEqual(out.statuses, ["succeeded", "succeeded"]);
  assertHistory(out.observed, out.first, out.second);
  assert.deepEqual(out.missing, [404, "checkpoint_not_found"]);
});
