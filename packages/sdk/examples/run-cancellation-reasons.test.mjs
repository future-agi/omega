// Why Studio cancelled a run (policy.cancellationReason and policy.cancellationMessage), read through both clients
// against a real `omega serve` of a copy of the keyless support-bot project on 127.0.0.1. No API key, no model call
// (the support-bot model echoes). Needs a built checkout (pnpm install && pnpm build) and python3.
//
// Each client starts its own runs on the first server:
// - a delayed run (afterSeconds 3600) on a thread, and a second run with no delay queued behind it on that thread
//   (the server's default multitask strategy for serve is enqueue, and a queued run keeps its thread busy);
// - a delayed run on another thread, then a run there with multitaskStrategy "interrupt", which cancels the first;
// - a delayed run that the client then cancels with runs.cancel.
// The server is then stopped (SIGTERM) and a new one started on the same --store file. `omega serve` resumes queued runs
// on restart (the server's default, queuedRunsOnRestart "resume"; serve has no flag to cancel them instead): its start
// sweep adopts the two queued runs whose server is gone, so the delayed run keeps waiting for its start time and the run
// behind it keeps waiting for it, neither with a cancellation reason. Both clients read every run from the new server.
// (The opt-in cancel path, studio_restart_before_start and studio_restart_queued, is covered by the Studio server's own tests.)
// Run: node --test packages/sdk/examples/run-cancellation-reasons.test.mjs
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
// Far longer than the time from the first delayed run to the second server's start sweep (both clients' runs, the
// stop and the boot, up to about 250 s on a slow host), so the sweep finds every delayed run still queued, and the
// adopted delayed runs are still waiting for their start time when both clients read them.
const DELAY_SECONDS = 3600;

let root = "";
let firstDelayedAt = 0;
let project = "";
let store = "";
let url = "";
let serve;
let serveLog = "";
// Run ids each client started on the first server, read again after the restart.
const seeded = {};

async function freePort() {
  const server = createServer();
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  await new Promise((resolve) => server.close(resolve));
  return port;
}

async function startServe() {
  const port = await freePort();
  const env = {
    PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: root, TMPDIR: tmpdir(), OMEGA_NO_UPDATE_CHECK: "1", NO_COLOR: "1",
    NODE_NO_WARNINGS: "1", OMEGA_SERVE_TOKEN: `sha256:${DIGEST}`,
    ...(process.env.NODE_OPTIONS === undefined ? {} : { NODE_OPTIONS: process.env.NODE_OPTIONS })
  };
  serveLog += `--- omega serve on port ${port}\n`;
  serve = spawn(process.execPath, [CLI, "serve", "--project", project, "--host", "127.0.0.1", "--port", String(port),
    "--store", store], { cwd: REPO, env, stdio: ["ignore", "pipe", "pipe"] });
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
}

/** SIGTERM, then SIGKILL after 10 s; resolves once the process has exited. */
async function stopServe() {
  // A child that already ended (by exit code or by signal) emits no further exit event.
  if (serve === undefined || serve.exitCode !== null || serve.signalCode !== null) return;
  const exited = once(serve, "exit");
  serve.kill("SIGTERM");
  const kill = setTimeout(() => serve.kill("SIGKILL"), 10_000);
  try { await exited; } finally { clearTimeout(kill); }
}

function python(program) {
  const run = spawnSync("python3", ["-I", "-c", program], {
    encoding: "utf8", timeout: 60_000,
    env: {
      PATH: process.env.PATH ?? "/usr/bin:/bin", OMEGA_PY_CLIENT: PYTHON_CLIENT, OMEGA_URL: url, OMEGA_TOKEN: TOKEN,
      OMEGA_DELAY: String(DELAY_SECONDS), OMEGA_IDS: JSON.stringify(seeded)
    }
  });
  assert.equal(run.status, 0, `exit ${run.status}\nstdout:\n${run.stdout}\nstderr:\n${run.stderr}\nserver:\n${serveLog}`);
  return JSON.parse(run.stdout.trim().split("\n").at(-1));
}

// Every JavaScript call is bounded, so a request that does not settle fails the test instead of holding it open:
// runs.create and runs.cancel get a signal, and threads.create and runs.get (which take none) race a timer.
const bounded = (extra = {}) => ({ signal: AbortSignal.timeout(30_000), ...extra });
async function within(promise, label) {
  let timer;
  const expired = new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(`${label} took over 30 s`)), 30_000); });
  try { return await Promise.race([promise, expired]); } finally { clearTimeout(timer); }
}

/** The view of a run Studio cancelled with this reason (and its message, for a restart reason). */
function assertCancelledWith(view, expected, label) {
  assert.equal(view.status, "cancelled", `${label}: ${JSON.stringify(view)}\n${serveLog}`);
  assert.equal(view.policy.cancellationReason, expected.cancellationReason, `${label}: ${JSON.stringify(view.policy)}`);
  if (expected.cancellationMessage === undefined) {
    assert.equal(Object.hasOwn(view.policy, "cancellationMessage"), false, `${label} has no message: ${JSON.stringify(view.policy)}`);
  } else {
    assert.equal(view.policy.cancellationMessage, expected.cancellationMessage, `${label}: ${JSON.stringify(view.policy)}`);
  }
}

/** The view of a run a user cancelled: no reason and no message. */
function assertUserCancelled(view, label) {
  assert.equal(view.status, "cancelled", `${label}: ${JSON.stringify(view)}\n${serveLog}`);
  assert.equal(Object.hasOwn(view.policy, "cancellationReason"), false, `${label} has no reason: ${JSON.stringify(view.policy)}`);
  assert.equal(Object.hasOwn(view.policy, "cancellationMessage"), false, `${label} has no message: ${JSON.stringify(view.policy)}`);
}

/** The view of a run the new server adopted and that still waits: queued, with no cancellation reason or message. */
function assertStillQueued(view, label) {
  assert.equal(view.status, "queued", `${label}: ${JSON.stringify(view)}\n${serveLog}`);
  assert.equal(Object.hasOwn(view.policy, "cancellationReason"), false, `${label} has no reason: ${JSON.stringify(view.policy)}`);
  assert.equal(Object.hasOwn(view.policy, "cancellationMessage"), false, `${label} has no message: ${JSON.stringify(view.policy)}`);
}

/** Every view a client read after the restart, checked case by case. */
function assertAfterRestart(views, by) {
  for (const client of ["js", "py"]) {
    const ids = seeded[client];
    const delayed = views[ids.delayed];
    assertStillQueued(delayed, `${by} reads the ${client} delayed run, adopted by the new server`);
    assert.equal(delayed.policy.afterSeconds, DELAY_SECONDS);
    assert.equal(typeof delayed.policy.startAfter, "string", "a delayed run keeps its start time");
    assert.ok(Date.parse(delayed.policy.startAfter) > Date.now(), `the start time is still ahead: ${delayed.policy.startAfter}`);
    const queued = views[ids.queued];
    assertStillQueued(queued, `${by} reads the ${client} run queued behind it, adopted by the new server`);
    assert.equal(queued.policy.startAfter, null, "the queued run has no delay of its own");
    assertCancelledWith(views[ids.interrupted], { cancellationReason: "interrupted" }, `${by} reads the ${client} interrupted run`);
    assertUserCancelled(views[ids.userCancelled], `${by} reads the ${client} user-cancelled run`);
  }
}

before(async () => {
  root = mkdtempSync(join(tmpdir(), "omega-run-cancellation-reasons-"));
  store = join(root, "runs.sqlite");
  // Inside the checkout so the copied agent resolves @omega/core from the workspace.
  const scratch = join(REPO, ".omega");
  mkdirSync(scratch, { recursive: true });
  project = mkdtempSync(join(scratch, "run-cancellation-reasons-project-"));
  cpSync(SOURCE_PROJECT, project, { recursive: true });
  await startServe();
});

after(async () => {
  try { await stopServe(); } finally {
    if (root !== "") rmSync(root, { recursive: true, force: true });
    if (project !== "") rmSync(project, { recursive: true, force: true });
  }
});

test("the JavaScript client reads an interrupt's reason and a user cancel's lack of one, and leaves two runs queued",
  { timeout: 120_000 }, async () => {
    const client = connect(url, { token: TOKEN });
    const run = { entry: "support" };

    const queueThread = await within(client.threads.create({ name: "js queue" }), "threads.create");
    firstDelayedAt = Date.now();
    const delayed = await client.runs.create({ ...run, input: "js delayed", afterSeconds: DELAY_SECONDS }, bounded({ threadId: queueThread.id }));
    assert.equal(delayed.status, "queued", serveLog);
    const queued = await client.runs.create({ ...run, input: "js queued", multitaskStrategy: "enqueue" }, bounded({ threadId: queueThread.id }));
    assert.equal(queued.status, "queued", "a run behind a queued run on its thread waits for it");
    assert.equal(queued.policy.startAfter, null);

    const interruptThread = await within(client.threads.create({ name: "js interrupt" }), "threads.create");
    const first = await client.runs.create({ ...run, input: "js first", afterSeconds: DELAY_SECONDS }, bounded({ threadId: interruptThread.id }));
    assert.equal(first.status, "queued", serveLog);
    const second = await client.runs.create({ ...run, input: "js second", multitaskStrategy: "interrupt" }, bounded({ threadId: interruptThread.id }));
    assert.notEqual(second.id, first.id);
    assertCancelledWith(await within(client.runs.get(first.id), "runs.get"), { cancellationReason: "interrupted" }, "the js interrupted run");

    const cancelThread = await within(client.threads.create({ name: "js cancel" }), "threads.create");
    const mine = await client.runs.create({ ...run, input: "js cancel me", afterSeconds: DELAY_SECONDS }, bounded({ threadId: cancelThread.id }));
    await client.runs.cancel(mine.id, undefined, bounded());
    assertUserCancelled(await within(client.runs.get(mine.id), "runs.get"), "the js user-cancelled run");

    seeded.js = { delayed: delayed.id, queued: queued.id, interrupted: first.id, userCancelled: mine.id };
  });

test("the Python client reads an interrupt's reason and a user cancel's lack of one, and leaves two runs queued",
  { timeout: 120_000 }, () => {
    const out = python(`
import json, os, sys
sys.path.insert(0, os.environ["OMEGA_PY_CLIENT"])
from omega_client import connect
client = connect(os.environ["OMEGA_URL"], os.environ["OMEGA_TOKEN"], timeout=30)
delay = int(os.environ["OMEGA_DELAY"])
queue_thread = client.threads.create({"name": "py queue"})
delayed = client.runs.create({"entry": "support", "input": "py delayed", "afterSeconds": delay}, thread_id=queue_thread["id"])
queued = client.runs.create({"entry": "support", "input": "py queued"}, thread_id=queue_thread["id"], multitask_strategy="enqueue")
interrupt_thread = client.threads.create({"name": "py interrupt"})
first = client.runs.create({"entry": "support", "input": "py first", "afterSeconds": delay}, thread_id=interrupt_thread["id"])
second = client.runs.create({"entry": "support", "input": "py second"}, thread_id=interrupt_thread["id"], multitask_strategy="interrupt")
cancel_thread = client.threads.create({"name": "py cancel"})
mine = client.runs.create({"entry": "support", "input": "py cancel me", "afterSeconds": delay}, thread_id=cancel_thread["id"])
client.runs.cancel(mine["id"])
print(json.dumps({"delayed": delayed, "queued": queued, "first": client.runs.get(first["id"]), "second": second["id"],
                  "mine": client.runs.get(mine["id"])}))
`);
    assert.equal(out.delayed.status, "queued", serveLog);
    assert.equal(out.queued.status, "queued", "a run behind a queued run on its thread waits for it");
    assert.equal(out.queued.policy.startAfter, null);
    assert.notEqual(out.second, out.first.id);
    assertCancelledWith(out.first, { cancellationReason: "interrupted" }, "the py interrupted run");
    assertUserCancelled(out.mine, "the py user-cancelled run");
    seeded.py = { delayed: out.delayed.id, queued: out.queued.id, interrupted: out.first.id, userCancelled: out.mine.id };
  });

test("after a restart on the same store the JavaScript client reads the two queued runs resumed and the cancelled runs' reasons",
  { timeout: 120_000 }, async () => {
    assert.ok(seeded.js !== undefined && seeded.py !== undefined, "both clients started their runs");
    assert.ok(Date.now() - firstDelayedAt < DELAY_SECONDS * 1000, "the delayed runs are still waiting for their start time");
    await stopServe();
    await startServe();
    const client = connect(url, { token: TOKEN });
    const views = {};
    for (const id of [...Object.values(seeded.js), ...Object.values(seeded.py)]) {
      views[id] = await within(client.runs.get(id), "runs.get");
    }
    assertAfterRestart(views, "js");
  });

test("after the restart the Python client reads the same resumed runs and reasons", { timeout: 120_000 }, () => {
  assert.ok(seeded.js !== undefined && seeded.py !== undefined, "both clients started their runs");
  const views = python(`
import json, os, sys
sys.path.insert(0, os.environ["OMEGA_PY_CLIENT"])
from omega_client import connect
client = connect(os.environ["OMEGA_URL"], os.environ["OMEGA_TOKEN"], timeout=30)
ids = json.loads(os.environ["OMEGA_IDS"])
print(json.dumps({run_id: client.runs.get(run_id) for client_ids in ids.values() for run_id in client_ids.values()}))
`);
  assertAfterRestart(views, "py");
});
