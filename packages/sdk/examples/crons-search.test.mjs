// Cron search and count through both clients against a real `omega serve` of a copy of the keyless support-bot
// project on 127.0.0.1. Each client creates crons (three on its own thread, one of them paused, and one unbound); then
// both clients ask the same searches and counts and must agree. Schedules are far enough out that nothing fires.
// No API key, no model call. Needs a built checkout (pnpm install && pnpm build) and python3.
// Run: node --test packages/sdk/examples/crons-search.test.mjs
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
const REQUEST_MS = 10_000;

let root = "";
let project = "";
let url = "";
let serve;
let serveLog = "";
// Ids by role, filled by the create tests: { thread, hourly, daily, paused, unbound } for each client.
const made = {};

async function freePort() {
  const server = createServer();
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  await new Promise((resolve) => server.close(resolve));
  return port;
}

function runPython(program, extraEnv = {}) {
  const run = spawnSync("python3", ["-I", "-c", program], {
    encoding: "utf8", timeout: 60_000,
    env: { PATH: process.env.PATH ?? "/usr/bin:/bin", OMEGA_PY_CLIENT: PYTHON_CLIENT, OMEGA_URL: url, OMEGA_TOKEN: TOKEN, ...extraEnv }
  });
  assert.equal(run.status, 0, `exit ${run.status}\nstdout:\n${run.stdout}\nstderr:\n${run.stderr}\nserver:\n${serveLog}`);
  return JSON.parse(run.stdout.trim().split("\n").at(-1));
}

before(async () => {
  root = mkdtempSync(join(tmpdir(), "omega-crons-search-"));
  // Inside the checkout so the copied agent resolves @omega/core from the workspace.
  const scratch = join(REPO, ".omega");
  mkdirSync(scratch, { recursive: true });
  project = mkdtempSync(join(scratch, "crons-search-project-"));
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

// The same questions for both clients. Each answer is a list of ids (search) or a number (count).
function questions(own) {
  return [
    ["thread", "search", { threadId: own.thread, sortOrder: "asc" }],
    ["thread count", "count", { threadId: own.thread }],
    ["thread paused", "search", { threadId: own.thread, paused: true }],
    ["thread paused count", "count", { threadId: own.thread, paused: true }],
    ["thread active count", "count", { threadId: own.thread, paused: false }],
    ["next run asc", "search", { threadId: own.thread, sortBy: "next_run_at", sortOrder: "asc" }],
    ["next run desc", "search", { threadId: own.thread, sortBy: "nextRunAt", sortOrder: "desc" }],
    ["next run asc page", "search", { threadId: own.thread, sortBy: "next_run_at", sortOrder: "asc", limit: 1, offset: 1 }],
    ["every cron", "search", { sortBy: "created_at", sortOrder: "asc", limit: 150 }],
    ["every cron count", "count", {}],
    ["unbound", "search", { threadId: null, sortOrder: "asc" }],
    ["unbound count", "count", { threadId: null }],
    ["paused everywhere count", "count", { paused: true }],
    ["default order", "search", { limit: 3 }],
    ["oldest first", "search", { sortOrder: "asc", limit: 1 }]
  ];
}

async function askJs(own) {
  const client = connect(url, { token: TOKEN });
  const answers = {};
  for (const [label, kind, filter] of questions(own)) {
    const signal = AbortSignal.timeout(REQUEST_MS);
    answers[label] = kind === "count" ? await client.crons.count(filter, { signal })
      : (await client.crons.search(filter, { signal })).map((cron) => cron.id);
  }
  return answers;
}

function askPython(own) {
  const snake = (filter) => Object.fromEntries(Object.entries(filter).map(([key, value]) =>
    [{ threadId: "thread_id", sortBy: "sort_by", sortOrder: "sort_order" }[key] ?? key, value]));
  const asked = questions(own).map(([label, kind, filter]) => [label, kind, snake(filter)]);
  return runPython(`
import json, os, sys
sys.path.insert(0, os.environ["OMEGA_PY_CLIENT"])
from omega_client import connect
client = connect(os.environ["OMEGA_URL"], os.environ["OMEGA_TOKEN"], timeout=10)
answers = {}
for label, kind, filter in json.loads(os.environ["OMEGA_QUESTIONS"]):
    if kind == "count":
        answers[label] = client.crons.count(**filter)
    else:
        answers[label] = [cron["id"] for cron in client.crons.search(**filter)]
print(json.dumps(answers))
`, { OMEGA_QUESTIONS: JSON.stringify(asked) });
}

test("the JavaScript client creates three crons on a thread, one paused, and one unbound", async () => {
  const client = connect(url, { token: TOKEN });
  const signal = () => AbortSignal.timeout(REQUEST_MS);
  const thread = await client.threads.create({ metadata: { client: "js" } }, { signal: signal() });
  const hourly = await client.crons.createForThread(thread.id, { schedule: "0 * * * *", input: "js hourly" }, { signal: signal() });
  const daily = await client.crons.createForThread(thread.id, { schedule: "0 3 * * *", input: "js daily" }, { signal: signal() });
  const paused = await client.crons.createForThread(thread.id, { schedule: "0 4 * * 1", input: "js weekly" }, { signal: signal() });
  assert.equal((await client.crons.pause(paused.id, { signal: signal() })).paused, true, serveLog);
  const unbound = await client.crons.create({ schedule: "0 5 1 * *", input: "js monthly" }, { signal: signal() });
  assert.equal(unbound.threadId, null);
  made.js = { thread: thread.id, hourly: hourly.id, daily: daily.id, paused: paused.id, unbound: unbound.id };
});

test("the Python client creates the same shape of crons on its own thread", () => {
  made.py = runPython(`
import json, os, sys
sys.path.insert(0, os.environ["OMEGA_PY_CLIENT"])
from omega_client import connect
client = connect(os.environ["OMEGA_URL"], os.environ["OMEGA_TOKEN"], timeout=10)
thread = client.threads.create({"metadata": {"client": "py"}})
hourly = client.crons.create_for_thread(thread["id"], {"schedule": "0 * * * *", "input": "py hourly"})
daily = client.crons.create_for_thread(thread["id"], {"schedule": "0 3 * * *", "input": "py daily"})
paused = client.crons.create_for_thread(thread["id"], {"schedule": "0 4 * * 1", "input": "py weekly"})
assert client.crons.pause(paused["id"])["paused"] is True
unbound = client.crons.create({"schedule": "0 5 1 * *", "input": "py monthly"})
assert unbound["threadId"] is None
print(json.dumps({"thread": thread["id"], "hourly": hourly["id"], "daily": daily["id"],
                  "paused": paused["id"], "unbound": unbound["id"]}))
`);
});

for (const side of ["js", "py"]) {
  test(`both clients give the same answers about the ${side === "js" ? "JavaScript" : "Python"} client's crons`, async () => {
    const own = made[side];
    assert.ok(own !== undefined && made.js !== undefined && made.py !== undefined, "the create tests ran first");
    const js = await askJs(own);
    const py = askPython(own);
    assert.deepEqual(py, js, "the Python client answers as the JavaScript client does");

    // The server's createdAt order (ties broken by id), read back from the crons themselves: two creates can land
    // in the same millisecond, so the order of the create calls does not decide it.
    const listed = (await connect(url, { token: TOKEN }).crons.list({ signal: AbortSignal.timeout(REQUEST_MS) })).crons;
    const byCreated = [...listed].sort((a, b) => a.createdAt < b.createdAt ? -1 : a.createdAt > b.createdAt ? 1
      : a.id < b.id ? -1 : a.id > b.id ? 1 : 0).map((cron) => cron.id);
    const everyId = [made.js.hourly, made.js.daily, made.js.paused, made.js.unbound,
      made.py.hourly, made.py.daily, made.py.paused, made.py.unbound];
    assert.deepEqual([...byCreated].sort(), [...everyId].sort(), "the list holds every cron the clients created");
    const inOrder = (ids) => byCreated.filter((id) => ids.includes(id));
    assert.deepEqual(js, {
      "thread": inOrder([own.hourly, own.daily, own.paused]),
      "thread count": 3,
      "thread paused": [own.paused],
      "thread paused count": 1,
      "thread active count": 2,
      // Hourly fires before 03:00 daily; a paused cron has no next run and sorts last in either order.
      "next run asc": [own.hourly, own.daily, own.paused],
      "next run desc": [own.daily, own.hourly, own.paused],
      "next run asc page": [own.daily],
      "every cron": byCreated,
      "every cron count": 8,
      "unbound": inOrder([made.js.unbound, made.py.unbound]),
      "unbound count": 2,
      "paused everywhere count": 2,
      // With no sortBy or sortOrder the server sorts by createdAt, newest first.
      "default order": byCreated.slice(-3).reverse(),
      "oldest first": byCreated.slice(0, 1)
    }, serveLog);
    // count agrees with what search returns for the same filter.
    assert.equal(js["thread count"], js.thread.length);
    assert.equal(js["thread paused count"], js["thread paused"].length);
    assert.equal(js["every cron count"], js["every cron"].length);
    assert.equal(js["unbound count"], js.unbound.length);
  });
}
