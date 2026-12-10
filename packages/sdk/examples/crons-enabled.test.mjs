// A cron created with enabled=false (paused), and updated with enabled true and false, through both clients against a
// real `omega serve` of a copy of the keyless support-bot project on 127.0.0.1. The JavaScript client takes the
// assistant-id form of crons.create and crons.createForThread and the body form (paused: true); the Python client takes
// the same two create forms. checkpointDuring and the stream fields are carried to the server, which stores them with
// the cron's run request. No API key, no model call: the schedule is far in the future and nothing is run.
// Needs a built checkout (pnpm install && pnpm build) and python3.
// Run: node --test packages/sdk/examples/crons-enabled.test.mjs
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
  root = mkdtempSync(join(tmpdir(), "omega-crons-enabled-"));
  // Inside the checkout so the copied agent resolves @omega/core from the workspace.
  const scratch = join(REPO, ".omega");
  mkdirSync(scratch, { recursive: true });
  project = mkdtempSync(join(scratch, "crons-enabled-project-"));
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

const SCHEDULE = "0 9 1 1 *";

// A create or update that must be taken: a refusal fails the assertion, naming what was refused.
function accepting(crons) {
  return Object.fromEntries(["create", "createForThread", "update"].map((name) => [name, async (...args) => {
    try { return await crons[name](...args); } catch (error) { assert.fail(`crons.${name} was refused: ${error.message}\n${serveLog}`); }
  }]));
}

test("the JavaScript client creates a paused cron with enabled: false, on both create paths and in the body form", async () => {
  const client = connect(url, { token: TOKEN });
  const ok = accepting(client.crons);
  const assistant = await client.assistants.create("support", { name: "js enabled assistant", config: {} });
  const thread = await client.threads.create({ metadata: { client: "js-enabled" } });

  const stateless = await ok.create(assistant.id, { schedule: SCHEDULE, input: "hello", enabled: false });
  assert.equal(stateless.paused, true, serveLog);
  assert.equal(stateless.nextRunAt, null);
  const onThread = await ok.createForThread(thread.id, assistant.id, { schedule: SCHEDULE, input: "hello", enabled: false });
  assert.equal(onThread.paused, true, serveLog);
  assert.equal(onThread.nextRunAt, null);
  assert.equal(onThread.threadId, thread.id);
  const body = await ok.create({ schedule: SCHEDULE, entry: "support", input: "hello", paused: true });
  assert.equal(body.paused, true, serveLog);

  for (const made of [stateless, onThread, body]) {
    const stored = await client.crons.get(made.id);
    assert.equal(stored.paused, true);
    assert.equal(stored.nextRunAt, null);
    assert.equal(stored.lastRunId, null);
  }
  const pausedIds = (await client.crons.search({ paused: true, limit: 100 })).map((cron) => cron.id);
  for (const made of [stateless, onThread, body]) assert.ok(pausedIds.includes(made.id));

  const running = await ok.create(assistant.id, { schedule: SCHEDULE, input: "hello", enabled: true });
  assert.equal(running.paused, false, serveLog);
  assert.notEqual(running.nextRunAt, null);
  const omitted = await ok.create(assistant.id, { schedule: SCHEDULE, input: "hello" });
  assert.equal(omitted.paused, false);

  // enabled on update maps to pause and resume.
  const resumed = await ok.update(stateless.id, { enabled: true });
  assert.equal(resumed.paused, false, serveLog);
  assert.notEqual(resumed.nextRunAt, null);
  assert.equal((await client.crons.get(stateless.id)).paused, false);
  const stopped = await ok.update(stateless.id, { enabled: false });
  assert.equal(stopped.paused, true);
  assert.equal(stopped.nextRunAt, null);
  assert.equal((await client.crons.get(stateless.id)).paused, true);
  const thread2 = await ok.update(onThread.id, { enabled: true, schedule: "30 9 1 1 *" });
  assert.equal(thread2.paused, false);
  assert.equal(thread2.schedule, "30 9 1 1 *");

  // A conflict is refused before any request, and makes no cron.
  const before = (await client.crons.list()).crons.length;
  await assert.rejects(client.crons.create(assistant.id, { schedule: SCHEDULE, enabled: false, paused: true }),
    (error) => error.code === "invalid_request" && error.message.includes("enabled") && error.message.includes("paused"));
  await assert.rejects(client.crons.update(stateless.id, { enabled: true, paused: false }),
    (error) => error.code === "invalid_request" && error.message.includes("enabled"));
  assert.equal((await client.crons.list()).crons.length, before);
  assert.equal((await client.crons.get(stateless.id)).paused, true, "a refused update changes nothing");

  for (const made of [stateless, onThread, body, running, omitted]) await client.crons.delete(made.id);
});

test("the JavaScript client creates crons with checkpointDuring and the stream fields, which the server takes", async () => {
  const client = connect(url, { token: TOKEN });
  const ok = accepting(client.crons);
  const assistant = await client.assistants.create("support", { name: "js stream assistant", config: {} });
  const thread = await client.threads.create({ metadata: { client: "js-stream" } });
  const made = [];
  for (const checkpointDuring of [true, false]) {
    made.push(await ok.create(assistant.id, {
      schedule: SCHEDULE, input: "hello", enabled: false, checkpointDuring,
      streamMode: ["values", "updates"], streamSubgraphs: false, streamResumable: true
    }));
  }
  made.push(await ok.createForThread(thread.id, assistant.id, {
    schedule: SCHEDULE, input: "hello", enabled: false, checkpoint_during: false, stream_mode: "values", stream_subgraphs: true, stream_resumable: false
  }));
  for (const cron of made) {
    assert.equal(cron.paused, true, serveLog);
    await client.crons.delete(cron.id);
  }
  // A mode the server does not know is refused by the server, and makes no cron.
  const before = (await client.crons.list()).crons.length;
  await assert.rejects(client.crons.create(assistant.id, { schedule: SCHEDULE, streamMode: ["telepathy"] }),
    (error) => error.status === 400);
  assert.equal((await client.crons.list()).crons.length, before);
});

test("the Python client creates a paused cron with enabled=False on both create paths and updates enabled", () => {
  const program = `
import json, os, sys
sys.path.insert(0, os.environ["OMEGA_PY_CLIENT"])
from omega_client import connect
client = connect(os.environ["OMEGA_URL"], os.environ["OMEGA_TOKEN"])
assistant = client.assistants.create("support", {"name": "py enabled assistant", "config": {}})
thread = client.threads.create({"metadata": {"client": "py-enabled"}})
schedule = "0 9 1 1 *"
stateless = client.crons.create(assistant["id"], schedule=schedule, input="hello", enabled=False)
on_thread = client.crons.create_for_thread(thread["id"], assistant["id"], schedule=schedule, input="hello", enabled=False)
running = client.crons.create(assistant["id"], schedule=schedule, input="hello", enabled=True)
streamed = client.crons.create(assistant["id"], schedule=schedule, input="hello", enabled=False, checkpoint_during=True,
                               stream_mode=["values"], stream_subgraphs=False, stream_resumable=True)
resumed = client.crons.update(stateless["id"], enabled=True)
stopped = client.crons.update(stateless["id"], enabled=False)
try:
    client.crons.update(stateless["id"], enabled=True, paused=False)
    conflict = "accepted"
except ValueError as error:
    conflict = str(error)
out = {"stateless": client.crons.get(stateless["id"]), "on_thread": client.crons.get(on_thread["id"]), "running": running,
       "streamed": streamed, "resumed": resumed, "stopped": stopped, "conflict": conflict, "thread_id": thread["id"]}
for cron in (stateless, on_thread, running, streamed):
    client.crons.delete(cron["id"])
print(json.dumps(out))
`;
  const run = spawnSync("python3", ["-I", "-c", program], {
    encoding: "utf8", timeout: 60_000,
    env: { PATH: process.env.PATH ?? "/usr/bin:/bin", OMEGA_PY_CLIENT: PYTHON_CLIENT, OMEGA_URL: url, OMEGA_TOKEN: TOKEN }
  });
  assert.equal(run.status, 0, `exit ${run.status}\nstdout:\n${run.stdout}\nstderr:\n${run.stderr}\nserver:\n${serveLog}`);
  const out = JSON.parse(run.stdout.trim().split("\n").at(-1));
  assert.equal(out.stateless.paused, true);
  assert.equal(out.stateless.nextRunAt, null);
  assert.equal(out.on_thread.paused, true);
  assert.equal(out.on_thread.nextRunAt, null);
  assert.equal(out.on_thread.threadId, out.thread_id);
  assert.equal(out.running.paused, false);
  assert.notEqual(out.running.nextRunAt, null);
  assert.equal(out.streamed.paused, true);
  assert.equal(out.resumed.paused, false);
  assert.notEqual(out.resumed.nextRunAt, null);
  assert.equal(out.stopped.paused, true);
  assert.equal(out.stopped.nextRunAt, null);
  assert.match(out.conflict, /enabled/);
  assert.match(out.conflict, /paused/);
});
