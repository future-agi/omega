// runs.list with several statuses through both clients against a real `omega serve` of a copy of the keyless support-bot
// project on 127.0.0.1, with an auth module that admits any bearer caller. Each client makes one run that succeeds and
// one delayed run (afterSeconds 120) that it cancels, on its own thread, then lists that thread with both statuses and
// with each one. No API key, no model call. Needs a built checkout (pnpm install && pnpm build) and python3.
// Run: node --test packages/sdk/examples/runs-list-multi-status.test.mjs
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
  root = mkdtempSync(join(tmpdir(), "omega-runs-list-multi-status-"));
  // Inside the checkout so the copied agent resolves @omega/core from the workspace.
  const scratch = join(REPO, ".omega");
  mkdirSync(scratch, { recursive: true });
  project = mkdtempSync(join(scratch, "runs-list-multi-status-project-"));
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

test("the JavaScript client lists a thread's runs by several statuses", { timeout: 120_000 }, async () => {
  // Every request is bounded, so a server that does not answer fails the test instead of holding it open.
  const client = connect(url, { token: TOKEN, fetch: (input, init) => fetch(input, { ...init, signal: init?.signal ?? AbortSignal.timeout(30_000) }) });
  const thread = await client.threads.create({ name: "js multi-status" });
  const done = await client.runs.create({ entry: "support", input: "js question" }, { threadId: thread.id });
  assert.equal((await client.runs.join(done.id)).status, "succeeded", serveLog);
  const delayed = await client.runs.create({ entry: "support", input: "js later", afterSeconds: 120 }, { threadId: thread.id });
  assertCancelled(await client.runs.cancelMany({ runIds: [delayed.id] }), { cancelled: [delayed.id], skipped: [] }, serveLog);
  assert.equal((await client.runs.get(delayed.id)).status, "cancelled");

  const ids = (page) => page.runs.map((run) => run.id).sort();
  const both = await client.runs.list({ threadId: thread.id, status: ["succeeded", "cancelled"] });
  assert.deepEqual(ids(both), [done.id, delayed.id].sort(), serveLog);
  assert.equal(both.total, 2);
  assert.deepEqual(ids(await client.runs.list({ threadId: thread.id, status: ["cancelled", "succeeded"] })), ids(both));
  assert.deepEqual(ids(await client.runs.list({ threadId: thread.id, status: "succeeded" })), [done.id]);
  assert.deepEqual(ids(await client.runs.list({ threadId: thread.id, status: ["cancelled"] })), [delayed.id]);
  assert.deepEqual(ids(await client.runs.list({ threadId: thread.id, status: ["failed", "queued"] })), []);
  await assert.rejects(client.runs.list({ threadId: thread.id, status: ["succeeded", "succeeded"] }),
    (error) => error.code === "invalid_request" && error.status === null);
  // The server's own refusal of an unknown member in the comma-separated value.
  const raw = await fetch(`${url}/studio/v1/threads/${encodeURIComponent(thread.id)}/runs?status=succeeded,unknown`,
    { headers: { authorization: `Bearer ${TOKEN}` } });
  assert.equal(raw.status, 400);
});

test("the Python client lists a thread's runs by several statuses against the same server", { timeout: 120_000 }, () => {
  const program = `
import json, os, sys
sys.path.insert(0, os.environ["OMEGA_PY_CLIENT"])
from omega_client import connect
client = connect(os.environ["OMEGA_URL"], os.environ["OMEGA_TOKEN"])
thread = client.threads.create({"name": "py multi-status"})
done = client.runs.create({"entry": "support", "input": "py question"}, thread_id=thread["id"])
done_status = client.runs.join(done["id"])["status"]
delayed = client.runs.create({"entry": "support", "input": "py later", "afterSeconds": 120}, thread_id=thread["id"])
cancelled = client.runs.cancel_many(run_ids=[delayed["id"]])
ids = lambda page: sorted(run["id"] for run in page["runs"])
both = client.runs.list(thread_id=thread["id"], status=["succeeded", "cancelled"])
try:
    client.runs.list(thread_id=thread["id"], status="succeeded,cancelled")
    joined = "accepted"
except Exception as error:
    joined = getattr(error, "code", type(error).__name__)
print(json.dumps({
    "done": done["id"], "delayed": delayed["id"], "done_status": done_status, "cancelled": cancelled,
    "both": ids(both), "total": both["total"],
    "tuple": ids(client.runs.list(thread_id=thread["id"], status=("cancelled", "succeeded"))),
    "succeeded": ids(client.runs.list(thread_id=thread["id"], status="succeeded")),
    "cancelled_only": ids(client.runs.list(thread_id=thread["id"], status=["cancelled"])),
    "none": ids(client.runs.list(thread_id=thread["id"], status=["failed", "queued"])),
    "joined": joined}))
`;
  const run = spawnSync("python3", ["-I", "-c", program], {
    encoding: "utf8", timeout: 60_000,
    env: { PATH: process.env.PATH ?? "/usr/bin:/bin", OMEGA_PY_CLIENT: PYTHON_CLIENT, OMEGA_URL: url, OMEGA_TOKEN: TOKEN }
  });
  assert.equal(run.status, 0, `exit ${run.status}\nstdout:\n${run.stdout}\nstderr:\n${run.stderr}\nserver:\n${serveLog}`);
  const out = JSON.parse(run.stdout.trim().split("\n").at(-1));
  assert.equal(out.done_status, "succeeded", serveLog);
  assertCancelled(out.cancelled, { cancelled: [out.delayed], skipped: [] });
  assert.deepEqual(out.both, [out.done, out.delayed].sort());
  assert.equal(out.total, 2);
  assert.deepEqual(out.tuple, out.both);
  assert.deepEqual(out.succeeded, [out.done]);
  assert.deepEqual(out.cancelled_only, [out.delayed]);
  assert.deepEqual(out.none, []);
  assert.equal(out.joined, "invalid_request");
});
