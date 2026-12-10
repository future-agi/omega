// threads.search, list and count by ids, and search and list with select, through both clients against a real
// `omega serve` of a copy of the keyless support-bot project on 127.0.0.1. Of three threads, a search by two ids finds
// only those two, count agrees, and select returns only the named fields with id. No API key, no model call. Needs a
// built checkout (pnpm install && pnpm build) and python3.
// Run: node --test packages/sdk/examples/thread-ids-select.test.mjs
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
import { Client } from "../dist/langgraph/index.js";

const REPO = fileURLToPath(new URL("../../../", import.meta.url));
const CLI = join(REPO, "packages/cli/dist/index.js");
const SOURCE_PROJECT = join(REPO, "examples/docs/deploy/omega-deploy/support-bot");
const PYTHON_CLIENT = join(REPO, "sdks/python/omega_client/src");
const TOKEN = randomBytes(32).toString("base64url");
const DIGEST = createHash("sha256").update(TOKEN).digest("hex");
const NONCE = randomBytes(6).toString("hex");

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
  root = mkdtempSync(join(tmpdir(), "omega-thread-ids-select-"));
  // Inside the checkout so the copied agent resolves @omega/core from the workspace.
  const scratch = join(REPO, ".omega");
  mkdirSync(scratch, { recursive: true });
  project = mkdtempSync(join(scratch, "thread-ids-select-project-"));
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

test("the JavaScript client lists, searches and counts threads by ids and selects their fields", { timeout: 120_000 }, async () => {
  const client = new Client({ apiUrl: url, apiKey: TOKEN });
  const made = [];
  for (const name of [`js a ${NONCE}`, `js b ${NONCE}`, `js c ${NONCE}`]) made.push(await client.threads.create({ name, metadata: { suite: `js-${NONCE}` } }));
  const ids = [made[0].id, made[2].id];
  const found = await client.threads.search({ ids: [...ids, made[0].id], sortBy: "name", sortOrder: "asc" });
  assert.ok(found.length === 2 && Array.isArray(found), "LangGraph's search is a real array of threads");
  assert.deepEqual(found.map((thread) => thread.id), ids, serveLog);
  assert.equal(await client.threads.count({ ids }), 2);
  assert.equal(await client.threads.count({ ids: [made[1].id, "thread_missing_js"] }), 1, "an unknown id is absent");
  const selected = await client.threads.list({ ids, select: ["name", "status"], sort: "name", order: "asc" });
  assert.deepEqual(selected.threads, [
    { id: made[0].id, name: `js a ${NONCE}`, status: "idle" }, { id: made[2].id, name: `js c ${NONCE}`, status: "idle" }
  ]);
  assert.equal(selected.total, 2);
  // Without ids, the same filter lists all three.
  assert.equal((await client.threads.search({ metadata: { suite: `js-${NONCE}` } })).length, 3);
  await assert.rejects(client.threads.search({ ids: ["a,b"] }), (error) => error.code === "invalid_request" && error.status === null);
});

test("the Python client lists, searches and counts the same way against the same server", () => {
  const program = `
import json, os, sys
sys.path.insert(0, os.environ["OMEGA_PY_CLIENT"])
from omega_client import connect, RemoteAgentError
client = connect(os.environ["OMEGA_URL"], os.environ["OMEGA_TOKEN"])
nonce = os.environ["OMEGA_NONCE"]
made = [client.threads.create({"name": "py " + letter + " " + nonce, "metadata": {"suite": "py-" + nonce}}) for letter in "abc"]
ids = [made[0]["id"], made[2]["id"]]
found = client.threads.search(ids=ids + [made[0]["id"]], sort_by="name", sort_order="asc")
page = client.threads.list(ids=ids + [made[0]["id"]], sort="name", order="asc")
selected = client.threads.search(ids=tuple(ids), select=["name", "status"], sort_by="name", sort_order="asc")
selected_page = client.threads.list(ids=tuple(ids), select=["name", "status"], sort="name", order="asc")
try:
    client.threads.search(select=["bogus"])
    refused = "accepted"
except RemoteAgentError as error:
    refused = [error.status, error.code]
print(json.dumps({"ids": ids, "names": [thread["name"] for thread in made],
                  "is_list": isinstance(found, list), "found": [thread["id"] for thread in found], "total": page["total"],
                  "selected": selected, "selected_total": selected_page["total"],
                  "counts": [client.threads.count(ids=ids), client.threads.count(ids=[made[1]["id"], "thread_missing_py"]),
                             client.threads.count(metadata={"suite": "py-" + nonce})],
                  "refused": refused}))
`;
  const run = spawnSync("python3", ["-I", "-c", program], {
    encoding: "utf8", timeout: 90_000,
    env: { PATH: process.env.PATH ?? "/usr/bin:/bin", OMEGA_PY_CLIENT: PYTHON_CLIENT, OMEGA_URL: url, OMEGA_TOKEN: TOKEN, OMEGA_NONCE: NONCE }
  });
  assert.equal(run.status, 0, `exit ${run.status}\nstdout:\n${run.stdout}\nstderr:\n${run.stderr}\nserver:\n${serveLog}`);
  const out = JSON.parse(run.stdout.trim().split("\n").at(-1));
  assert.equal(out.is_list, true, "LangGraph's search is a list of threads");
  assert.deepEqual(out.found, out.ids, serveLog);
  assert.equal(out.total, 2, "list keeps the page and its total");
  assert.deepEqual(out.selected, [
    { id: out.ids[0], name: out.names[0], status: "idle" }, { id: out.ids[1], name: out.names[2], status: "idle" }
  ]);
  assert.equal(out.selected_total, 2);
  assert.deepEqual(out.counts, [2, 1, 3]);
  assert.deepEqual(out.refused, [null, "invalid_request"]);
});
