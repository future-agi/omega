// A checkpoint the thread does not have, through both clients against a real `omega serve` on 127.0.0.1: reading the
// thread state at it and writing state at it answer the same status and code (404 checkpoint_not_found), with and
// without a namespace. The project is the Studio fixture's keyless `wait-answer` workflow. No API key, no model call.
// Needs a built checkout (pnpm install && pnpm build) and python3.
// Run: node --test packages/sdk/examples/unknown-checkpoint.test.mjs
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { once } from "node:events";
import { cpSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { connect } from "../dist/index.js";

const REPO = fileURLToPath(new URL("../../../", import.meta.url));
const CLI = join(REPO, "packages/cli/dist/index.js");
const SOURCE_ENTRY = join(REPO, "packages/studio/fixtures/studio-fixture/entries/wait-answer.ts");
const PYTHON_CLIENT = join(REPO, "sdks/python/omega_client/src");
const TOKEN = randomBytes(32).toString("base64url");
const DIGEST = createHash("sha256").update(TOKEN).digest("hex");
const MANIFEST = {
  name: "unknown-checkpoint",
  entries: [{ id: "wait-answer", kind: "workflow", module: "./entries/wait-answer.ts", export: "workflow", label: "Wait for an answer" }],
  auth: { path: "./auth.mjs:auth" }
};
// Admits any bearer caller as one user and allows everything; it writes one log line per operation asked for.
const AUTH_MODULE = `
export const authenticate = ({ headers }) =>
  typeof headers.authorization === "string" && headers.authorization.startsWith("Bearer ") ? { kind: "user", id: "e2e-user" } : null;
export const auth = {
  authenticate,
  auth: { "*": (request) => { process.stdout.write("operation " + request.operationId + "\\n"); return { allow: true }; } }
};
`;
const TIMEOUT_MS = 30_000;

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
  root = mkdtempSync(join(tmpdir(), "omega-unknown-checkpoint-"));
  // Inside the checkout so the copied entry resolves @omega/core from the workspace.
  const scratch = join(REPO, ".omega");
  mkdirSync(scratch, { recursive: true });
  project = mkdtempSync(join(scratch, "unknown-checkpoint-project-"));
  mkdirSync(join(project, "entries"));
  cpSync(SOURCE_ENTRY, join(project, "entries/wait-answer.ts"));
  writeFileSync(join(project, "omega.studio.json"), JSON.stringify(MANIFEST, null, 2));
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

/** Runs a Python program with the checkout's client; it prints one JSON line. Bounded by a timeout. */
async function python(program, extraEnv = {}) {
  const child = spawn("python3", ["-I", "-c", program], {
    env: { PATH: process.env.PATH ?? "/usr/bin:/bin", OMEGA_PY_CLIENT: PYTHON_CLIENT, OMEGA_URL: url, OMEGA_TOKEN: TOKEN, ...extraEnv },
    stdio: ["ignore", "pipe", "pipe"]
  });
  let stdout = "", stderr = "";
  child.stdout.setEncoding("utf8").on("data", (chunk) => { stdout += chunk; });
  child.stderr.setEncoding("utf8").on("data", (chunk) => { stderr += chunk; });
  const kill = setTimeout(() => child.kill("SIGKILL"), 60_000);
  const [code] = await once(child, "exit");
  clearTimeout(kill);
  assert.equal(code, 0, `exit ${code}\nstdout:\n${stdout}\nstderr:\n${stderr}\nserver:\n${serveLog}`);
  return JSON.parse(stdout.trim().split("\n").at(-1));
}

const PY_PRELUDE = `
import json, os, sys
sys.path.insert(0, os.environ["OMEGA_PY_CLIENT"])
from omega_client import connect, NotFoundError, RemoteAgentError
client = connect(os.environ["OMEGA_URL"], os.environ["OMEGA_TOKEN"], timeout=30)
`;


const UNKNOWN = "no-such-checkpoint";

test("the JavaScript client gets the same not-found error for an unknown checkpoint on a state read and a state write", { timeout: 120_000 }, async () => {
  const client = connect(url, { token: TOKEN });
  const signal = () => AbortSignal.timeout(TIMEOUT_MS);
  const thread = await client.threads.create({ entryId: "wait-answer", name: "js unknown checkpoint" });
  const first = await client.runs.wait({ input: { ticket: "js-1" } }, { threadId: thread.id, signal: signal() });
  assert.equal(first.status, "waiting", serveLog);
  const refusal = async (work) => {
    try { await work; } catch (error) { return error; }
    assert.fail("expected a refusal");
  };
  const read = await refusal(client.threads.getState(thread.id, { checkpointId: UNKNOWN, signal: signal() }));
  const write = await refusal(client.threads.updateState(thread.id, { ticket: "edited" }, { checkpointId: UNKNOWN, asNode: "input", signal: signal() }));
  const writeInNamespace = await refusal(client.threads.updateState(thread.id, { ticket: "edited" },
    { checkpoint: { checkpoint_id: UNKNOWN, checkpoint_ns: "plan" }, asNode: "input", signal: signal() }));
  for (const error of [read, write, writeInNamespace]) {
    assert.equal(error.constructor, read.constructor, "the same error class");
    assert.equal(error.name, "RemoteAgentError");
    assert.deepEqual([error.status, error.code], [404, "checkpoint_not_found"], `${error.message}\n${serveLog}`);
  }
  assert.equal((await client.threads.get(thread.id)).runCount, 1, "nothing was written");
});

test("the Python client gets the same not-found error for an unknown checkpoint on a state read and a state write", { timeout: 180_000 }, async () => {
  const result = await python(`${PY_PRELUDE}
thread = client.threads.create({"entryId": "wait-answer", "name": "py unknown checkpoint"})
run = client.runs.wait({"input": {"ticket": "py-1"}}, thread_id=thread["id"])
def refusal(work):
    try:
        work()
    except RemoteAgentError as error:
        return {"class": type(error).__name__, "notFound": isinstance(error, NotFoundError), "status": error.status, "code": error.code}
    return "accepted"
out = {
    "status": run["status"],
    "read": refusal(lambda: client.threads.get_state(thread["id"], checkpoint_id="${UNKNOWN}")),
    "write": refusal(lambda: client.threads.update_state(thread["id"], {"ticket": "edited"}, as_node="input", checkpoint_id="${UNKNOWN}")),
    "writeInNamespace": refusal(lambda: client.threads.update_state(thread["id"], {"ticket": "edited"}, as_node="input",
                                                                    checkpoint={"checkpoint_id": "${UNKNOWN}", "checkpoint_ns": "plan"})),
    "runs": client.threads.get(thread["id"])["runCount"],
}
print(json.dumps(out))
`);
  assert.equal(result.status, "waiting", serveLog);
  // The client raises the HTTP-status subclass for a 404 (NotFoundError, a RemoteAgentError: the refusal() above catches it as one).
  const expected = { class: "NotFoundError", notFound: true, status: 404, code: "checkpoint_not_found" };
  assert.deepEqual(result.read, expected, serveLog);
  assert.deepEqual(result.write, expected, serveLog);
  assert.deepEqual(result.writeInNamespace, expected, serveLog);
  assert.equal(result.runs, 1, "nothing was written");
});
