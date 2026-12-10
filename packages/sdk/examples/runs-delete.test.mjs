// Run deletion through both clients against a real `omega serve` of a copy of the keyless support-bot project on
// 127.0.0.1, with an auth module whose run-delete decision refuses runs on threads marked keep. No API key, no model
// call (the support-bot model echoes). Needs a built checkout (pnpm install && pnpm build) and python3.
// Run: node --test packages/sdk/examples/runs-delete.test.mjs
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

// Admits any bearer caller as one user, and allows everything except deleting a run that belongs to a thread whose
// own metadata says keep: true (refused with 403). The decision is asked with that run's thread context.
const AUTH_MODULE = `
export const authenticate = ({ headers }) =>
  typeof headers.authorization === "string" && headers.authorization.startsWith("Bearer ") ? { kind: "user", id: "e2e-user" } : null;
export const auth = {
  authenticate,
  auth: { "*": (request) => {
    if (request.operationId !== "deleteRun") return { allow: true };
    const context = request.resourceContext;
    const kept = context !== undefined && context !== null && context.state === "linked" &&
      Object.hasOwn(context.metadata, "keep") && context.metadata.keep === true;
    return kept ? { allow: false, status: 403, reason: "This run is kept." } : { allow: true };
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
  root = mkdtempSync(join(tmpdir(), "omega-runs-delete-"));
  // Inside the checkout so the copied agent resolves @omega/core from the workspace.
  const scratch = join(REPO, ".omega");
  mkdirSync(scratch, { recursive: true });
  project = mkdtempSync(join(scratch, "runs-delete-project-"));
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

test("the JavaScript client deletes a finished run, replays a key, and cannot delete a kept run", { timeout: 120_000 }, async () => {
  const client = connect(url, { token: TOKEN });
  // Every call is bounded, so a run that never settles fails the test instead of holding the server open.
  const bounded = () => ({ signal: AbortSignal.timeout(30_000) });
  const done = await client.runs.wait({ entry: "support", input: "js delete me" }, bounded());
  assert.equal(done.status, "succeeded", serveLog);
  const other = await client.runs.wait({ entry: "support", input: "js other" }, bounded());
  const keptThread = await client.threads.create({ name: "js kept", metadata: { keep: true } });
  const kept = await client.runs.wait({ entry: "support", input: "js kept" }, { threadId: keptThread.id, ...bounded() });

  const first = await client.runs.delete(done.id, { idempotencyKey: "js-delete-1" });
  assert.deepEqual({ ...first, receiptId: undefined }, { deleted: done.id, receiptId: undefined });
  assert.equal(typeof first.receiptId, "string", "the deletion names its write receipt");
  await assert.rejects(client.runs.get(done.id), (error) => error.status === 404);
  assert.deepEqual(await client.runs.delete(done.id, { idempotencyKey: "js-delete-1" }), first,
    "the same key replays the first answer");
  await assert.rejects(client.runs.delete(other.id, { idempotencyKey: "js-delete-1" }), (error) => error.status === 422);
  assert.equal((await client.runs.get(other.id)).id, other.id, "a refused key deletes nothing");

  await assert.rejects(client.runs.delete("run_missing_js"), (error) => error.status === 404);
  await assert.rejects(client.runs.delete(kept.id), (error) => error.status === 403,
    "the run-delete decision's refusal reaches the caller with the status it chose");
  assert.equal((await client.runs.get(kept.id)).id, kept.id, "a refused run is unchanged");
  await assert.rejects(client.runs.delete(""), (error) => error.code === "invalid_request");

  // LangGraph's two-argument form, runs.delete(threadId, runId): the client checks the run is on that thread, then sends the
  // delete, so the run-delete decision still refuses a kept run, and a run on another thread is refused before any delete.
  await assert.rejects(client.runs.delete(keptThread.id, kept.id), (error) => error.status === 403 && error.message.includes("This run is kept."),
    "the two-argument form reaches the same run-delete decision");
  assert.equal((await client.runs.get(kept.id)).id, kept.id, "a refused run is unchanged");
  await assert.rejects(client.runs.delete(keptThread.id, other.id), (error) => error.status === 404 && error.code === "run_not_found",
    "a run that is not on the named thread is not deleted");
  assert.equal((await client.runs.get(other.id)).id, other.id, "the run on another thread is unchanged");
  const pairThread = await client.threads.create({ name: "js two-argument delete" });
  const paired = await client.runs.wait({ entry: "support", input: "js delete on a thread" }, { threadId: pairThread.id, ...bounded() });
  assert.equal(paired.status, "succeeded", serveLog);
  const pairDeleted = await client.runs.delete(pairThread.id, paired.id, bounded());
  assert.equal(pairDeleted.deleted, paired.id, "the two-argument form deletes the run");
  await assert.rejects(client.runs.get(paired.id), (error) => error.status === 404);
});

test("the Python client deletes runs against the same server and the same decisions", { timeout: 120_000 }, () => {
  const program = `
import json, os, sys
sys.path.insert(0, os.environ["OMEGA_PY_CLIENT"])
from omega_client import connect, RemoteAgentError
client = connect(os.environ["OMEGA_URL"], os.environ["OMEGA_TOKEN"])
done = client.runs.wait({"entry": "support", "input": "py delete me"})
other = client.runs.wait({"entry": "support", "input": "py other"})
kept_thread = client.threads.create({"name": "py kept", "metadata": {"keep": True}})
kept = client.runs.wait({"entry": "support", "input": "py kept"}, thread_id=kept_thread["id"])
def status_of(call):
    try:
        call()
        return "ok"
    except RemoteAgentError as error:
        return error.status
first = client.runs.delete(done["id"], idempotency_key="py-delete-1")
again = client.runs.delete(done["id"], idempotency_key="py-delete-1")
try:
    client.runs.delete("")
    empty = "accepted"
except RemoteAgentError as error:
    empty = error.code
print(json.dumps({"done": done["id"], "other": other["id"], "kept": kept["id"], "status": done["status"],
                  "first": first, "again": again,
                  "gone": status_of(lambda: client.runs.get(done["id"])),
                  "reused_key": status_of(lambda: client.runs.delete(other["id"], idempotency_key="py-delete-1")),
                  "other_after": status_of(lambda: client.runs.get(other["id"])),
                  "missing": status_of(lambda: client.runs.delete("run_missing_py")),
                  "kept_delete": status_of(lambda: client.runs.delete(kept["id"])),
                  "kept_after": status_of(lambda: client.runs.get(kept["id"])),
                  "empty": empty}))
`;
  const run = spawnSync("python3", ["-I", "-c", program], {
    encoding: "utf8", timeout: 60_000,
    env: { PATH: process.env.PATH ?? "/usr/bin:/bin", OMEGA_PY_CLIENT: PYTHON_CLIENT, OMEGA_URL: url, OMEGA_TOKEN: TOKEN }
  });
  assert.equal(run.status, 0, `exit ${run.status}\nstdout:\n${run.stdout}\nstderr:\n${run.stderr}\nserver:\n${serveLog}`);
  const out = JSON.parse(run.stdout.trim().split("\n").at(-1));
  assert.equal(out.status, "succeeded");
  assert.equal(out.first.deleted, out.done);
  assert.equal(typeof out.first.receiptId, "string", "the deletion names its write receipt");
  assert.deepEqual(out.first, { deleted: out.done, receiptId: out.first.receiptId });
  assert.deepEqual(out.again, out.first, "the same key replays the first answer");
  assert.equal(out.gone, 404);
  assert.equal(out.reused_key, 422);
  assert.equal(out.other_after, "ok", "a refused key deletes nothing");
  assert.equal(out.missing, 404);
  assert.equal(out.kept_delete, 403, "the run-delete decision's refusal reaches the caller with the status it chose");
  assert.equal(out.kept_after, "ok", "a refused run is unchanged");
  assert.equal(out.empty, "invalid_request");
});
