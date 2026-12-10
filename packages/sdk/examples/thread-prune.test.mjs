// Thread prune (delete and keep_latest) through both clients against a real `omega serve` of a copy of the keyless
// support-bot project on 127.0.0.1, with an auth module whose per-thread delete decision allows only threads marked
// deletable. No API key, no model call. Needs a built checkout (pnpm install && pnpm build) and python3.
// Run: node --test packages/sdk/examples/thread-prune.test.mjs
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { once } from "node:events";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { connect } from "../dist/index.js";

const REPO = fileURLToPath(new URL("../../../", import.meta.url));
const CLI = join(REPO, "packages/cli/dist/index.js");
const SOURCE_PROJECT = join(REPO, "examples/docs/deploy/omega-deploy/support-bot");
const PYTHON_CLIENT = join(REPO, "sdks/python/omega_client/src");
const TOKEN = randomBytes(32).toString("base64url");
const DIGEST = createHash("sha256").update(TOKEN).digest("hex");

// Admits any bearer caller as one user, and allows everything except deleting a thread whose own metadata does not say deletable: true. The decision for a
// prune is asked once per thread, with that thread's stored metadata, exactly as a single DELETE would be.
const AUTH_MODULE = `
export const authenticate = ({ headers }) =>
  typeof headers.authorization === "string" && headers.authorization.startsWith("Bearer ") ? { kind: "user", id: "e2e-user" } : null;
export const auth = {
  authenticate,
  auth: { "*": (request) => {
    if (request.operationId !== "deleteThread") return { allow: true };
    const context = request.resourceContext;
    const allowed = context !== undefined && context !== null && context.state === "found" &&
      Object.hasOwn(context.metadata, "deletable") && context.metadata.deletable === true;
    return allowed ? { allow: true } : { allow: false, status: 403, reason: "This thread is kept." };
  } }
};
`;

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
  root = mkdtempSync(join(tmpdir(), "omega-thread-prune-"));
  // Inside the checkout so the copied agent resolves @omega/core from the workspace.
  const scratch = join(REPO, ".omega");
  mkdirSync(scratch, { recursive: true });
  project = mkdtempSync(join(scratch, "thread-prune-project-"));
  cpSync(SOURCE_PROJECT, project, { recursive: true });
  const manifest = JSON.parse(readFileSync(join(project, "omega.studio.json"), "utf8"));
  writeFileSync(join(project, "omega.studio.json"), JSON.stringify({ ...manifest, auth: { path: "./auth.mjs:auth" } }, null, 2));
  writeFileSync(join(project, "auth.mjs"), AUTH_MODULE);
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

test("the JavaScript client prunes threads one by one, each asked as its own delete", async () => {
  const client = connect(url, { token: TOKEN });
  const first = await client.threads.create({ name: "js first", metadata: { deletable: true } });
  const kept = await client.threads.create({ name: "js kept", metadata: { deletable: false } });
  const second = await client.threads.create({ name: "js second", metadata: { deletable: true } });

  const result = await client.threads.prune([first.id, kept.id, "thread_missing_js", second.id]);
  assert.deepEqual(result.deleted.map((item) => item.threadId), [first.id, second.id], serveLog);
  assert.deepEqual(result.skipped, [
    { threadId: kept.id, code: "thread_not_found" },
    { threadId: "thread_missing_js", code: "thread_not_found" }
  ], "a thread the caller may not delete answers exactly like an unknown id");
  assert.equal(result.prunedCount, 2);

  await assert.rejects(client.threads.get(first.id), (error) => error.status === 404);
  await assert.rejects(client.threads.get(second.id), (error) => error.status === 404);
  assert.equal((await client.threads.get(kept.id)).id, kept.id, "a refused thread is unchanged");

  await assert.rejects(client.threads.prune([]), (error) => error.code === "invalid_request");
  await assert.rejects(client.threads.prune([kept.id], { strategy: "keep_oldest" }), (error) => error.code === "invalid_request");
  assert.equal((await client.threads.get(kept.id)).id, kept.id, "refused arguments delete nothing");
});

test("the Python client prunes threads against the same server and the same per-thread decisions", () => {
  const program = `
import json, os, sys
sys.path.insert(0, os.environ["OMEGA_PY_CLIENT"])
from omega_client import connect, RemoteAgentError
client = connect(os.environ["OMEGA_URL"], os.environ["OMEGA_TOKEN"])
first = client.threads.create({"name": "py first", "metadata": {"deletable": True}})
kept = client.threads.create({"name": "py kept", "metadata": {"deletable": False}})
second = client.threads.create({"name": "py second", "metadata": {"deletable": True}})
result = client.threads.prune([first["id"], kept["id"], "thread_missing_py", second["id"]])
def status_of(thread_id):
    try:
        return client.threads.get(thread_id)["id"]
    except RemoteAgentError as error:
        return error.status
try:
    client.threads.prune([])
    empty = "accepted"
except ValueError:
    empty = "ValueError"
try:
    client.threads.prune([kept["id"]], strategy="keep_oldest")
    keep_oldest = "accepted"
except ValueError:
    keep_oldest = "ValueError"
print(json.dumps({"ids": [first["id"], kept["id"], second["id"]], "result": result,
                  "after": [status_of(first["id"]), status_of(kept["id"]), status_of(second["id"])],
                  "empty": empty, "keep_oldest": keep_oldest}))
`;
  const run = spawnSync("python3", ["-I", "-c", program], {
    encoding: "utf8", timeout: 60_000,
    env: { PATH: process.env.PATH ?? "/usr/bin:/bin", OMEGA_PY_CLIENT: PYTHON_CLIENT, OMEGA_URL: url, OMEGA_TOKEN: TOKEN }
  });
  assert.equal(run.status, 0, `exit ${run.status}\nstdout:\n${run.stdout}\nstderr:\n${run.stderr}\nserver:\n${serveLog}`);
  const out = JSON.parse(run.stdout.trim().split("\n").at(-1));
  const [first, kept, second] = out.ids;
  assert.deepEqual(out.result.deleted.map((item) => item.threadId), [first, second]);
  assert.deepEqual(out.result.skipped, [
    { threadId: kept, code: "thread_not_found" },
    { threadId: "thread_missing_py", code: "thread_not_found" }
  ]);
  assert.equal(out.result.prunedCount, 2);
  assert.deepEqual(out.after, [404, kept, 404], "deleted threads are gone; the refused one is unchanged");
  assert.equal(out.empty, "ValueError");
  assert.equal(out.keep_oldest, "ValueError");
});

test("the JavaScript client prunes with keep_latest: the thread keeps its newest checkpoint and its state", { timeout: 120_000 }, async () => {
  const client = connect(url, { token: TOKEN, fetch: (input, init) => fetch(input, { ...init, signal: init?.signal ?? AbortSignal.timeout(30_000) }) });
  const thread = await client.threads.create({ name: "js keep latest", metadata: { deletable: true } });
  const first = await client.runs.create({ entry: "support", input: "first question" }, { threadId: thread.id });
  assert.equal((await client.runs.join(first.id)).status, "succeeded", serveLog);
  const second = await client.runs.create({ entry: "support", input: "second question" }, { threadId: thread.id });
  const ended = await client.runs.join(second.id);
  assert.equal(ended.status, "succeeded", serveLog);
  const before = await client.threads.getState(thread.id);
  const result = await client.threads.prune([thread.id, "thread_missing_keep_js"], { strategy: "keep_latest" });
  assert.deepEqual(result.deleted, []);
  assert.deepEqual(result.skipped, [{ threadId: "thread_missing_keep_js", code: "thread_not_found" }]);
  assert.equal(result.prunedCount, 1);
  assert.equal(result.pruned.length, 1);
  assert.deepEqual(result.pruned[0], { threadId: thread.id, checkpointId: ended.checkpoints.at(-1).id, deletedRunIds: [first.id], keptRunIds: [],
    removedCheckpoints: result.pruned[0].removedCheckpoints, keptCheckpoints: 1 }, serveLog);
  assert.ok(result.pruned[0].removedCheckpoints > 0);
  assert.equal((await client.threads.get(thread.id)).id, thread.id, "the thread stays");
  // The conversation reflects the retained run's turns; every other field of the state stays unchanged.
  const after = await client.threads.getState(thread.id);
  assert.equal(before.values.messages.length, 4);
  assert.deepEqual(after.values.messages, before.values.messages.slice(2));
  assert.deepEqual(after.state.values.messages, before.state.values.messages.slice(2));
  const withoutTurns = (snapshot) => ({
    ...snapshot,
    values: { ...snapshot.values, messages: undefined },
    state: { ...snapshot.state, values: { ...snapshot.state.values, messages: undefined } }
  });
  assert.deepEqual(withoutTurns(after), withoutTurns(before), "every non-message field of state is unchanged");
  const history = await client.threads.getHistory(thread.id);
  assert.equal(history.items.length, 1, "history holds the one kept checkpoint");
  await assert.rejects(client.runs.get(first.id), (error) => error.status === 404);
  // A later turn on the thread works as before.
  const third = await client.runs.create({ entry: "support", input: "third question" }, { threadId: thread.id });
  assert.equal((await client.runs.join(third.id)).status, "succeeded", serveLog);
});

test("the Python client prunes with keep_latest against the same server", { timeout: 120_000 }, () => {
  const program = `
import json, os, sys
sys.path.insert(0, os.environ["OMEGA_PY_CLIENT"])
from omega_client import connect, RemoteAgentError
client = connect(os.environ["OMEGA_URL"], os.environ["OMEGA_TOKEN"])
thread = client.threads.create({"name": "py keep latest", "metadata": {"deletable": True}})
first = client.runs.create({"entry": "support", "input": "py first"}, thread_id=thread["id"])
client.runs.join(first["id"])
second = client.runs.create({"entry": "support", "input": "py second"}, thread_id=thread["id"])
ended = client.runs.join(second["id"])
before = client.threads.get_state(thread["id"])
result = client.threads.prune([thread["id"]], strategy="keep_latest")
after = client.threads.get_state(thread["id"])
history = client.threads.get_history(thread["id"])
try:
    client.runs.get(first["id"])
    first_after = "found"
except RemoteAgentError as error:
    first_after = error.status
def without_turns(snapshot):
    copy = json.loads(json.dumps(snapshot))
    if isinstance(copy.get("values"), dict):
        copy["values"].pop("messages", None)
    if isinstance(copy.get("state"), dict) and isinstance(copy["state"].get("values"), dict):
        copy["state"]["values"].pop("messages", None)
    return copy
print(json.dumps({"thread": thread["id"], "first": first["id"], "last_checkpoint": ended["checkpoints"][-1]["id"], "result": result,
                  "before_messages": before["values"]["messages"], "after_messages": after["values"]["messages"],
                  "same_other_state": without_turns(before) == without_turns(after), "history": len(history), "history_is_list": isinstance(history, list),
                  "history_checkpoint": [(item.get("checkpoint") or {}).get("checkpoint_id") for item in history], "first_after": first_after}))
`;
  const run = spawnSync("python3", ["-I", "-c", program], {
    encoding: "utf8", timeout: 90_000,
    env: { PATH: process.env.PATH ?? "/usr/bin:/bin", OMEGA_PY_CLIENT: PYTHON_CLIENT, OMEGA_URL: url, OMEGA_TOKEN: TOKEN }
  });
  assert.equal(run.status, 0, `exit ${run.status}\nstdout:\n${run.stdout}\nstderr:\n${run.stderr}\nserver:\n${serveLog}`);
  const out = JSON.parse(run.stdout.trim().split("\n").at(-1));
  assert.deepEqual(out.result.deleted, []);
  assert.equal(out.result.prunedCount, 1);
  assert.deepEqual(out.result.pruned.map((item) => [item.threadId, item.checkpointId, item.deletedRunIds, item.keptCheckpoints]),
    [[out.thread, out.last_checkpoint, [out.first], 1]]);
  assert.equal(out.before_messages.length, 4);
  assert.deepEqual(out.after_messages, out.before_messages.slice(2));
  assert.equal(out.same_other_state, true);
  // get_history is LangGraph's form: a list of ThreadState items, here the one kept checkpoint.
  assert.equal(out.history_is_list, true);
  assert.equal(out.history, 1, "history holds the one kept checkpoint");
  assert.deepEqual(out.history_checkpoint, [out.last_checkpoint], "the kept checkpoint is the last run's last one");
  assert.equal(out.first_after, 404);
});
