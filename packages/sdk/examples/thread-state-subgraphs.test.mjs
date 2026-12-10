// Thread state with subgraphs=true through both clients against a real `omega serve` of a copy of the keyless
// support-bot project on 127.0.0.1 (a plain agent entry: it has no child workflows, so the server answers an empty subgraphs list). No API key, no model call. Needs a built checkout (pnpm install && pnpm build) and python3.
// Run: node --test packages/sdk/examples/thread-state-subgraphs.test.mjs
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
  root = mkdtempSync(join(tmpdir(), "omega-thread-subgraphs-"));
  // Inside the checkout so the copied agent resolves @omega/core from the workspace.
  const scratch = join(REPO, ".omega");
  mkdirSync(scratch, { recursive: true });
  project = mkdtempSync(join(scratch, "thread-subgraphs-project-"));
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

test("the JavaScript client reads subgraph state of a thread, at the head and at a checkpoint", { timeout: 120_000 }, async () => {
  const client = connect(url, { token: TOKEN });
  const bounded = () => ({ signal: AbortSignal.timeout(30_000) });
  const thread = await client.threads.create({ name: "js subgraphs" });
  await client.runs.wait({ entry: "support", input: "js subgraphs" }, { threadId: thread.id, ...bounded() });
  const plain = await client.threads.state(thread.id);
  assert.equal(Object.hasOwn(plain, "subgraphs"), false, "without the flag the body is unchanged");
  const head = await client.threads.getState(thread.id, { subgraphs: true });
  assert.deepEqual(head.subgraphs, [], serveLog);
  assert.equal(Object.hasOwn(head, "subgraphsUnavailable"), false);
  assert.deepEqual(head.state, plain.state);
  const checkpointId = plain.state.checkpointId;
  assert.equal(typeof checkpointId, "string");
  const at = await client.threads.getState(thread.id, { checkpointId, subgraphs: true });
  assert.deepEqual(at.subgraphs, []);
  assert.equal(at.state.checkpointId, checkpointId);
  await assert.rejects(client.threads.getState("thread_missing_js", { subgraphs: true }), (error) => error.status === 404);
  await assert.rejects(client.threads.getState(thread.id, { subgraphs: "true" }), (error) => error.code === "invalid_request");
});

test("the Python client reads subgraph state against the same server", { timeout: 120_000 }, () => {
  const program = `
import json, os, sys
sys.path.insert(0, os.environ["OMEGA_PY_CLIENT"])
from omega_client import connect, RemoteAgentError
client = connect(os.environ["OMEGA_URL"], os.environ["OMEGA_TOKEN"])
thread = client.threads.create({"name": "py subgraphs"})
client.runs.wait({"entry": "support", "input": "py subgraphs"}, thread_id=thread["id"])
plain = client.threads.state(thread["id"])
head = client.threads.get_state(thread["id"], subgraphs=True)
checkpoint_id = plain["state"]["checkpointId"]
at = client.threads.get_state(thread["id"], checkpoint_id=checkpoint_id, subgraphs=True)
try:
    client.threads.get_state("thread_missing_py", subgraphs=True)
    missing = "accepted"
except RemoteAgentError as error:
    missing = error.status
try:
    client.threads.get_state(thread["id"], subgraphs="true")
    refused = "accepted"
except ValueError:
    refused = "ValueError"
print(json.dumps({"plain": plain, "head": head, "at": at, "checkpoint_id": checkpoint_id, "missing": missing, "refused": refused}))
`;
  const run = spawnSync("python3", ["-I", "-c", program], {
    encoding: "utf8", timeout: 60_000,
    env: { PATH: process.env.PATH ?? "/usr/bin:/bin", OMEGA_PY_CLIENT: PYTHON_CLIENT, OMEGA_URL: url, OMEGA_TOKEN: TOKEN }
  });
  assert.equal(run.status, 0, `exit ${run.status}\nstdout:\n${run.stdout}\nstderr:\n${run.stderr}\nserver:\n${serveLog}`);
  const out = JSON.parse(run.stdout.trim().split("\n").at(-1));
  assert.equal(Object.hasOwn(out.plain, "subgraphs"), false);
  assert.deepEqual(out.head.subgraphs, []);
  assert.equal(Object.hasOwn(out.head, "subgraphsUnavailable"), false);
  assert.deepEqual(out.at.subgraphs, []);
  assert.equal(out.at.state.checkpointId, out.checkpoint_id);
  assert.equal(out.missing, 404);
  assert.equal(out.refused, "ValueError");
});
