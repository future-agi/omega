// Caller-chosen thread ids through both clients against a real `omega serve` of a copy of the keyless support-bot
// project on 127.0.0.1, with an auth module that stamps an owner on create and scopes reads to that owner. No API key,
// no model call. Needs a built checkout (pnpm install && pnpm build) and python3.
// Run: node --test packages/sdk/examples/thread-create-id.test.mjs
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

// Admits any bearer caller as one user. A create is stamped with owner = that user; reading a thread is allowed only
// within that owner's scope, and refused for a thread the caller does not own or one whose metadata says locked: true.
const AUTH_MODULE = `
export const authenticate = ({ headers }) =>
  typeof headers.authorization === "string" && headers.authorization.startsWith("Bearer ") ? { kind: "user", id: "e2e-user" } : null;
export const auth = {
  authenticate,
  auth: { "*": (request) => {
    const user = request.principal.id;
    if (request.operationId === "createThread") return { allow: true, metadata: { owner: user } };
    if (request.operationId === "getThread") {
      const context = request.resourceContext;
      const owned = context !== undefined && context !== null && context.state === "found" &&
        Object.hasOwn(context.metadata, "owner") && context.metadata.owner === user &&
        !(Object.hasOwn(context.metadata, "locked") && context.metadata.locked === true);
      return owned ? { allow: true, filter: { owner: user } } : { allow: false, status: 404, reason: "Not yours." };
    }
    if (request.operationId === "listThreads") return { allow: true, filter: { owner: user } };
    return { allow: true };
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
  root = mkdtempSync(join(tmpdir(), "omega-thread-create-id-"));
  // Inside the checkout so the copied agent resolves @omega/core from the workspace.
  const scratch = join(REPO, ".omega");
  mkdirSync(scratch, { recursive: true });
  project = mkdtempSync(join(scratch, "thread-create-id-project-"));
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

test("the JavaScript client creates a chosen id once, reuses it with do_nothing, and does not re-create it", { timeout: 120_000 }, async () => {
  // A pass-through fetch records each response status; the client still parses every body itself.
  const statuses = [], bodies = [];
  const client = connect(url, { token: TOKEN, fetch: async (input, init) => {
    const response = await fetch(input, init);
    statuses.push(response.status);
    bodies.push(await response.clone().text());
    return response;
  } });
  const created = await client.threads.create({ threadId: "js-chosen", name: "js chosen" });
  assert.equal(created.id, "js-chosen", serveLog);
  assert.equal(statuses.at(-1), 201, "a new chosen id is created with 201");
  assert.equal(created.metadata.owner, "e2e-user", "the create was stamped with its owner");

  await assert.rejects(client.threads.create({ threadId: "js-chosen" }),
    (error) => error.status === 409 && error.code === "thread_exists", "raise is the default");
  await assert.rejects(client.threads.create({ threadId: "js-chosen", ifExists: "raise" }),
    (error) => error.status === 409 && error.code === "thread_exists");
  const reused = await client.threads.create({ threadId: "js-chosen", ifExists: "do_nothing", name: "ignored" });
  assert.equal(reused.id, "js-chosen");
  assert.equal(reused.name, "js chosen", "do_nothing returns the existing thread unchanged");
  assert.equal(statuses.at(-1), 200, "an existing thread is returned with 200");

  // An existing id the caller may not read: do_nothing answers exactly like raise, without the thread.
  await client.threads.create({ threadId: "js-locked", name: "js locked", metadata: { locked: true } });
  let raised, hidden;
  await assert.rejects(client.threads.create({ threadId: "js-locked" }), (error) => { raised = error; return error.status === 409; });
  const raisedBody = bodies.at(-1);
  await assert.rejects(client.threads.create({ threadId: "js-locked", ifExists: "do_nothing" }),
    (error) => { hidden = error; return error.status === 409 && error.code === "thread_exists"; });
  // The whole wire body is the raise body: same message, no thread, nothing about the locked thread.
  assert.equal(bodies.at(-1), raisedBody);
  assert.doesNotMatch(bodies.at(-1), /js locked|"thread"/);
  assert.equal(hidden.message, raised.message);

  await client.threads.delete("js-chosen");
  await assert.rejects(client.threads.create({ threadId: "js-chosen", ifExists: "do_nothing" }),
    (error) => error.status === 409 && error.code === "thread_exists", "a deleted id is not handed out again");
  await assert.rejects(client.threads.create({ threadId: "-bad" }), (error) => error.code === "invalid_request");
  await assert.rejects(client.threads.create({ ifExists: "do_nothing" }), (error) => error.code === "invalid_request");
  assert.equal((await client.threads.create({})).id.length > 0, true, "generated ids are unaffected");
});

test("the Python client does the same against the same server", { timeout: 120_000 }, () => {
  const program = `
import json, os, sys
sys.path.insert(0, os.environ["OMEGA_PY_CLIENT"])
from omega_client import connect, RemoteAgentError
client = connect(os.environ["OMEGA_URL"], os.environ["OMEGA_TOKEN"])
def outcome(call):
    try:
        value = call()
        return {"ok": True, "id": value.get("id"), "name": value.get("name"), "owner": (value.get("metadata") or {}).get("owner")}
    except RemoteAgentError as error:
        return {"ok": False, "status": error.status, "code": error.code, "message": str(error), "details": getattr(error, "details", None)}
    except ValueError:
        return {"ok": False, "local": "ValueError"}
created = outcome(lambda: client.threads.create({"name": "py chosen"}, thread_id="py-chosen"))
client.threads.create({"name": "py locked", "metadata": {"locked": True}}, thread_id="py-locked")
locked_raise = outcome(lambda: client.threads.create(thread_id="py-locked"))
locked_reuse = outcome(lambda: client.threads.create(thread_id="py-locked", if_exists="do_nothing"))
again = outcome(lambda: client.threads.create(thread_id="py-chosen"))
reused = outcome(lambda: client.threads.create({"name": "ignored"}, thread_id="py-chosen", if_exists="do_nothing"))
client.threads.delete("py-chosen")
after_delete = outcome(lambda: client.threads.create(thread_id="py-chosen", if_exists="do_nothing"))
bad = outcome(lambda: client.threads.create(thread_id="-bad"))
generated = outcome(lambda: client.threads.create())
print(json.dumps({"created": created, "again": again, "reused": reused, "after_delete": after_delete, "bad": bad, "generated": generated,
                  "locked_raise": locked_raise, "locked_reuse": locked_reuse}))
`;
  const run = spawnSync("python3", ["-I", "-c", program], {
    encoding: "utf8", timeout: 60_000,
    env: { PATH: process.env.PATH ?? "/usr/bin:/bin", OMEGA_PY_CLIENT: PYTHON_CLIENT, OMEGA_URL: url, OMEGA_TOKEN: TOKEN }
  });
  assert.equal(run.status, 0, `exit ${run.status}\nstdout:\n${run.stdout}\nstderr:\n${run.stderr}\nserver:\n${serveLog}`);
  const out = JSON.parse(run.stdout.trim().split("\n").at(-1));
  assert.deepEqual(out.created, { ok: true, id: "py-chosen", name: "py chosen", owner: "e2e-user" });
  assert.deepEqual([out.again.ok, out.again.status, out.again.code], [false, 409, "thread_exists"]);
  assert.deepEqual(out.reused, { ok: true, id: "py-chosen", name: "py chosen", owner: "e2e-user" });
  assert.deepEqual([out.after_delete.ok, out.after_delete.status, out.after_delete.code], [false, 409, "thread_exists"]);
  assert.equal(out.bad.ok, false);
  assert.equal(out.generated.ok, true);
  assert.deepEqual([out.locked_reuse.ok, out.locked_reuse.status, out.locked_reuse.code], [false, 409, "thread_exists"], "a caller who may not read it gets no view");
  assert.doesNotMatch(JSON.stringify(out.locked_reuse), /py locked/);
  assert.deepEqual(out.locked_reuse, out.locked_raise);
});
