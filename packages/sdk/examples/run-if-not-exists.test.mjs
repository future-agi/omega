// LangGraph's run keywords ifNotExists, onDisconnect and durability through both clients against a real `omega serve`
// of a copy of the keyless support-bot project on 127.0.0.1. No API key, no model call (the support-bot model echoes).
// Needs a built checkout (pnpm install && pnpm build) and python3.
// Run: node --test packages/sdk/examples/run-if-not-exists.test.mjs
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
import { connect } from "../dist/index.js";

const REPO = fileURLToPath(new URL("../../../", import.meta.url));
const CLI = join(REPO, "packages/cli/dist/index.js");
const SOURCE_PROJECT = join(REPO, "examples/docs/deploy/omega-deploy/support-bot");
const PYTHON_CLIENT = join(REPO, "sdks/python/omega_client/src");
const TOKEN = randomBytes(32).toString("base64url");
const DIGEST = createHash("sha256").update(TOKEN).digest("hex");
// Thread ids unique to this server, so a second run of the test starts from unknown ids.
const NONCE = randomBytes(6).toString("hex");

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
  root = mkdtempSync(join(tmpdir(), "omega-run-if-not-exists-"));
  // Inside the checkout so the copied agent resolves @omega/core from the workspace.
  const scratch = join(REPO, ".omega");
  mkdirSync(scratch, { recursive: true });
  project = mkdtempSync(join(scratch, "run-if-not-exists-project-"));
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

test("the JavaScript client creates a thread with its run only when ifNotExists is create", { timeout: 120_000 }, async () => {
  const client = connect(url, { token: TOKEN });
  // Every call is bounded, so a run that does not settle fails the test instead of holding the server open: run starts
  // take a signal, and reads that take none race a 30 s timer.
  const bounded = () => ({ signal: AbortSignal.timeout(30_000) });
  const within = (promise) => Promise.race([promise, new Promise((_resolve, reject) => {
    setTimeout(() => reject(new Error("the call did not answer within 30 s")), 30_000).unref();
  })]);
  const created = `js-created-${NONCE}`, rejected = `js-rejected-${NONCE}`, omitted = `js-omitted-${NONCE}`;

  const run = await client.runs.wait({ entry: "support", input: "js create", ifNotExists: "create", onDisconnect: "continue", durability: "exit" },
    { threadId: created, ...bounded() });
  assert.equal(run.status, "succeeded", serveLog);
  assert.equal(run.threadId, created);
  const thread = await within(client.threads.get(created));
  assert.equal(thread.id, created, "the thread exists after the run created it");
  const policy = (await within(client.runs.get(run.id))).policy;
  assert.equal(policy?.onDisconnect, "continue");
  assert.equal(policy?.durability, "exit");

  const again = await client.runs.wait({ entry: "support", input: "js again", ifNotExists: "create", onDisconnect: "cancel", durability: "sync" },
    { threadId: created, ...bounded() });
  assert.equal(again.status, "succeeded");
  assert.equal(again.threadId, created, "the run is on the existing thread");
  const after = await within(client.threads.get(created));
  assert.equal(after.createdAt, thread.createdAt, "an existing thread is used, not created again");
  const againPolicy = (await within(client.runs.get(again.id))).policy;
  assert.equal(againPolicy?.onDisconnect, "cancel");
  assert.equal(againPolicy?.durability, "sync");

  for (const [threadId, request] of [[rejected, { entry: "support", input: "js reject", ifNotExists: "reject" }], [omitted, { entry: "support", input: "js omitted" }]]) {
    await assert.rejects(client.runs.wait(request, { threadId, ...bounded() }), (error) => error.status === 404);
    await assert.rejects(within(client.threads.get(threadId)), (error) => error.status === 404, `no thread ${threadId}`);
  }
});

test("the Python client creates a thread with its run only when if_not_exists is create", () => {
  const program = `
import json, os, sys
sys.path.insert(0, os.environ["OMEGA_PY_CLIENT"])
from omega_client import connect, RemoteAgentError
client = connect(os.environ["OMEGA_URL"], os.environ["OMEGA_TOKEN"], timeout=30)
nonce = os.environ["NONCE"]
created, rejected, omitted = "py-created-" + nonce, "py-rejected-" + nonce, "py-omitted-" + nonce
def status_of(call):
    try:
        call()
        return 200
    except RemoteAgentError as error:
        return error.status
run = client.runs.wait({"entry": "support", "input": "py create"}, thread_id=created, if_not_exists="create",
                       on_disconnect="continue", durability="exit")
again = client.runs.wait({"entry": "support", "input": "py again"}, thread_id=created, if_not_exists="create",
                         on_disconnect="cancel", durability="sync")
print(json.dumps({
    "run": {"status": run["status"], "threadId": run.get("threadId")},
    "thread": client.threads.get(created),
    "policy": client.runs.get(run["id"]).get("policy"),
    "again": {"status": again["status"], "threadId": again.get("threadId")},
    "thread_after": client.threads.get(created),
    "again_policy": client.runs.get(again["id"]).get("policy"),
    "rejected": status_of(lambda: client.runs.wait({"entry": "support", "input": "py reject"}, thread_id=rejected, if_not_exists="reject")),
    "rejected_thread": status_of(lambda: client.threads.get(rejected)),
    "omitted": status_of(lambda: client.runs.wait({"entry": "support", "input": "py omitted"}, thread_id=omitted)),
    "omitted_thread": status_of(lambda: client.threads.get(omitted)),
}))
`;
  const run = spawnSync("python3", ["-I", "-c", program], {
    encoding: "utf8", timeout: 90_000,
    env: { PATH: process.env.PATH ?? "/usr/bin:/bin", OMEGA_PY_CLIENT: PYTHON_CLIENT, OMEGA_URL: url, OMEGA_TOKEN: TOKEN, NONCE }
  });
  assert.equal(run.status, 0, `exit ${run.status}\nstdout:\n${run.stdout}\nstderr:\n${run.stderr}\nserver:\n${serveLog}`);
  const out = JSON.parse(run.stdout.trim().split("\n").at(-1));
  assert.deepEqual(out.run, { status: "succeeded", threadId: `py-created-${NONCE}` }, serveLog);
  assert.equal(out.thread.id, `py-created-${NONCE}`, "the thread exists after the run created it");
  assert.equal(out.policy?.onDisconnect, "continue");
  assert.equal(out.policy?.durability, "exit");
  assert.deepEqual(out.again, { status: "succeeded", threadId: `py-created-${NONCE}` }, "the run is on the existing thread");
  assert.equal(out.thread_after.createdAt, out.thread.createdAt, "an existing thread is used, not created again");
  assert.equal(out.again_policy?.onDisconnect, "cancel");
  assert.equal(out.again_policy?.durability, "sync");
  assert.deepEqual([out.rejected, out.rejected_thread, out.omitted, out.omitted_thread], [404, 404, 404, 404]);
});
