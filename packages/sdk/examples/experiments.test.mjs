// Experiments through both clients against a real `omega serve` of a copy of the keyless support-bot project on
// 127.0.0.1 (its entry runs the echo model). No API key, no model call. Needs a built checkout (pnpm install && pnpm build)
// and python3.
// Run: node --test packages/sdk/examples/experiments.test.mjs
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
  root = mkdtempSync(join(tmpdir(), "omega-experiments-"));
  // Inside the checkout so the copied agent resolves @omega/core from the workspace.
  const scratch = join(REPO, ".omega");
  mkdirSync(scratch, { recursive: true });
  project = mkdtempSync(join(scratch, "experiments-project-"));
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

async function waitDone(client, id) {
  const deadline = Date.now() + 60_000;
  for (;;) {
    const experiment = await client.experiments.get(id);
    if (experiment.status !== "running") return experiment;
    assert.ok(Date.now() < deadline, `experiment ${id} still running:\n${serveLog}`);
    await sleep(100);
  }
}

test("the JavaScript client starts, reads, lists and compares experiments, and a refusal keeps its status and code", async () => {
  const client = connect(url, { token: TOKEN });
  for (const input of ["where is my order", "refund please"]) await client.request("POST", "/studio/v1/datasets/js-questions/rows", { body: { input: { message: input } } });
  const started = await client.experiments.start({ dataset: "js-questions", entry: "support", name: "js first" });
  assert.equal(started.name, "js first");
  assert.equal(started.total, 2);
  const first = await waitDone(client, started.id);
  assert.equal(first.status, "completed", serveLog);
  assert.equal(first.results.length, 2);
  assert.ok(first.results.every((result) => result.status === "scored" && typeof result.runId === "string"), JSON.stringify(first.results));
  const second = await waitDone(client, (await client.experiments.start({ dataset: "js-questions", entry: "support", name: "js second" })).id);
  const list = await client.experiments.list({ dataset: "js-questions" });
  assert.deepEqual(list.experiments.map((item) => item.id), [second.id, first.id], "newest first");
  assert.deepEqual((await client.experiments.list({ entry: "no-such-entry" })).experiments, []);
  const comparison = await client.experiments.compare(second.id, first.id);
  assert.equal(comparison.baselineId, first.id);
  assert.equal(comparison.candidateId, second.id);
  assert.equal(comparison.rows.length, 2);
  const keyed = { dataset: "js-questions", entry: "support", name: "js keyed" };
  const once = await client.experiments.start(keyed, { idempotencyKey: "js-start-1" });
  const again = await client.experiments.start(keyed, { idempotencyKey: "js-start-1" });
  assert.equal(again.id, once.id, "the same key and body answers the first experiment");
  await waitDone(client, once.id);
  assert.notEqual((await client.experiments.start(keyed, { idempotencyKey: "js-start-2" })).id, once.id, "a new key starts a new experiment");
  await assert.rejects(client.experiments.start({ dataset: "no-such-dataset", entry: "support" }), (error) => error.status === 404 && typeof error.code === "string" && error.code !== "invalid_request", serveLog);
  await assert.rejects(client.experiments.get("exp_missing"), (error) => error.status === 404);
  await assert.rejects(client.experiments.start({ dataset: "", entry: "support" }), (error) => error.status === null && error.code === "invalid_request");
});

test("the Python client does the same against the same server", () => {
  const program = `
import json, os, sys, time
sys.path.insert(0, os.environ["OMEGA_PY_CLIENT"])
from omega_client import connect, RemoteAgentError
client = connect(os.environ["OMEGA_URL"], os.environ["OMEGA_TOKEN"])
for text in ("where is my order", "refund please"):
    client.request("POST", "/studio/v1/datasets/py-questions/rows", {"input": {"message": text}})
def finish(experiment_id):
    deadline = time.time() + 60
    while True:
        experiment = client.experiments.get(experiment_id)
        if experiment["status"] != "running":
            return experiment
        assert time.time() < deadline, "still running"
        time.sleep(0.1)
started = client.experiments.start({"dataset": "py-questions", "entry": "support", "name": "py first"})
first = finish(started["id"])
second = finish(client.experiments.start({"dataset": "py-questions", "entry": "support", "name": "py second"})["id"])
listed = client.experiments.list(dataset="py-questions")
comparison = client.experiments.compare(second["id"], first["id"])
keyed = {"dataset": "py-questions", "entry": "support", "name": "py keyed"}
once = client.experiments.start(keyed, idempotency_key="py-start-1")
again = client.experiments.start(keyed, idempotency_key="py-start-1")
other = client.experiments.start(keyed, idempotency_key="py-start-2")
def refusal(call):
    try:
        call()
        return "accepted"
    except RemoteAgentError as error:
        return [error.status, error.code]
print(json.dumps({"started": [started["name"], started["total"]], "first": [first["status"], len(first["results"]), [r["status"] for r in first["results"]]],
                  "order": [e["id"] for e in listed["experiments"]], "ids": [first["id"], second["id"]],
                  "keyed": [again["id"] == once["id"], other["id"] != once["id"]],
                  "none": client.experiments.list(entry="no-such-entry")["experiments"],
                  "comparison": [comparison["baselineId"], comparison["candidateId"], len(comparison["rows"])],
                  "unknown_dataset": refusal(lambda: client.experiments.start({"dataset": "no-such-dataset", "entry": "support"})),
                  "missing": refusal(lambda: client.experiments.get("exp_missing")),
                  "empty": refusal(lambda: client.experiments.start({"dataset": "", "entry": "support"}))}))
`;
  const run = spawnSync("python3", ["-I", "-c", program], {
    encoding: "utf8", timeout: 120_000,
    env: { PATH: process.env.PATH ?? "/usr/bin:/bin", OMEGA_PY_CLIENT: PYTHON_CLIENT, OMEGA_URL: url, OMEGA_TOKEN: TOKEN }
  });
  assert.equal(run.status, 0, `exit ${run.status}\nstdout:\n${run.stdout}\nstderr:\n${run.stderr}\nserver:\n${serveLog}`);
  const out = JSON.parse(run.stdout.trim().split("\n").at(-1));
  assert.deepEqual(out.started, ["py first", 2]);
  assert.deepEqual(out.first, ["completed", 2, ["scored", "scored"]]);
  assert.deepEqual(out.order, [out.ids[1], out.ids[0]]);
  assert.deepEqual(out.keyed, [true, true], "a repeated key answers the first experiment; a new key starts another");
  assert.deepEqual(out.none, []);
  assert.deepEqual(out.comparison, [out.ids[0], out.ids[1], 2]);
  assert.equal(out.unknown_dataset[0], 404);
  assert.notEqual(out.unknown_dataset[1], "invalid_request");
  assert.equal(out.missing[0], 404);
  assert.deepEqual(out.empty, [null, "invalid_request"]);
});
