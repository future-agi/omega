// The keyword form of a cron create through both clients against a real `omega serve` of a copy of the keyless
// support-bot project on 127.0.0.1. No API key, no model call: the schedule is far in the future, so no cron fires.
// Needs a built checkout (pnpm install && pnpm build) and python3.
// Run: node --test packages/sdk/examples/crons-keywords.test.mjs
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
// An endTime two years from now: the next January 1st at 09:00 is before it, whatever the date the test runs.
const END_TIME = new Date(Math.floor((Date.now() + 2 * 365 * 86_400_000) / 1000) * 1000).toISOString();
const IMPOSSIBLE_DAY = `${END_TIME.slice(0, 4)}-02-31T00:00:00Z`;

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
  root = mkdtempSync(join(tmpdir(), "omega-crons-keywords-"));
  // Inside the checkout so the copied agent resolves @omega/core from the workspace.
  const scratch = join(REPO, ".omega");
  mkdirSync(scratch, { recursive: true });
  project = mkdtempSync(join(scratch, "crons-keywords-project-"));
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

test("the JavaScript client creates, reads back and deletes a cron in the keyword form", async () => {
  const client = connect(url, { token: TOKEN });
  const assistant = await client.assistants.create("support", { name: "js cron assistant", config: {} });
  const before = (await client.crons.list()).crons.length;

  const cron = await client.crons.create(assistant.id, {
    schedule: "0 9 1 1 *", timezone: "Europe/Berlin", metadata: { team: "js" }, multitaskStrategy: "enqueue",
    input: "hello", onRunCompleted: "delete"
  });
  const stored = await client.crons.get(cron.id);
  assert.equal(stored.schedule, "0 9 1 1 *", serveLog);
  assert.equal(stored.timezone, "Europe/Berlin");
  assert.equal(stored.entry, "support");
  assert.equal(stored.threadId, null);
  assert.equal(stored.paused, false);
  // An update takes the stream fields a firing's run will carry, and refuses a bad one before any request.
  const updated = await client.crons.update(cron.id, { streamMode: ["values", "updates"], streamSubgraphs: false, streamResumable: true });
  assert.equal(updated.id, cron.id, serveLog);
  assert.equal(updated.schedule, "0 9 1 1 *");
  await assert.rejects(client.crons.update(cron.id, { streamMode: [] }), (error) => error.code === "invalid_request" && error.message.includes("streamMode"));
  await client.crons.delete(cron.id);
  await assert.rejects(client.crons.get(cron.id), (error) => error.status === 404);

  // An endTime is accepted and read back; a cron whose next time is at or after it has no next run.
  const bounded = await client.crons.create(assistant.id, { schedule: "0 9 1 1 *", timezone: "UTC", endTime: END_TIME });
  const boundedStored = await client.crons.get(bounded.id);
  assert.equal(boundedStored.endTime, END_TIME, serveLog);
  assert.notEqual(boundedStored.nextRunAt, null, "the next January 1st is before the end time");
  assert.ok(Date.parse(boundedStored.nextRunAt) < Date.parse(END_TIME));
  const ended = await client.crons.create(assistant.id, { schedule: "0 9 1 1 *", timezone: "UTC", endTime: "2020-01-01T00:00:00Z" });
  assert.equal((await client.crons.get(ended.id)).nextRunAt, null, "no firing is due at or after the end time");
  await client.crons.delete(bounded.id);
  await client.crons.delete(ended.id);
  assert.equal((await client.crons.list()).crons.length, before, "the bounded crons are deleted");

  // A shape that stays refused: an endTime that is not a real day, and a keyword the create does not take.
  await assert.rejects(client.crons.create(assistant.id, { schedule: "0 9 1 1 *", endTime: IMPOSSIBLE_DAY }),
    (error) => error.code === "invalid_request" || error.code === "invalid_cron" || error.status === 400);
  await assert.rejects(client.crons.create(assistant.id, { schedule: "0 9 1 1 *", noSuchKeyword: true }),
    (error) => error.code === "invalid_request" && error.message.includes("noSuchKeyword"));
  assert.equal((await client.crons.list()).crons.length, before, "a refused keyword makes no cron");
});

test("the Python client creates, reads back and deletes a cron in the keyword form", () => {
  const program = `
import json, os, sys
sys.path.insert(0, os.environ["OMEGA_PY_CLIENT"])
from omega_client import connect, RemoteAgentError
client = connect(os.environ["OMEGA_URL"], os.environ["OMEGA_TOKEN"])
assistant = client.assistants.create("support", {"name": "py cron assistant", "config": {}})
before = len(client.crons.list()["crons"])
cron = client.crons.create(assistant["id"], schedule="0 9 1 1 *", timezone="Europe/Berlin", metadata={"team": "py"},
                           multitask_strategy="enqueue", input="hello", on_run_completed="delete")
stored = client.crons.get(cron["id"])
updated = client.crons.update(cron["id"], stream_mode=["values", "updates"], stream_subgraphs=False, stream_resumable=True)
try:
    client.crons.update(cron["id"], stream_mode=[])
    bad_update = "accepted"
except ValueError as error:
    bad_update = str(error)
client.crons.delete(cron["id"])
try:
    client.crons.get(cron["id"])
    gone = "found"
except RemoteAgentError as error:
    gone = error.status
bounded = client.crons.create(assistant["id"], schedule="0 9 1 1 *", timezone="UTC", end_time=os.environ["OMEGA_END_TIME"])
bounded_stored = client.crons.get(bounded["id"])
ended = client.crons.create(assistant["id"], schedule="0 9 1 1 *", timezone="UTC", end_time="2020-01-01T00:00:00Z")
ended_stored = client.crons.get(ended["id"])
client.crons.delete(bounded["id"])
client.crons.delete(ended["id"])
try:
    client.crons.create(assistant["id"], schedule="0 9 1 1 *", end_time=os.environ["OMEGA_IMPOSSIBLE_DAY"])
    refused = "accepted"
except (ValueError, RemoteAgentError) as error:
    refused = str(error)
try:
    client.crons.create(assistant["id"], schedule="0 9 1 1 *", no_such_keyword=True)
    unknown = "accepted"
except (ValueError, TypeError) as error:
    unknown = str(error)
print(json.dumps({"stored": stored, "updated": updated["id"] == cron["id"], "bad_update": bad_update, "gone": gone, "refused": refused, "unknown": unknown, "bounded": bounded_stored, "ended": ended_stored, "made": len(client.crons.list()["crons"]) - before}))
`;
  const run = spawnSync("python3", ["-I", "-c", program], {
    encoding: "utf8", timeout: 60_000,
    env: { PATH: process.env.PATH ?? "/usr/bin:/bin", OMEGA_PY_CLIENT: PYTHON_CLIENT, OMEGA_URL: url, OMEGA_TOKEN: TOKEN, OMEGA_END_TIME: END_TIME, OMEGA_IMPOSSIBLE_DAY: IMPOSSIBLE_DAY }
  });
  assert.equal(run.status, 0, `exit ${run.status}\nstdout:\n${run.stdout}\nstderr:\n${run.stderr}\nserver:\n${serveLog}`);
  const out = JSON.parse(run.stdout.trim().split("\n").at(-1));
  assert.equal(out.stored.schedule, "0 9 1 1 *");
  assert.equal(out.stored.timezone, "Europe/Berlin");
  assert.equal(out.stored.entry, "support");
  assert.equal(out.stored.threadId, null);
  assert.equal(out.updated, true);
  assert.match(out.bad_update, /stream_mode/);
  assert.equal(out.gone, 404);
  assert.equal(out.bounded.endTime, END_TIME);
  assert.notEqual(out.bounded.nextRunAt, null);
  assert.ok(Date.parse(out.bounded.nextRunAt) < Date.parse(END_TIME));
  assert.equal(out.ended.nextRunAt, null, "no firing is due at or after the end time");
  assert.notEqual(out.refused, "accepted", "an endTime that is not a real day is refused");
  assert.match(out.unknown, /no_such_keyword/);
  assert.equal(out.made, 0, "a refused keyword makes no cron");
});
