// Run memory and run drift through both clients against a real `omega serve` of a copy of the keyless support-bot
// project on 127.0.0.1. No API key, no model call (the support-bot model echoes). Needs a built checkout
// (pnpm install && pnpm build) and python3.
// Run: node --test packages/sdk/examples/runs-memory-drift.test.mjs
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
  root = mkdtempSync(join(tmpdir(), "omega-runs-memory-drift-"));
  // Inside the checkout so the copied agent resolves @omega/core from the workspace.
  const scratch = join(REPO, ".omega");
  mkdirSync(scratch, { recursive: true });
  project = mkdtempSync(join(scratch, "runs-memory-drift-project-"));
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

test("the JavaScript client adds, reads and deletes a run's memory, reads its drift, and meets the server's refusals", { timeout: 120_000 }, async () => {
  const client = connect(url, { token: TOKEN });
  const bounded = () => ({ signal: AbortSignal.timeout(30_000) });
  const run = await client.runs.wait({ entry: "support", input: "js memory" }, bounded());
  const before = await client.runs.getMemory(run.id, bounded());
  assert.equal(before.available, true, serveLog);
  assert.deepEqual(before.records, []);
  const scope = before.writableScopes[0];
  const created = await client.runs.createMemory(run.id, { content: "likes tea", tags: ["pref"], scope }, { idempotencyKey: "js-memory-1", ...bounded() });
  assert.equal(created.record.content, "likes tea", serveLog);
  assert.deepEqual(created.record.tags, ["pref"]);
  const replay = await client.runs.createMemory(run.id, { content: "likes tea", tags: ["pref"], scope }, { idempotencyKey: "js-memory-1", ...bounded() });
  assert.deepEqual(replay, created, "a replayed key returns the original answer");
  const listed = await client.runs.getMemory(run.id, bounded());
  assert.deepEqual(listed.records.map((record) => record.id), [created.record.id]);
  assert.deepEqual(await client.runs.deleteMemory(run.id, created.record.id, bounded()), { deleted: true });
  assert.deepEqual((await client.runs.getMemory(run.id, bounded())).records, []);
  const drift = await client.runs.drift(run.id, bounded());
  assert.equal(drift.runId, run.id);
  assert.ok(["current", "older", "unknown"].includes(drift.graph));
  assert.ok(Array.isArray(drift.checkpoints));
  // Server refusals: the default scope is not writable here, and unknown ids answer 404.
  await assert.rejects(client.runs.createMemory(run.id, { content: "no scope" }, bounded()), (error) => error.status === 400 && error.code === "invalid_request");
  await assert.rejects(client.runs.getMemory("run_missing_js", bounded()), (error) => error.status === 404);
  await assert.rejects(client.runs.drift("run_missing_js", bounded()), (error) => error.status === 404);
  await assert.rejects(client.runs.deleteMemory(run.id, "mem_missing", bounded()), (error) => error.status === 404);
  // Refused before any request.
  await assert.rejects(client.runs.createMemory(run.id, { content: " " }), (error) => error.code === "invalid_request" && error.status === null);
});

test("the Python client does the same against the same server", () => {
  const program = `
import json, os, sys
sys.path.insert(0, os.environ["OMEGA_PY_CLIENT"])
from omega_client import connect, RemoteAgentError
client = connect(os.environ["OMEGA_URL"], os.environ["OMEGA_TOKEN"])
run = client.runs.wait({"entry": "support", "input": "py memory"})
before = client.runs.get_memory(run["id"])
scope = before["writableScopes"][0]
body = {"content": "likes tea", "tags": ["pref"], "scope": scope}
created = client.runs.create_memory(run["id"], body, idempotency_key="py-memory-1")
replay = client.runs.create_memory(run["id"], body, idempotency_key="py-memory-1")
listed = client.runs.get_memory(run["id"])
deleted = client.runs.delete_memory(run["id"], created["record"]["id"])
after = client.runs.get_memory(run["id"])
drift = client.runs.drift(run["id"])
def refusal(call):
    try:
        call()
        return ["accepted"]
    except RemoteAgentError as error:
        return [error.status, error.code]
print(json.dumps({"id": run["id"], "before": before, "created": created, "replay": replay, "listed": listed,
                  "deleted": deleted, "after": after, "drift": drift,
                  "default_scope": refusal(lambda: client.runs.create_memory(run["id"], {"content": "no scope"})),
                  "missing_memory": refusal(lambda: client.runs.get_memory("run_missing_py")),
                  "missing_drift": refusal(lambda: client.runs.drift("run_missing_py")),
                  "missing_delete": refusal(lambda: client.runs.delete_memory(run["id"], "mem_missing")),
                  "blank": refusal(lambda: client.runs.create_memory(run["id"], {"content": " "}))}))
`;
  const run = spawnSync("python3", ["-I", "-c", program], {
    encoding: "utf8", timeout: 90_000,
    env: { PATH: process.env.PATH ?? "/usr/bin:/bin", OMEGA_PY_CLIENT: PYTHON_CLIENT, OMEGA_URL: url, OMEGA_TOKEN: TOKEN }
  });
  assert.equal(run.status, 0, `exit ${run.status}\nstdout:\n${run.stdout}\nstderr:\n${run.stderr}\nserver:\n${serveLog}`);
  const out = JSON.parse(run.stdout.trim().split("\n").at(-1));
  assert.equal(out.before.available, true);
  assert.deepEqual(out.before.records, []);
  assert.equal(out.created.record.content, "likes tea");
  assert.deepEqual(out.created.record.tags, ["pref"]);
  assert.deepEqual(out.replay, out.created, "a replayed key returns the original answer");
  assert.deepEqual(out.listed.records.map((record) => record.id), [out.created.record.id]);
  assert.deepEqual(out.deleted, { deleted: true });
  assert.deepEqual(out.after.records, []);
  assert.equal(out.drift.runId, out.id);
  assert.ok(["current", "older", "unknown"].includes(out.drift.graph));
  assert.deepEqual(out.default_scope, [400, "invalid_request"]);
  assert.deepEqual(out.missing_memory, [404, "not_found"]);
  assert.deepEqual(out.missing_drift, [404, "not_found"]);
  assert.deepEqual(out.missing_delete, [404, "not_found"]);
  assert.deepEqual(out.blank, [null, "invalid_request"]);
});
