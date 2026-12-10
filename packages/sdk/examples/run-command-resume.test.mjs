// LangGraph's `command: { resume, update, goto }` through both clients against a real `omega serve` on 127.0.0.1. The project is
// the Studio fixture's keyless `wait-answer` workflow (input -> plan, a wait node -> final), copied into the checkout's
// .omega directory: a run waits at `plan` until it is answered, and the answer is the plan node's output. No example
// project under examples/docs pauses by itself, and a breakpoint pause takes only `continue`, which carries no value.
// An auth module logs every operation the server is asked for, so the log shows a refused command sent nothing.
// No API key, no model call. Needs a built checkout (pnpm install && pnpm build) and python3.
// Run: node --test packages/sdk/examples/run-command-resume.test.mjs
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
  name: "run-command-resume",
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

/** The operations the server logged after `mark`, once its output has been read. */
async function operationsSince(mark) {
  await sleep(300);
  return serveLog.slice(mark).split("\n").filter((line) => line.startsWith("operation ")).map((line) => line.slice("operation ".length));
}

before(async () => {
  root = mkdtempSync(join(tmpdir(), "omega-run-command-"));
  // Inside the checkout so the copied entry resolves @omega/core from the workspace.
  const scratch = join(REPO, ".omega");
  mkdirSync(scratch, { recursive: true });
  project = mkdtempSync(join(scratch, "run-command-project-"));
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

const ANSWER = { plan: "pro", seats: 3, note: "js" };

test("the JavaScript client resumes a waiting thread with command.resume", { timeout: 120_000 }, async () => {
  let sent = 0;
  const client = connect(url, { token: TOKEN, fetch: (input, init) => { sent += 1; return fetch(input, init); } });
  const signal = () => AbortSignal.timeout(TIMEOUT_MS);
  const thread = await client.threads.create({ entryId: "wait-answer", name: "js resume" });
  const first = await client.runs.wait({ input: { ticket: "js-1" } }, { threadId: thread.id, signal: signal() });
  assert.equal(first.status, "waiting", serveLog);

  for (const command of [{ goto: [] }, { resume: ANSWER, goto: { node: "final" } }, { resume: null, update: { ticket: "x" } }]) {
    const mark = serveLog.length, before = sent;
    await assert.rejects(client.runs.wait({ command }, { threadId: thread.id, signal: signal() }), (error) => error.code === "invalid_request");
    assert.equal(sent, before, "a command the client refuses sends no request");
    assert.deepEqual(await operationsSince(mark), [], "the server was asked for nothing");
  }
  // A native workflow takes a goto, checked against its graph before anything is decided: a goto to a node the workflow
  // does not have is refused with a 409 naming the node, alone or beside the answer.
  for (const command of [{ goto: "nowhere" }, { resume: ANSWER, goto: ["nowhere"] }]) {
    const mark = serveLog.length;
    await assert.rejects(client.runs.wait({ command }, { threadId: thread.id, signal: signal() }), (error) =>
      error.status === 409 && error.code === "invalid_run" && error.details?.field === "command.goto" && error.details?.nodeId === "nowhere" &&
        error.message.includes('command.goto names "nowhere", a node this workflow does not have'));
    // The front authorizes the command as the resume it is, and its goto as a state write, before Studio refuses it.
    assert.deepEqual(await operationsSince(mark), ["createThreadRun", "resumeRun", "updateThreadState"], "one run request, refused");
  }
  {
    // An update without the interrupt's answer (and without a goto) is refused with a 400 naming the entry kind.
    const mark = serveLog.length;
    await assert.rejects(client.runs.wait({ command: { update: { ticket: "x" } } }, { threadId: thread.id, signal: signal() }), (error) =>
      error.status === 400 && error.code === "invalid_run" && error.details?.field === "command.resume" && error.details?.entryKind === "workflow" &&
        error.message.includes("workflow entry") && error.message.includes("command.goto goes with it or runs alone"));
    // The front authorizes the command as the resume it is, and its update as a state write, before Studio refuses it.
    assert.deepEqual(await operationsSince(mark), ["createThreadRun", "resumeRun", "updateThreadState"], "one run request, refused");
  }
  assert.equal((await client.interrupts.list({ threadId: thread.id })).interrupts.length, 1, "the run still waits");

  const mark = serveLog.length;
  const resumed = await client.runs.wait({ command: { resume: ANSWER } }, { threadId: thread.id, signal: signal() });
  assert.equal(resumed.id, first.id, "the waiting run carries on");
  assert.equal(resumed.status, "succeeded", serveLog);
  assert.deepEqual(resumed.output?.value, ANSWER, "the plan node's output is the resume value");
  const operations = await operationsSince(mark);
  assert.ok(operations.includes("listInterrupts") && operations.includes("resolveInterrupt"), operations.join(","));
  assert.ok(!operations.some((operation) => /^create.*Run/.test(operation)), `no run was started: ${operations.join(",")}`);

  await assert.rejects(client.runs.create({ command: { resume: 1 } }, { threadId: thread.id, signal: signal() }), (error) =>
    error.code === "no_waiting_interrupt" && error.message.includes("this thread has no waiting interrupt to resume"));

  // resume with update: one decision that writes the input node's output and answers the wait, in a new run on the thread.
  const edited = await client.threads.create({ entryId: "wait-answer", name: "js update" });
  const parked = await client.runs.wait({ input: { ticket: "js-3" } }, { threadId: edited.id, signal: signal() });
  assert.equal(parked.status, "waiting");
  const updateMark = serveLog.length;
  const carried = await client.runs.wait({ command: { resume: ANSWER, update: { ticket: "js-3-edited" } } },
    { threadId: edited.id, idempotencyKey: `update-${edited.id}`, signal: signal() });
  assert.notEqual(carried.id, parked.id, "the update carries on in a new run");
  assert.equal(carried.status, "succeeded", serveLog);
  assert.deepEqual(carried.output?.value, ANSWER);
  assert.deepEqual(await operationsSince(updateMark), ["createThreadRun", "resumeRun", "updateThreadState"],
    "one run request carried the command, authorized as a resume with a state write");
  const { values } = (await client.threads.getState(edited.id)).state;
  assert.deepEqual(values.nodes.input, { ticket: "js-3-edited" }, "the update was written as the input node's output");
  assert.deepEqual(values.nodes.plan.input, { ticket: "js-3-edited" }, "and the wait carried on from it");
  assert.equal((await client.runs.get(parked.id)).status, "cancelled", "the waiting run was superseded");
  // The same key answers with the same run, and decides nothing again.
  const again = await client.runs.wait({ command: { resume: ANSWER, update: { ticket: "js-3-edited" } } },
    { threadId: edited.id, idempotencyKey: `update-${edited.id}`, signal: signal() });
  assert.equal(again.id, carried.id);

  // The stream form: a second thread waits, and command.resume streams the resumed run to its end.
  const other = await client.threads.create({ entryId: "wait-answer", name: "js stream" });
  const waiting = await client.runs.wait({ input: { ticket: "js-2" } }, { threadId: other.id, signal: signal() });
  assert.equal(waiting.status, "waiting");
  const stream = await client.runs.stream({ command: { resume: { plan: "team", seats: 9 } } }, { threadId: other.id, signal: signal() });
  assert.equal(stream.run.id, waiting.id);
  let end;
  for await (const frame of stream) if (frame.event === "studio.end") end = frame.data;
  assert.equal(end?.status, "succeeded", serveLog);
  assert.deepEqual((await client.runs.get(waiting.id)).output?.value, { plan: "team", seats: 9 });

  // goto to a node the workflow has, on a third waiting thread: alone, it runs its target and the run waits at the same
  // interrupt again; beside the answer, it runs with the resumed step, the run ends and nothing waits any more.
  const jumping = await client.threads.create({ entryId: "wait-answer", name: "js goto" });
  const paused = await client.runs.wait({ input: { ticket: "js-4" } }, { threadId: jumping.id, signal: signal() });
  assert.equal(paused.status, "waiting");
  const gotoMark = serveLog.length;
  const jumped = await client.runs.wait({ command: { goto: "final" } }, { threadId: jumping.id, signal: signal() });
  assert.equal(jumped.status, "waiting", `a goto without an answer waits at the same interrupt again\n${serveLog}`);
  const gotoOperations = await operationsSince(gotoMark);
  assert.deepEqual(gotoOperations, ["createThreadRun", "resumeRun", "updateThreadState"],
    "one thread run request carried the goto, authorized as a resume with a state write");
  const answered = await client.runs.wait({ command: { resume: ANSWER, goto: ["final"] } }, { threadId: jumping.id, signal: signal() });
  assert.equal(answered.status, "succeeded", serveLog);
  await assert.rejects(client.runs.create({ command: { resume: 1 } }, { threadId: jumping.id, signal: signal() }), (error) =>
    error.code === "no_waiting_interrupt", "the answer with a goto left nothing waiting");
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

test("the Python client resumes a waiting thread with command resume against the same server", { timeout: 180_000 }, async () => {
  const started = await python(`${PY_PRELUDE}
thread = client.threads.create({"entryId": "wait-answer", "name": "py resume"})
run = client.runs.wait({"input": {"ticket": "py-1"}}, thread_id=thread["id"])
print(json.dumps({"thread": thread["id"], "run": run["id"], "status": run["status"]}))
`);
  assert.equal(started.status, "waiting", serveLog);

  const mark = serveLog.length;
  const refused = await python(`${PY_PRELUDE}
out = []
for command in ({"goto": []}, {"resume": None, "update": {"ticket": "x"}}):
    try:
        client.runs.wait(None, thread_id=os.environ["THREAD"], command=command)
        out.append("accepted")
    except RemoteAgentError as error:
        out.append([error.code, error.status])
print(json.dumps(out))
`, { THREAD: started.thread });
  assert.deepEqual(refused, Array(2).fill(["invalid_request", null]));
  assert.deepEqual(await operationsSince(mark), [], "the server was asked for nothing");

  // The server's refusals for a native workflow: a goto to a node the workflow does not have (409, alone or beside the
  // answer), and an update without the answer (400).
  const serverMark = serveLog.length;
  const native = await python(`${PY_PRELUDE}
out = []
for command in ({"goto": "nowhere"}, {"resume": {"plan": "pro", "seats": 1}, "goto": ["nowhere"]}, {"update": {"ticket": "x"}}):
    try:
        client.runs.wait(None, thread_id=os.environ["THREAD"], command=command)
        out.append("accepted")
    except RemoteAgentError as error:
        out.append([error.code, error.status, error.details.get("field"), error.details.get("nodeId"), error.details.get("entryKind"), str(error)])
print(json.dumps(out))
`, { THREAD: started.thread });
  assert.deepEqual(native.map((row) => Array.isArray(row) ? row.slice(0, 5) : row), [
    ["invalid_run", 409, "command.goto", "nowhere", null], ["invalid_run", 409, "command.goto", "nowhere", null],
    ["invalid_run", 400, "command.resume", null, "workflow"]], JSON.stringify(native));
  assert.ok(native[0][5].includes('command.goto names "nowhere", a node this workflow does not have'), native[0][5]);
  assert.ok(native[1][5].includes('command.goto names "nowhere", a node this workflow does not have'), native[1][5]);
  assert.ok(native[2][5].includes("workflow entry") && native[2][5].includes("command.goto goes with it or runs alone"), native[2][5]);
  assert.deepEqual(await operationsSince(serverMark),
    ["createThreadRun", "resumeRun", "updateThreadState", "createThreadRun", "resumeRun", "updateThreadState",
      "createThreadRun", "resumeRun", "updateThreadState"],
    "each command is one run request, authorized as a resume with a state write (its goto or its update)");

  const resumeMark = serveLog.length;
  const resumed = await python(`${PY_PRELUDE}
thread = os.environ["THREAD"]
waiting = client.interrupts.list(thread_id=thread)["interrupts"]
run = client.runs.create(None, thread_id=thread, command={"resume": {"plan": "basic", "seats": 2, "note": "py"}})
final = client.runs.join(run["id"])
try:
    client.runs.wait({}, thread_id=thread, command={"resume": 1})
    nothing = "accepted"
except RemoteAgentError as error:
    nothing = [error.code, "this thread has no waiting interrupt to resume" in str(error)]
print(json.dumps({"waiting": len(waiting), "run": run["id"], "status": final["status"], "value": (final.get("output") or {}).get("value"),
                  "nothing": nothing}))
`, { THREAD: started.thread });
  assert.equal(resumed.waiting, 1, "the refused commands left the run waiting");
  assert.equal(resumed.run, started.run, "the waiting run carries on");
  assert.equal(resumed.status, "succeeded", serveLog);
  assert.deepEqual(resumed.value, { plan: "basic", seats: 2, note: "py" }, "the plan node's output is the resume value");
  assert.deepEqual(resumed.nothing, ["no_waiting_interrupt", true]);
  const operations = await operationsSince(resumeMark);
  assert.ok(operations.includes("resolveInterrupt"), operations.join(","));
  assert.ok(!operations.some((operation) => /^create.*Run/.test(operation)), `no run was started: ${operations.join(",")}`);

  // resume with update, on a second waiting thread: one decision that writes the state and answers, in a new run.
  const updated = await python(`${PY_PRELUDE}
thread = client.threads.create({"entryId": "wait-answer", "name": "py update"})
waiting = client.runs.wait({"input": {"ticket": "py-2"}}, thread_id=thread["id"])
run = client.runs.wait(None, thread_id=thread["id"], command={"resume": {"plan": "team", "seats": 4}, "update": {"ticket": "py-2-edited"}})
values = client.threads.get_state(thread["id"])["state"]["values"]
print(json.dumps({"waiting": waiting["id"], "run": run["id"], "status": run["status"], "value": (run.get("output") or {}).get("value"),
                  "input": values["nodes"]["input"], "superseded": client.runs.get(waiting["id"])["status"]}))
`);
  assert.notEqual(updated.run, updated.waiting, "the update carries on in a new run");
  assert.equal(updated.status, "succeeded", serveLog);
  assert.deepEqual(updated.value, { plan: "team", seats: 4 });
  assert.deepEqual(updated.input, { ticket: "py-2-edited" }, "the update was written as the input node's output");
  assert.equal(updated.superseded, "cancelled");

  // goto to a node the workflow has, on a third waiting thread: alone, it runs its target and the run waits at the same
  // interrupt again; beside the answer, it runs with the resumed step, the run ends and nothing waits any more.
  const jumped = await python(`${PY_PRELUDE}
thread = client.threads.create({"entryId": "wait-answer", "name": "py goto"})
paused = client.runs.wait({"input": {"ticket": "py-4"}}, thread_id=thread["id"])
jumped = client.runs.wait(None, thread_id=thread["id"], command={"goto": "final"})
answered = client.runs.wait(None, thread_id=thread["id"], command={"resume": {"plan": "pro", "seats": 1}, "goto": ["final"]})
try:
    client.runs.wait({}, thread_id=thread["id"], command={"resume": 1})
    nothing = "accepted"
except RemoteAgentError as error:
    nothing = error.code
print(json.dumps({"paused": paused["status"], "jumped": jumped["status"], "answered": answered["status"], "nothing": nothing}))
`);
  assert.deepEqual(jumped, { paused: "waiting", jumped: "waiting", answered: "succeeded", nothing: "no_waiting_interrupt" }, serveLog);
});
