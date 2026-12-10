// Datasets through both clients against a real `omega serve` of a copy of the keyless support-bot project on
// 127.0.0.1 (its echo model needs no API key). Each client keeps a run's step as a row, previews it, adds, edits and
// removes rows, deletes the dataset, and meets one server refusal. Needs a built checkout (pnpm install && pnpm build)
// and python3.
// Run: node --test packages/sdk/examples/datasets.test.mjs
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
  root = mkdtempSync(join(tmpdir(), "omega-datasets-"));
  // Inside the checkout so the copied agent resolves @omega/core from the workspace.
  const scratch = join(REPO, ".omega");
  mkdirSync(scratch, { recursive: true });
  project = mkdtempSync(join(scratch, "datasets-project-"));
  cpSync(SOURCE_PROJECT, project, { recursive: true });
  const manifest = JSON.parse(readFileSync(join(project, "omega.studio.json"), "utf8"));
  writeFileSync(join(project, "omega.studio.json"), JSON.stringify(manifest, null, 2));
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

test("the JavaScript client keeps, previews, edits and removes rows, and meets a refusal", async () => {
  const client = connect(url, { token: TOKEN });
  const name = "js-set";
  assert.equal((await client.datasets.list()).datasets.some((item) => item.name === name), false);

  const run = await client.runs.wait({ entry: "support", input: "Where is order 7?" });
  const step = run.steps.find((item) => item.nodeId !== "input") ?? run.steps[0];
  const preview = await client.runs.testRow(run.id, { nodeId: step.nodeId, superstep: step.superstep });
  assert.equal(preview.source.runId, run.id, serveLog);
  assert.equal(preview.input, "Where is order 7?");

  const kept = await client.datasets.addRow(name, { step: { runId: run.id, nodeId: step.nodeId } });
  assert.equal(kept.rows, 1);
  assert.equal(kept.row.source.runId, run.id);
  const typed = await client.datasets.addRow(name, { input: "typed", output: "reference" });
  assert.equal(typed.rows, 2);

  const edited = await client.datasets.updateRow(name, typed.row.id, { output: null });
  assert.deepEqual([edited.row.input, edited.row.output, edited.row.id], ["typed", null, typed.row.id]);

  const dataset = await client.datasets.get(name);
  assert.deepEqual(dataset.rows.map((row) => row.id), [kept.row.id, typed.row.id]);
  assert.equal((await client.datasets.list()).datasets.find((item) => item.name === name).rows, 2);

  const removed = await client.datasets.deleteRow(name, kept.row.id);
  assert.deepEqual([removed.rowId, removed.rows], [kept.row.id, 1]);
  await assert.rejects(client.datasets.deleteRow(name, kept.row.id), (error) => error.status === 404);

  assert.deepEqual(await client.datasets.delete(name), { protocol: "studio-datasets/1", dataset: name, rows: 1 });
  await assert.rejects(client.datasets.get(name), (error) => error.status === 404 && typeof error.code === "string");
  await assert.rejects(client.datasets.addRow(name, { step: { runId: "run_missing", nodeId: "x" } }), (error) => error.status === 404);
  assert.equal((await client.datasets.list()).datasets.some((item) => item.name === name), false, "a refused add makes no dataset");
});

test("the Python client does the same against the same server", () => {
  const program = `
import json, os, sys
sys.path.insert(0, os.environ["OMEGA_PY_CLIENT"])
from omega_client import connect, RemoteAgentError
client = connect(os.environ["OMEGA_URL"], os.environ["OMEGA_TOKEN"])
name = "py-set"
run = client.runs.wait({"entry": "support", "input": "Where is order 9?"})
step = next((s for s in run["steps"] if s["nodeId"] != "input"), run["steps"][0])
preview = client.runs.test_row(run["id"], node_id=step["nodeId"], superstep=step["superstep"])
kept = client.datasets.add_row(name, {"step": {"runId": run["id"], "nodeId": step["nodeId"]}})
typed = client.datasets.add_row(name, {"input": "typed", "output": "reference"})
edited = client.datasets.update_row(name, typed["row"]["id"], {"output": None})
dataset = client.datasets.get(name)
listed = [d for d in client.datasets.list()["datasets"] if d["name"] == name]
removed = client.datasets.delete_row(name, kept["row"]["id"])
def status_of(call):
    try:
        call()
        return None
    except RemoteAgentError as error:
        return error.status
second_removal = status_of(lambda: client.datasets.delete_row(name, kept["row"]["id"]))
deleted = client.datasets.delete(name)
after_get = status_of(lambda: client.datasets.get(name))
missing_run = status_of(lambda: client.datasets.add_row(name, {"step": {"runId": "run_missing", "nodeId": "x"}}))
leftover = [d for d in client.datasets.list()["datasets"] if d["name"] == name]
print(json.dumps({"run": run["id"], "preview": preview, "kept": kept, "typed": typed, "edited": edited, "dataset": dataset,
                  "listed": listed, "removed": removed, "second_removal": second_removal, "deleted": deleted,
                  "after_get": after_get, "missing_run": missing_run, "leftover": leftover}))
`;
  const run = spawnSync("python3", ["-I", "-c", program], {
    encoding: "utf8", timeout: 60_000,
    env: { PATH: process.env.PATH ?? "/usr/bin:/bin", OMEGA_PY_CLIENT: PYTHON_CLIENT, OMEGA_URL: url, OMEGA_TOKEN: TOKEN }
  });
  assert.equal(run.status, 0, `exit ${run.status}\nstdout:\n${run.stdout}\nstderr:\n${run.stderr}\nserver:\n${serveLog}`);
  const out = JSON.parse(run.stdout.trim().split("\n").at(-1));
  assert.equal(out.preview.source.runId, out.run);
  assert.equal(out.preview.input, "Where is order 9?");
  assert.equal(out.kept.rows, 1);
  assert.equal(out.kept.row.source.runId, out.run);
  assert.equal(out.typed.rows, 2);
  assert.deepEqual([out.edited.row.input, out.edited.row.output], ["typed", null]);
  assert.deepEqual(out.dataset.rows.map((row) => row.id), [out.kept.row.id, out.typed.row.id]);
  assert.equal(out.listed[0].rows, 2);
  assert.deepEqual([out.removed.rowId, out.removed.rows], [out.kept.row.id, 1]);
  assert.equal(out.second_removal, 404);
  assert.deepEqual(out.deleted, { protocol: "studio-datasets/1", dataset: "py-set", rows: 1 });
  assert.equal(out.after_get, 404);
  assert.equal(out.missing_run, 404);
  assert.deepEqual(out.leftover, []);
});
