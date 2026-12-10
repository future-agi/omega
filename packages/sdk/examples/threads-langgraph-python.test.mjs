// The Python client's LangGraph-shaped thread calls (get with include, get_state with select, update_state, get_history
// with a before object, search with select aliases) against a real `omega serve` of a copy of the keyless support-bot
// project on 127.0.0.1. No API key, no model call (the support-bot model echoes). Needs a built checkout
// (pnpm install && pnpm build) and python3.
// Run: node --test packages/sdk/examples/threads-langgraph-python.test.mjs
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
  root = mkdtempSync(join(tmpdir(), "omega-runs-delete-"));
  // Inside the checkout so the copied agent resolves @omega/core from the workspace.
  const scratch = join(REPO, ".omega");
  mkdirSync(scratch, { recursive: true });
  project = mkdtempSync(join(scratch, "runs-delete-project-"));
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

test("the Python client reads and writes thread state in LangGraph's shapes", { timeout: 180_000 }, () => {
  const program = `
import json, os, sys
sys.path.insert(0, os.environ["OMEGA_PY_CLIENT"])
from omega_client import connect, RemoteAgentError
client = connect(os.environ["OMEGA_URL"], os.environ["OMEGA_TOKEN"])
threads = client.threads
def refused(call):
    try:
        call()
        return "accepted"
    except (RemoteAgentError, ValueError) as error:
        return str(error)
thread = threads.create({"name": "py lg"})
tid = thread["id"]
first = client.runs.wait({"entry": "support", "input": "one"}, thread_id=tid)
second = client.runs.wait({"entry": "support", "input": "two"}, thread_id=tid)
got = threads.get(tid, include=["ttl"])
state = threads.get_state(tid)
picked = threads.get_state(tid, select=["checkpoint", "interrupts"])
history = threads.get_history(tid)
older = threads.get_history(tid, before={"configurable": {"checkpoint_id": history[0]["checkpoint"]["checkpoint_id"]}})
as_state = threads.get_state(tid, checkpoint=state["checkpoint"])
searched = threads.search(ids=[tid], select=["thread_id", "created_at", "updated_at"])
written = None
try:
    written = threads.update_state(tid, [{"answer": "edited"}])
    reread = threads.get_state(tid, checkpoint=written["checkpoint"])
except RemoteAgentError as error:
    reread = {"error": error.code, "status": error.status}
print(json.dumps({"thread": tid, "got_id": got["id"], "state": state, "picked": picked, "as_state_checkpoint": as_state["checkpoint"],
                  "history_keys": sorted(history[0]), "older_n": len(older), "history_n": len(history),
                  "searched": searched, "written": written, "reread": reread,
                  "bad_select": refused(lambda: threads.get_state(tid, select=["bogus"])),
                  "bad_include": refused(lambda: threads.get("x", include="ttl")),
                  "none_values": refused(lambda: threads.update_state(tid, None)),
                  "bad_before": refused(lambda: threads.get_history(tid, before={"configurable": {}}))}))
`;
  const run = spawnSync("python3", ["-I", "-c", program], {
    encoding: "utf8", timeout: 120_000,
    env: { PATH: process.env.PATH ?? "/usr/bin:/bin", OMEGA_PY_CLIENT: PYTHON_CLIENT, OMEGA_URL: url, OMEGA_TOKEN: TOKEN }
  });
  assert.equal(run.status, 0, `exit ${run.status}\nstdout:\n${run.stdout}\nstderr:\n${run.stderr}\nserver:\n${serveLog}`);
  const out = JSON.parse(run.stdout.trim().split("\n").at(-1));
  assert.equal(out.got_id, out.thread);
  assert.equal(out.state.threadId, out.thread, "the server's own keys stay");
  assert.equal(typeof out.state.state.checkpointId, "string");
  assert.deepEqual(out.state.checkpoint, { thread_id: out.thread, checkpoint_ns: "", checkpoint_id: out.state.state.checkpointId, checkpoint_map: {} });
  assert.deepEqual([out.state.tasks, out.state.interrupts, out.state.metadata], [[], [], {}]);
  assert.equal(out.state.parent_checkpoint, null);
  assert.deepEqual(Object.keys(out.picked).sort(), ["checkpoint", "interrupts"]);
  assert.deepEqual(out.as_state_checkpoint, out.state.checkpoint, "the checkpoint dict reads back the same checkpoint");
  assert.ok(out.history_n >= 2 && out.older_n < out.history_n, "a before object pages like the id string");
  assert.deepEqual(out.history_keys, ["checkpoint", "created_at", "interrupts", "metadata", "next", "parent_checkpoint", "tasks", "values"], "get_history answers a list of ThreadState");
  assert.equal(out.searched.length, 1, "search answers a list of threads");
  assert.deepEqual([out.searched[0].thread_id, out.searched[0].created_at, out.searched[0].updated_at],
    [out.searched[0].id, out.searched[0].createdAt, out.searched[0].updatedAt]);
  assert.match(out.bad_select, /bogus/);
  assert.match(out.bad_include, /include/);
  assert.match(out.none_values, /values/);
  assert.match(out.bad_before, /before/);
  assert.equal(typeof out.written.state.checkpointId, "string", "update_state keeps run, plan and state");
  assert.deepEqual(out.written.checkpoint, { thread_id: out.thread, checkpoint_ns: "", checkpoint_id: out.written.state.checkpointId, checkpoint_map: {} });
  assert.deepEqual(out.reread.checkpoint, { thread_id: out.thread, checkpoint_ns: "", checkpoint_id: out.written.state.checkpointId, checkpoint_map: {} }, "the written checkpoint reads back through get_state");
});
