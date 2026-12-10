// `threads.updateState` with LangGraph's checkpoint selector through both clients against a real `omega serve` on
// 127.0.0.1. The project is the Studio fixture's keyless `wait-answer` workflow (input -> plan, a wait node -> final):
// a run waits at `plan`, and a state write at one of its checkpoints starts a new paused run. An auth module logs every
// operation the server is asked for, so the log shows a refused selector sent nothing. No API key, no model call.
// Needs a built checkout (pnpm install && pnpm build) and python3.
// Run: node --test packages/sdk/examples/update-state-checkpoint.test.mjs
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
  name: "update-state-checkpoint",
  entries: [
    { id: "wait-answer", kind: "workflow", module: "./entries/wait-answer.ts", export: "workflow", label: "Wait for an answer" },
    { id: "subgraph-answer", kind: "workflow", module: "./entries/subgraph-answer.ts", export: "workflow", label: "Subgraph that waits" }
  ],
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
// A parent whose subgraph `mid` waits for an answer: its parent checkpoints record the child's checkpoints, so a state
// write can name the subgraph (checkpointNs "mid") and land on its newest writable checkpoint.
const SUBGRAPH_ENTRY = `
import { createOmega, defineWorkflow, InMemoryTraceSink, inputStep, outputStep, subworkflowStep, waitStep } from "@omega/core";
const child = defineWorkflow({ id: "child", name: "Child", steps: [inputStep("input"), waitStep("ask", { label: "Ask", resumeKey: "answer", reason: "Which?" }), outputStep("done")] });
export const workflow = defineWorkflow({ id: "subgraph-answer", name: "Subgraph that waits", steps: [inputStep("input"), subworkflowStep("mid", child), outputStep("final")] });
export const app = createOmega({ trace: new InMemoryTraceSink() });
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

/** The operations the server logged after `mark`, once its output has been read. */
async function operationsSince(mark) {
  await sleep(300);
  return serveLog.slice(mark).split("\n").filter((line) => line.startsWith("operation ")).map((line) => line.slice("operation ".length));
}

before(async () => {
  root = mkdtempSync(join(tmpdir(), "omega-update-state-"));
  // Inside the checkout so the copied entry resolves @omega/core from the workspace.
  const scratch = join(REPO, ".omega");
  mkdirSync(scratch, { recursive: true });
  project = mkdtempSync(join(scratch, "update-state-project-"));
  mkdirSync(join(project, "entries"));
  cpSync(SOURCE_ENTRY, join(project, "entries/wait-answer.ts"));
  writeFileSync(join(project, "entries/subgraph-answer.ts"), SUBGRAPH_ENTRY);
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
from omega_client import connect, RemoteAgentError
client = connect(os.environ["OMEGA_URL"], os.environ["OMEGA_TOKEN"], timeout=30)
`;


// An empty selector, an unknown key and an empty namespace with no id are refused before any request; a named namespace is sent.
const SELECTORS_REFUSED = [{ checkpoint: { checkpoint_ns: "" } }, { checkpoint: {} }, { checkpoint: { checkpoint_id: "x", other: 1 } }];

test("the JavaScript client writes thread state at a checkpoint named the LangGraph way", { timeout: 120_000 }, async () => {
  let sent = 0;
  const client = connect(url, { token: TOKEN, fetch: (input, init) => { sent += 1; return fetch(input, init); } });
  const signal = () => AbortSignal.timeout(TIMEOUT_MS);
  const thread = await client.threads.create({ entryId: "wait-answer", name: "js update-state" });
  const first = await client.runs.wait({ input: { ticket: "js-1" } }, { threadId: thread.id, signal: signal() });
  assert.equal(first.status, "waiting", serveLog);
  const checkpoints = (await client.runs.checkpoints(first.id)).items;
  assert.ok(checkpoints.length > 0, "the waiting run has a checkpoint");
  // A write needs a checkpoint after a finished step: the one the waiting step stopped at is refused by the server.
  const finished = checkpoints.find((item) => item.checkpoint.phase !== "waiting");
  assert.ok(finished, `a finished-step checkpoint: ${checkpoints.map((item) => item.checkpoint.phase)}`);
  const checkpointId = finished.checkpoint.id;
  assert.equal(typeof checkpointId, "string", JSON.stringify(checkpoints[0]));

  for (const options of [...SELECTORS_REFUSED, { checkpointId: "other", checkpoint: { checkpoint_id: checkpointId } }]) {
    const mark = serveLog.length, before = sent;
    await assert.rejects(client.threads.updateState(thread.id, { ticket: "edited" }, { ...options, asNode: "input", signal: signal() }), (error) => error.code === "invalid_request");
    assert.equal(sent, before, "a refused selector sends no request");
    assert.deepEqual(await operationsSince(mark), [], "the server was asked for nothing");
  }

  const written = await client.threads.updateState(thread.id, { ticket: "edited" }, {
    checkpoint: { checkpoint_id: checkpointId, checkpoint_ns: "" }, asNode: "input", signal: signal()
  });
  assert.equal(written.plan.checkpointId, checkpointId, `the write is made at the named checkpoint: ${serveLog}`);
  assert.equal(written.run.status, "paused");
  assert.notEqual(written.run.id, first.id, "a new paused run holds the written state");

  // A checkpoint the thread's newest run does not have is the server's refusal, not a local one.
  await assert.rejects(client.threads.updateState(thread.id, { ticket: "edited" }, { checkpoint: { checkpoint_id: "no-such-checkpoint" }, asNode: "input", signal: signal() }),
    (error) => error.status === 404 || error.status === 422 || error.status === 409, "the server refuses an unknown checkpoint");
});

test("the Python client writes thread state at a checkpoint named the LangGraph way", { timeout: 180_000 }, async () => {
  const started = await python(`${PY_PRELUDE}
thread = client.threads.create({"entryId": "wait-answer", "name": "py update-state"})
run = client.runs.wait({"input": {"ticket": "py-1"}}, thread_id=thread["id"])
page = client.runs.checkpoints(run["id"])
first = next(item for item in page["items"] if item["checkpoint"]["phase"] != "waiting")
print(json.dumps({"thread": thread["id"], "run": run["id"], "status": run["status"], "checkpoint": first["checkpoint"]["id"]}))
`);
  assert.equal(started.status, "waiting", serveLog);
  assert.equal(typeof started.checkpoint, "string");

  const mark = serveLog.length;
  const refused = await python(`${PY_PRELUDE}
out = []
for options in ({"checkpoint": {"checkpoint_ns": ""}}, {"checkpoint": {}}, {"checkpoint": {"checkpoint_id": "x", "other": 1}},
                {"checkpoint_id": "other", "checkpoint": {"checkpoint_id": os.environ["CHECKPOINT"]}}):
    try:
        client.threads.update_state(os.environ["THREAD"], {"ticket": "edited"}, as_node="input", **options)
        out.append("accepted")
    except ValueError:
        out.append("ValueError")
print(json.dumps(out))
`, { THREAD: started.thread, CHECKPOINT: started.checkpoint });
  assert.deepEqual(refused, Array(4).fill("ValueError"));
  assert.deepEqual(await operationsSince(mark), [], "the server was asked for nothing");

  const written = await python(`${PY_PRELUDE}
result = client.threads.update_state(os.environ["THREAD"], {"ticket": "edited"}, as_node="input",
                                     checkpoint={"checkpoint_id": os.environ["CHECKPOINT"], "checkpoint_ns": ""})
try:
    client.threads.update_state(os.environ["THREAD"], {"ticket": "edited"}, as_node="input", checkpoint={"checkpoint_id": "no-such-checkpoint"})
    unknown = "accepted"
except RemoteAgentError as error:
    unknown = error.status
print(json.dumps({"run": result["run"]["id"], "status": result["run"]["status"], "checkpoint": result["plan"]["checkpointId"], "unknown": unknown}))
`, { THREAD: started.thread, CHECKPOINT: started.checkpoint });
  assert.equal(written.checkpoint, started.checkpoint, `the write is made at the named checkpoint: ${serveLog}`);
  assert.equal(written.status, "paused");
  assert.notEqual(written.run, started.run);
  assert.ok([404, 409, 422].includes(written.unknown), `the server refuses an unknown checkpoint: ${written.unknown}`);
});

test("a state write with a subgraph namespace and no checkpoint id is sent and applied by both clients", { timeout: 180_000 }, async () => {
  const client = connect(url, { token: TOKEN });
  const signal = () => AbortSignal.timeout(TIMEOUT_MS);
  const thread = await client.threads.create({ entryId: "subgraph-answer", name: "js subgraph write" });
  const first = await client.runs.wait({ input: { topic: "go" } }, { threadId: thread.id, signal: signal() });
  assert.equal(first.status, "waiting", serveLog);
  const written = await client.threads.updateState(thread.id, { note: "edited" }, { checkpointNs: "mid", asNode: "input", signal: signal() });
  assert.equal(written.run.status, "paused", `the write lands in the subgraph: ${serveLog}`);
  assert.deepEqual(written.plan.editedNodeIds, ["mid/input"]);
  // A namespace the thread did not record is the server's 404, not a local refusal.
  await assert.rejects(client.threads.updateState(thread.id, { note: "edited" }, { checkpointNs: "nowhere", asNode: "input", signal: signal() }),
    (error) => error.status === 404 && error.code === "checkpoint_not_found");

  const python_ = await python(`${PY_PRELUDE}
thread = client.threads.create({"entryId": "subgraph-answer", "name": "py subgraph write"})
run = client.runs.wait({"input": {"topic": "go"}}, thread_id=thread["id"])
result = client.threads.update_state(thread["id"], {"note": "edited"}, as_node="input", checkpoint={"checkpoint_ns": "mid"})
try:
    client.threads.update_state(thread["id"], {"note": "edited"}, as_node="input", checkpoint={"checkpoint_ns": "nowhere"})
    unknown = "accepted"
except RemoteAgentError as error:
    unknown = [error.status, error.code]
print(json.dumps({"status": run["status"], "written": result["run"]["status"], "edited": result["plan"]["editedNodeIds"], "unknown": unknown}))
`);
  assert.deepEqual(python_, { status: "waiting", written: "paused", edited: ["mid/input"], unknown: [404, "checkpoint_not_found"] });
});
