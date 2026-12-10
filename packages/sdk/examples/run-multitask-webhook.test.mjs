// Multitask strategies and run webhooks through both clients against a real `omega serve` of a copy of the keyless
// support-bot project on 127.0.0.1, with an auth module that admits any bearer caller. The copy gains a `slow` entry
// whose model waits for a gate file, so a run holds its thread busy while it is running, for exactly as long as the test
// wants, and a run whose input is not "hold <name>" answers at once. Every wait is bounded. No API key, no model call.
// Needs a built checkout (pnpm install && pnpm build) and python3.
// Run: node --test packages/sdk/examples/run-multitask-webhook.test.mjs
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { once } from "node:events";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer as createHttpServer } from "node:http";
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

// An agent module with the keyless support entry and a `slow` one. The slow model answers "Echo: ..." like the echo
// model, but for the input "hold <name>" it first waits until <gates>/<name> (or <gates>/all) exists.
function slowAgentModule(gateDir) {
  return `
import { existsSync } from "node:fs";
import { join } from "node:path";
import { agent, createOmega, EchoModelProvider, InMemoryTraceSink, ProviderRegistry } from "@omega/core";
const echo = new EchoModelProvider();
const gated = {
  billingSource: "caller", id: "gated", supports: ["text"], billing: "free",
  async generate(request) {
    const reply = await echo.generate(request);
    const held = /^Echo: hold (\\S+)/.exec(reply.content);
    const deadline = Date.now() + 120_000;
    while (held !== null && Date.now() < deadline && !request.signal?.aborted
      && !existsSync(join(${JSON.stringify(gateDir)}, held[1])) && !existsSync(join(${JSON.stringify(gateDir)}, "all"))) {
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    return reply;
  }
};
export const support = agent({ id: "support", name: "Support", instructions: "Answer in one sentence.", model: "echo" });
export const slow = agent({ id: "slow", name: "Slow", instructions: "Answer in one sentence.", model: "gated" });
export const app = createOmega({ agents: [support, slow], providers: new ProviderRegistry().register(echo).register(gated), trace: new InMemoryTraceSink() });
`;
}

let root = "";
let gates = "";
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
  root = mkdtempSync(join(tmpdir(), "omega-run-multitask-webhook-"));
  // Inside the checkout so the copied agent resolves @omega/core from the workspace.
  const scratch = join(REPO, ".omega");
  mkdirSync(scratch, { recursive: true });
  project = mkdtempSync(join(scratch, "run-multitask-webhook-project-"));
  cpSync(SOURCE_PROJECT, project, { recursive: true });
  const manifest = JSON.parse(readFileSync(join(project, "omega.studio.json"), "utf8"));
  gates = join(root, "gates");
  mkdirSync(gates, { recursive: true });
  const slow = { id: "slow", kind: "agent", module: "./agent.ts", export: "slow" };
  writeFileSync(join(project, "omega.studio.json"), JSON.stringify({ ...manifest, entries: [...manifest.entries, slow], auth: { path: "./auth.mjs:auth" } }, null, 2));
  writeFileSync(join(project, "auth.mjs"), AUTH_MODULE);
  writeFileSync(join(project, "agent.ts"), slowAgentModule(gates));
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
    // Release any run still held by a gate, so a failed test leaves no waiting thread behind.
    if (gates !== "") writeFileSync(join(gates, "all"), "");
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


const WAIT_MS = 60_000;

// A local receiver: any request that reaches it is recorded. The server answers 400 before it has a delivery path, so the
// webhook tests below cover refusal only; a delivered webhook and its webhookContext need a server that sends run events.
let receiver;
let receiverUrl = "";
const received = [];

before(async () => {
  receiver = createHttpServer((request, response) => { received.push(`${request.method} ${request.url}`); request.resume(); response.end("ok"); });
  await new Promise((resolve) => receiver.listen(0, "127.0.0.1", resolve));
  receiverUrl = `http://127.0.0.1:${receiver.address().port}/hook`;
});

after(async () => {
  if (receiver !== undefined) await new Promise((resolve) => { receiver.close(resolve); receiver.closeAllConnections(); });
});

// `sent` collects the JSON bodies the client posts, so a test can see what the client sent, not only what the server did.
function boundedClient(sent = []) {
  return connect(url, { token: TOKEN, fetch: (input, init) => {
    if (typeof init?.body === "string") sent.push(JSON.parse(init.body));
    return fetch(input, { ...init, signal: init?.signal ?? AbortSignal.timeout(30_000) });
  } });
}

const release = (name) => writeFileSync(join(gates, name), "");

async function settled(client, runId) {
  return until(client, runId, (run) => ["succeeded", "failed", "cancelled"].includes(run.status), "end");
}

// Polls a run until the check holds; a read that fails is a failed check, so a deleted run can be waited for with `gone`.
async function until(client, runId, check, what) {
  const deadline = Date.now() + WAIT_MS;
  for (;;) {
    const run = await client.runs.get(runId);
    if (check(run)) return run;
    assert.ok(Date.now() < deadline, `run ${runId} did not ${what} (${run.status})\n${serveLog}`);
    await sleep(100);
  }
}

async function gone(client, runId) {
  const deadline = Date.now() + WAIT_MS;
  for (;;) {
    try { await client.runs.get(runId); } catch (error) { assert.equal(error.status, 404, "a rolled back run is deleted"); return; }
    assert.ok(Date.now() < deadline, `run ${runId} was not deleted\n${serveLog}`);
    await sleep(100);
  }
}

test("the JavaScript client sets what a busy thread does with a new run", { timeout: 180_000 }, async () => {
  const sent = [];
  const client = boundedClient(sent);
  // The holder runs (it is inside its model call) until its gate is released, so the thread is busy for as long as the test needs.
  const holder = async (threadId, name) => {
    const run = await client.runs.create({ entry: "slow", input: `hold ${name}` }, { threadId });
    return until(client, run.id, (item) => item.status === "running", "start running");
  };
  const next = (threadId, multitaskStrategy) => client.runs.create({ entry: "slow", input: "next", multitaskStrategy }, { threadId });

  const rejectThread = await client.threads.create({ name: "js reject" });
  const rejectFirst = await holder(rejectThread.id, "js-reject");
  await assert.rejects(next(rejectThread.id, "reject"), (error) => error.status === 409 && error.code === "thread_busy");
  assert.equal((await client.runs.get(rejectFirst.id)).status, "running", "a refused run leaves the busy one alone");
  release("js-reject");
  assert.equal((await settled(client, rejectFirst.id)).status, "succeeded", serveLog);

  const enqueueThread = await client.threads.create({ name: "js enqueue" });
  const enqueueFirst = await holder(enqueueThread.id, "js-enqueue");
  const enqueued = await next(enqueueThread.id, "enqueue");
  assert.equal(enqueued.status, "queued", "the run waits for the first one");
  await sleep(300);
  assert.equal((await client.runs.get(enqueued.id)).status, "queued", "it is still waiting while the first one runs");
  release("js-enqueue");
  const first = await settled(client, enqueueFirst.id), second = await settled(client, enqueued.id);
  assert.equal(first.status, "succeeded", serveLog);
  assert.equal(second.status, "succeeded", serveLog);
  assert.ok(Date.parse(second.startedAt) >= Date.parse(first.endedAt), "the second run starts after the first one ends");

  const interruptThread = await client.threads.create({ name: "js interrupt" });
  const interruptFirst = await holder(interruptThread.id, "js-interrupt");
  const interrupting = await next(interruptThread.id, "interrupt");
  const interrupted = await until(client, interruptFirst.id, (run) => run.status === "cancelled", "be interrupted");
  assert.equal(interrupted.policy.cancellationReason, "interrupted");
  assert.equal((await settled(client, interrupting.id)).status, "succeeded", serveLog);

  const rollbackThread = await client.threads.create({ name: "js rollback" });
  const rollbackFirst = await holder(rollbackThread.id, "js-rollback");
  const rollingBack = await next(rollbackThread.id, "rollback");
  await gone(client, rollbackFirst.id);
  assert.equal((await settled(client, rollingBack.id)).status, "succeeded", serveLog);
  // The client sent each strategy, including enqueue, which is also the server's default.
  assert.deepEqual(sent.filter((body) => Object.hasOwn(body, "multitaskStrategy")).map((body) => body.multitaskStrategy),
    ["reject", "enqueue", "interrupt", "rollback"]);
});

test("the JavaScript client's run webhook is refused with a 400 by a server that sends no run events", { timeout: 60_000 }, async () => {
  const client = boundedClient();
  const thread = await client.threads.create({ name: "js webhook" });
  const ask = (webhook) => client.runs.create({ entry: "support", input: "js hook", webhook, webhookContext: { ticket: "T-1" } }, { threadId: thread.id });
  // The server takes only https addresses, so the local receiver's http address is refused as a malformed webhook.
  await assert.rejects(ask(receiverUrl), (error) => error.status === 400 && error.code === "invalid_run", serveLog);
  // A well-formed https address is refused because this server sends no run events.
  await assert.rejects(ask("https://hooks.example/runs"), (error) => error.status === 400 && error.code === "webhook_unavailable", serveLog);
  const plain = await client.runs.create({ entry: "support", input: "js plain", webhook: null, webhookContext: null }, { threadId: thread.id });
  assert.equal(Object.hasOwn((await settled(client, plain.id)).policy ?? {}, "webhook"), false, "a run without a webhook reports none");
  assert.deepEqual(received, [], "no request reached the receiver");
});

test("the Python client sets what a busy thread does with a new run, against the same server", { timeout: 180_000 }, () => {
  const program = `
import json, os, sys, time
sys.path.insert(0, os.environ["OMEGA_PY_CLIENT"])
from omega_client import connect, RemoteAgentError
client = connect(os.environ["OMEGA_URL"], os.environ["OMEGA_TOKEN"], timeout=30)
sent = []
send = client.request
def spy(*args, **kwargs):
    body = args[2] if len(args) > 2 else kwargs.get("body")
    if isinstance(body, dict):
        sent.append(body)
    return send(*args, **kwargs)
client.request = spy
def release(name):
    open(os.path.join(os.environ["OMEGA_GATES"], name), "w").close()
def until(run_id, check):
    deadline = time.time() + ${WAIT_MS / 1000}
    while True:
        run = client.runs.get(run_id)
        if check(run) or time.time() > deadline:
            return run
        time.sleep(0.1)
def settled(run_id):
    return until(run_id, lambda run: run["status"] in ("succeeded", "failed", "cancelled"))
def holder(thread_id, name):
    run = client.runs.create({"entry": "slow", "input": "hold " + name}, thread_id=thread_id)
    return until(run["id"], lambda item: item["status"] == "running")
def nxt(thread_id, strategy):
    return client.runs.create({"entry": "slow", "input": "next"}, thread_id=thread_id, multitask_strategy=strategy)
def outcome(call):
    try:
        return call()
    except RemoteAgentError as error:
        return {"status": error.status, "code": error.code}
def gone(run_id):
    deadline = time.time() + ${WAIT_MS / 1000}
    while time.time() < deadline:
        result = outcome(lambda: client.runs.get(run_id))
        if result.get("code") == "not_found":
            return result
        time.sleep(0.1)
    return {"status": None, "code": "still_there"}
out = {}
t = client.threads.create({"name": "py reject"})["id"]
first = holder(t, "py-reject")
out["reject_first"] = first["status"]
out["reject"] = outcome(lambda: nxt(t, "reject"))
out["reject_after"] = client.runs.get(first["id"])["status"]
release("py-reject")
out["reject_ended"] = settled(first["id"])["status"]
t = client.threads.create({"name": "py enqueue"})["id"]
first = holder(t, "py-enqueue")
second = nxt(t, "enqueue")
out["enqueue_status"] = second["status"]
time.sleep(0.3)
out["enqueue_waiting"] = client.runs.get(second["id"])["status"]
release("py-enqueue")
first_end, second_end = settled(first["id"]), settled(second["id"])
out["enqueue_ended"] = [first_end["status"], second_end["status"]]
out["enqueue_in_order"] = second_end["startedAt"] >= first_end["endedAt"]
t = client.threads.create({"name": "py interrupt"})["id"]
first = holder(t, "py-interrupt")
second = nxt(t, "interrupt")
stored = until(first["id"], lambda run: run["status"] == "cancelled")
out["interrupt_first"] = [stored["status"], stored["policy"].get("cancellationReason")]
out["interrupt_second"] = settled(second["id"])["status"]
t = client.threads.create({"name": "py rollback"})["id"]
first = holder(t, "py-rollback")
second = nxt(t, "rollback")
out["rollback_first"] = gone(first["id"])
out["rollback_second"] = settled(second["id"])["status"]
out["strategies_sent"] = [body["multitaskStrategy"] for body in sent if "multitaskStrategy" in body]
print(json.dumps(out))
`;
  const run = spawnSync("python3", ["-I", "-c", program], {
    encoding: "utf8", timeout: 150_000,
    env: { PATH: process.env.PATH ?? "/usr/bin:/bin", OMEGA_PY_CLIENT: PYTHON_CLIENT, OMEGA_URL: url, OMEGA_TOKEN: TOKEN, OMEGA_GATES: gates }
  });
  assert.equal(run.status, 0, `exit ${run.status}\nstdout:\n${run.stdout}\nstderr:\n${run.stderr}\nserver:\n${serveLog}`);
  const out = JSON.parse(run.stdout.trim().split("\n").at(-1));
  assert.equal(out.reject_first, "running");
  assert.deepEqual(out.reject, { status: 409, code: "thread_busy" });
  assert.equal(out.reject_after, "running");
  assert.equal(out.reject_ended, "succeeded", serveLog);
  assert.equal(out.enqueue_status, "queued");
  assert.equal(out.enqueue_waiting, "queued", "the run is still waiting while the first one runs");
  assert.deepEqual(out.enqueue_ended, ["succeeded", "succeeded"], serveLog);
  assert.equal(out.enqueue_in_order, true, "the second run starts after the first one ends");
  assert.deepEqual(out.interrupt_first, ["cancelled", "interrupted"], serveLog);
  assert.equal(out.interrupt_second, "succeeded", serveLog);
  assert.deepEqual(out.rollback_first, { status: 404, code: "not_found" });
  assert.equal(out.rollback_second, "succeeded", serveLog);
  // The client sent each strategy, including enqueue, which is also the server's default.
  assert.deepEqual(out.strategies_sent, ["reject", "enqueue", "interrupt", "rollback"]);
});

test("the Python client refuses a malformed run webhook itself, and the server refuses an https one while it sends no run events", { timeout: 60_000 }, () => {
  const program = `
import json, os, sys
sys.path.insert(0, os.environ["OMEGA_PY_CLIENT"])
from omega_client import connect, RemoteAgentError
client = connect(os.environ["OMEGA_URL"], os.environ["OMEGA_TOKEN"], timeout=30)
thread = client.threads.create({"name": "py webhook"})["id"]
def outcome(call):
    try:
        return call()
    except RemoteAgentError as error:
        return {"status": error.status, "code": error.code, "message": str(error)}
sent = []
send = client.request
def spy(*args, **kwargs):
    sent.append(args[:2])
    return send(*args, **kwargs)
client.request = spy
out = {"https": outcome(lambda: client.runs.create({"entry": "support", "input": "py hook"}, thread_id=thread,
                         webhook="https://hooks.example/runs", webhook_context={"ticket": "T-1"}))}
before = len(sent)
out["http"] = outcome(lambda: client.runs.create({"entry": "support", "input": "py hook"}, thread_id=thread, webhook=os.environ["OMEGA_RECEIVER"]))
out["http_requests"] = len(sent) - before
print(json.dumps(out))
`;
  const run = spawnSync("python3", ["-I", "-c", program], {
    encoding: "utf8", timeout: 50_000,
    env: { PATH: process.env.PATH ?? "/usr/bin:/bin", OMEGA_PY_CLIENT: PYTHON_CLIENT, OMEGA_URL: url, OMEGA_TOKEN: TOKEN, OMEGA_RECEIVER: receiverUrl }
  });
  assert.equal(run.status, 0, `exit ${run.status}\nstdout:\n${run.stdout}\nstderr:\n${run.stderr}\nserver:\n${serveLog}`);
  const out = JSON.parse(run.stdout.trim().split("\n").at(-1));
  assert.deepEqual({ status: out.https.status, code: out.https.code }, { status: 400, code: "webhook_unavailable" });
  // The Python client refuses an http address itself, before any request, where the JavaScript client leaves that to the server.
  assert.equal(out.http.status, null);
  assert.equal(out.http.code, "invalid_request");
  assert.match(out.http.message, /webhook is a webhook endpoint id \(whep_\.\.\.\) or an https URL/);
  assert.equal(out.http_requests, 0, "the refused call sent no request");
  assert.deepEqual(received, [], "no request reached the receiver");
});
