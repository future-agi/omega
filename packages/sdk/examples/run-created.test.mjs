// A waiting run start against a real, keyless `omega serve` of a copy of the support-bot project on 127.0.0.1, through
// the serve front: without the opt-in it answers once, when the run stops; with `Prefer: respond-early` its response
// head names the run (Location, Content-Location) and its thread (Studio-Thread-Id) and the body is the run as it ended.
// The TypeScript and Python clients send the opt-in on a waiting start and report the run from that head through
// onRunCreated / on_run_created, once. No API key, no model call (the support-bot model echoes). Whether the head
// arrives before the run stops is pinned in packages/studio/src/threads/run-start-early-head.test.ts, where a run can
// be held, and through the front in packages/agent-server/src/serve/proxy-early-head.test.ts.
// Needs a built checkout (pnpm install && pnpm build) and python3.
// Run: node --test packages/sdk/examples/run-created.test.mjs
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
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
  root = mkdtempSync(join(tmpdir(), "omega-run-created-"));
  // Inside the checkout so the copied agent resolves @omega/core from the workspace.
  const scratch = join(REPO, ".omega");
  mkdirSync(scratch, { recursive: true });
  project = mkdtempSync(join(scratch, "run-created-project-"));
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

const post = (route, body, headers = {}) => fetch(`${url}${route}`, {
  method: "POST", headers: { authorization: `Bearer ${TOKEN}`, "content-type": "application/json", ...headers }, body: JSON.stringify(body),
  signal: AbortSignal.timeout(30_000)
});

test("without the opt-in a waiting run answers once, when it stops, with no early run headers", { timeout: 60_000 }, async () => {
  const thread = await connect(url, { token: TOKEN }).threads.create({ entryId: "support" });
  const response = await post(`/studio/v1/threads/${thread.id}/runs`, { input: "hello" });
  assert.equal(response.status, 200, serveLog);
  const text = await response.text();
  assert.equal(Number(response.headers.get("content-length")), Buffer.byteLength(text));
  const view = JSON.parse(text);
  assert.equal(view.status, "succeeded");
  assert.equal(response.headers.get("location"), `/studio/v1/runs/${view.id}`);
  assert.equal(response.headers.has("content-location"), false);
  assert.equal(response.headers.has("studio-thread-id"), false);
});

test("with Prefer: respond-early a waiting thread run names its run and thread in the head, and the body is the run", { timeout: 60_000 }, async () => {
  const thread = await connect(url, { token: TOKEN }).threads.create({ entryId: "support" });
  const response = await post(`/studio/v1/threads/${thread.id}/runs`, { input: "hello" }, { prefer: "respond-early" });
  assert.equal(response.status, 200, serveLog);
  const view = await response.json();
  assert.equal(view.status, "succeeded");
  assert.equal(response.headers.get("content-location"), `/studio/v1/runs/${view.id}`);
  assert.equal(response.headers.get("location"), `/studio/v1/runs/${view.id}`);
  assert.equal(response.headers.get("studio-thread-id"), thread.id);
  assert.ok(response.headers.get("studio-receipt-id"));
});

test("with Prefer: respond-early a waiting stateless run names its run and no thread", { timeout: 60_000 }, async () => {
  const response = await post("/studio/v1/runs", { entry: "support", input: "hello" }, { prefer: "respond-early" });
  assert.equal(response.status, 200, serveLog);
  const view = await response.json();
  assert.equal(response.headers.get("content-location"), `/studio/v1/runs/${view.id}`);
  assert.equal(response.headers.has("studio-thread-id"), false);
});

test("a background run answers once, 202, as before", { timeout: 60_000 }, async () => {
  const response = await post("/studio/v1/runs", { entry: "support", input: "hello" }, { prefer: "respond-async" });
  assert.equal(response.status, 202, serveLog);
  const view = await response.json();
  assert.equal(response.headers.get("location"), `/studio/v1/runs/${view.id}`);
  assert.equal(response.headers.has("content-location"), false);
});

test("the TypeScript client reports a waiting run from the head, once, and returns the same run", { timeout: 60_000 }, async () => {
  const client = connect(url, { token: TOKEN });
  const thread = await client.threads.create({ entryId: "support" });
  const calls = [];
  const run = await client.runs.wait({ input: "hello" }, { threadId: thread.id, onRunCreated: (params) => { calls.push(params); }, signal: AbortSignal.timeout(30_000) });
  assert.equal(run.status, "succeeded");
  assert.deepEqual(calls, [{ run_id: run.id, thread_id: thread.id }]);
});

test("the Python client reports a waiting run through on_run_created, once", { timeout: 90_000 }, async () => {
  const script = [
    "import json, os, sys",
    "sys.path.insert(0, os.environ['OMEGA_PY_CLIENT'])",
    "from omega_client import connect",
    "client = connect(os.environ['OMEGA_URL'], os.environ['OMEGA_TOKEN'])",
    "thread = client.threads.create({'entryId': 'support'})",
    "calls = []",
    "run = client.runs.wait({'input': 'hello'}, thread_id=thread['id'], on_run_created=calls.append)",
    "print(json.dumps({'run': run['id'], 'status': run['status'], 'thread': thread['id'], 'calls': calls}))"
  ].join("\n");
  const child = spawn("python3", ["-I", "-B", "-c", script], {
    cwd: root,
    env: { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: root, OMEGA_URL: url, OMEGA_TOKEN: TOKEN, OMEGA_PY_CLIENT: PYTHON_CLIENT },
    stdio: ["ignore", "pipe", "pipe"]
  });
  let stdout = "", stderr = "";
  child.stdout.setEncoding("utf8").on("data", (chunk) => { stdout += chunk; });
  child.stderr.setEncoding("utf8").on("data", (chunk) => { stderr += chunk; });
  const kill = setTimeout(() => { child.kill("SIGKILL"); }, 60_000);
  try {
    const [code] = await once(child, "close");
    assert.equal(code, 0, stderr.replaceAll(TOKEN, "[token]"));
    const result = JSON.parse(stdout.trim());
    assert.equal(result.status, "succeeded");
    assert.deepEqual(result.calls, [{ run_id: result.run, thread_id: result.thread }]);
  } finally { clearTimeout(kill); }
});
