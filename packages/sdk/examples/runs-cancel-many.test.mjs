// Bulk run cancellation through both clients against a real `omega serve` of a copy of the keyless support-bot
// project on 127.0.0.1, with an auth module that admits any bearer caller, so the server authorizes each selected run
// before it cancels. Runs start delayed (afterSeconds 120), so they stay pending for the whole test. No API key, no
// model call. Needs a built checkout (pnpm install && pnpm build) and python3.
// Run: node --test packages/sdk/examples/runs-cancel-many.test.mjs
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

const AUTH_MODULE = `
export const authenticate = ({ headers }) =>
  typeof headers.authorization === "string" && headers.authorization.startsWith("Bearer ") ? { kind: "user", id: "e2e-user" } : null;
export const auth = { authenticate, auth: { "*": () => ({ allow: true }) } };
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
  root = mkdtempSync(join(tmpdir(), "omega-runs-cancel-many-"));
  // Inside the checkout so the copied agent resolves @omega/core from the workspace.
  const scratch = join(REPO, ".omega");
  mkdirSync(scratch, { recursive: true });
  project = mkdtempSync(join(scratch, "runs-cancel-many-project-"));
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

function assertCancelled(result, expected, message) {
  assert.deepEqual({ cancelled: result.cancelled, skipped: result.skipped }, expected, message);
  assert.equal(result.control?.schema, "omega.run-control/v1", message);
  assert.equal(result.control?.action, "cancel", message);
}

test("the JavaScript client cancels runs by id, by thread and with rollback", { timeout: 120_000 }, async () => {
  // Every request is bounded, so a server that does not answer fails the test instead of holding it open.
  const client = connect(url, { token: TOKEN, fetch: (input, init) => fetch(input, { ...init, signal: init?.signal ?? AbortSignal.timeout(30_000) }) });
  const delayed = (input, options) => client.runs.create({ entry: "support", input, afterSeconds: 120 }, options);

  const first = await delayed("js first"), second = await delayed("js second");
  assert.deepEqual([first.status, second.status], ["queued", "queued"], serveLog);
  // An unknown id refuses the whole request before anything is cancelled.
  await assert.rejects(client.runs.cancelMany({ runIds: [first.id, "run_missing_js", second.id] }),
    (error) => error.status === 404 && error.code === "not_found");
  assert.equal((await client.runs.get(first.id)).status, "queued", "a refused request cancels nothing");
  assertCancelled(await client.runs.cancelMany({ runIds: [second.id, first.id] }), { cancelled: [second.id, first.id], skipped: [] }, serveLog);
  assertCancelled(await client.runs.cancelMany({ runIds: [first.id, second.id] }), { cancelled: [], skipped: [first.id, second.id] },
    "runs that already ended are skipped");

  const thread = await client.threads.create({ name: "js bulk cancel" });
  const other = await client.threads.create({ name: "js untouched" });
  const onThread = [await delayed("js thread one", { threadId: thread.id }), await delayed("js thread two", { threadId: thread.id })];
  const elsewhere = await delayed("js elsewhere", { threadId: other.id });
  const byThread = await client.runs.cancelMany({ threadId: thread.id, status: "pending" });
  assert.deepEqual([...byThread.cancelled].sort(), onThread.map((run) => run.id).sort(), serveLog);
  assert.deepEqual(byThread.skipped, []);
  assert.equal((await client.runs.get(elsewhere.id)).status, "queued", "another thread's run is untouched");

  const rolled = await delayed("js rollback");
  assertCancelled(await client.runs.cancelMany({ runIds: [rolled.id], action: "rollback" }), { cancelled: [rolled.id], skipped: [] });
  await assert.rejects(client.runs.get(rolled.id), (error) => error.status === 404, "a rolled back run is deleted");

  for (const run of [first, second, ...onThread]) {
    const stored = await client.runs.get(run.id);
    assert.equal(stored.status, "cancelled");
    assert.equal(Object.hasOwn(stored, "cancellationReason"), false, "a user's cancel carries no cancellationReason");
  }
  await assert.rejects(client.runs.cancelMany({ threadId: thread.id }), (error) => error.code === "invalid_request" && error.status === null);
  assertCancelled(await client.runs.cancelMany({ threadId: other.id, status: "all" }), { cancelled: [elsewhere.id], skipped: [] });
});

test("the Python client cancels runs by id, by thread and with rollback against the same server", { timeout: 120_000 }, () => {
  const program = `
import json, os, sys
sys.path.insert(0, os.environ["OMEGA_PY_CLIENT"])
from omega_client import connect, RemoteAgentError
client = connect(os.environ["OMEGA_URL"], os.environ["OMEGA_TOKEN"], timeout=30)
def delayed(text, thread_id=None):
    return client.runs.create({"entry": "support", "input": text, "afterSeconds": 120}, thread_id=thread_id)
def outcome(call):
    try:
        return call()
    except RemoteAgentError as error:
        return {"status": error.status, "code": error.code}
first, second = delayed("py first"), delayed("py second")
out = {"ids": [first["id"], second["id"]], "queued": [first["status"], second["status"]]}
out["unknown"] = outcome(lambda: client.runs.cancel_many(run_ids=[first["id"], "run_missing_py", second["id"]]))
out["after_unknown"] = client.runs.get(first["id"])["status"]
out["by_ids"] = client.runs.cancel_many(run_ids=(second["id"], first["id"]))
out["again"] = client.runs.cancel_many(run_ids=[first["id"], second["id"]])
thread = client.threads.create({"name": "py bulk cancel"})
other = client.threads.create({"name": "py untouched"})
on_thread = [delayed("py thread one", thread["id"]), delayed("py thread two", thread["id"])]
elsewhere = delayed("py elsewhere", other["id"])
out["thread_ids"] = [run["id"] for run in on_thread]
out["by_thread"] = client.runs.cancel_many(thread_id=thread["id"], status="pending")
out["elsewhere"] = client.runs.get(elsewhere["id"])["status"]
rolled = delayed("py rollback")
out["rolled_id"] = rolled["id"]
out["rollback"] = client.runs.cancel_many(run_ids=[rolled["id"]], action="rollback")
out["rolled_get"] = outcome(lambda: client.runs.get(rolled["id"]))
out["stored"] = [[run["status"], "cancellationReason" in run] for run in
                 (client.runs.get(run_id) for run_id in [first["id"], second["id"]] + out["thread_ids"])]
out["missing_status"] = outcome(lambda: client.runs.cancel_many(thread_id=thread["id"]))
out["elsewhere_id"] = elsewhere["id"]
out["cleanup"] = client.runs.cancel_many(thread_id=other["id"], status="all")
print(json.dumps(out))
`;
  const run = spawnSync("python3", ["-I", "-c", program], {
    encoding: "utf8", timeout: 90_000,
    env: { PATH: process.env.PATH ?? "/usr/bin:/bin", OMEGA_PY_CLIENT: PYTHON_CLIENT, OMEGA_URL: url, OMEGA_TOKEN: TOKEN }
  });
  assert.equal(run.status, 0, `exit ${run.status}\nstdout:\n${run.stdout}\nstderr:\n${run.stderr}\nserver:\n${serveLog}`);
  const out = JSON.parse(run.stdout.trim().split("\n").at(-1));
  const [first, second] = out.ids;
  assert.deepEqual(out.queued, ["queued", "queued"]);
  assert.deepEqual(out.unknown, { status: 404, code: "not_found" });
  assert.equal(out.after_unknown, "queued", "a refused request cancels nothing");
  assertCancelled(out.by_ids, { cancelled: [second, first], skipped: [] });
  assertCancelled(out.again, { cancelled: [], skipped: [first, second] });
  assert.deepEqual([...out.by_thread.cancelled].sort(), [...out.thread_ids].sort());
  assert.deepEqual(out.by_thread.skipped, []);
  assert.equal(out.elsewhere, "queued");
  assertCancelled(out.rollback, { cancelled: [out.rolled_id], skipped: [] });
  assert.equal(out.rolled_get.status, 404);
  assert.deepEqual(out.stored, [["cancelled", false], ["cancelled", false], ["cancelled", false], ["cancelled", false]]);
  assert.deepEqual(out.missing_status, { status: null, code: "invalid_request" });
  assertCancelled(out.cleanup, { cancelled: [out.elsewhere_id], skipped: [] });
});
