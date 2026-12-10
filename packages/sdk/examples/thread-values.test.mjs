// threads.search values and extract, and threads.count values, through both clients against a real `omega serve` of
// a copy of the keyless support-bot project on 127.0.0.1. Two threads run on different inputs, so their state values
// differ; a search by one thread's values finds only it, count agrees, and extract returns its input. No API key, no
// model call. Needs a built checkout (pnpm install && pnpm build) and python3.
// Run: node --test packages/sdk/examples/thread-values.test.mjs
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
  root = mkdtempSync(join(tmpdir(), "omega-thread-values-"));
  // Inside the checkout so the copied agent resolves @omega/core from the workspace.
  const scratch = join(REPO, ".omega");
  mkdirSync(scratch, { recursive: true });
  project = mkdtempSync(join(scratch, "thread-values-project-"));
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

test("the JavaScript client searches and counts threads by their state values and extracts a field", { timeout: 120_000 }, async () => {
  const client = new Client({ apiUrl: url, apiKey: TOKEN });
  const bounded = () => ({ signal: AbortSignal.timeout(30_000) });
  const asked = { billing: `js billing ${NONCE}`, shipping: `js shipping ${NONCE}` };
  const billing = await client.threads.create({ name: "js billing" });
  const shipping = await client.threads.create({ name: "js shipping" });
  assert.equal((await client.runs.wait({ entry: "support", input: asked.billing }, { threadId: billing.id, ...bounded() })).status, "succeeded", serveLog);
  assert.equal((await client.runs.wait({ entry: "support", input: asked.shipping }, { threadId: shipping.id, ...bounded() })).status, "succeeded", serveLog);
  // The values a search compares are the ones getState returns.
  const { state } = await client.threads.getState(billing.id);
  assert.equal(state?.values?.input, asked.billing, JSON.stringify(state?.values));

  const found = await client.threads.search({ values: { input: asked.billing }, extract: { asked: "input", missing: "input.none" } });
  assert.deepEqual(found.map((thread) => thread.id), [billing.id], "only the thread whose state holds the value");
  assert.deepEqual(found[0].extracted, { asked: asked.billing, missing: null });
  assert.equal(await client.threads.count({ values: { input: asked.billing } }), 1);
  assert.equal(await client.threads.count({ values: { input: asked.shipping } }), 1);
  assert.equal(await client.threads.count({ values: { input: `js nobody ${NONCE}` } }), 0);

  await assert.rejects(client.threads.search({ extract: { "bad alias": "input" } }),
    (error) => error.status === 400 && error.code === "invalid_request", "the server refuses a malformed alias");
  await assert.rejects(client.threads.count({ extract: { asked: "input" } }), (error) => error.code === "invalid_request" && error.status === null);
});

test("the Python client searches and counts the same way against the same server", () => {
  const program = `
import json, os, sys
sys.path.insert(0, os.environ["OMEGA_PY_CLIENT"])
from omega_client import connect, RemoteAgentError
client = connect(os.environ["OMEGA_URL"], os.environ["OMEGA_TOKEN"])
nonce = os.environ["OMEGA_NONCE"]
asked = {"billing": "py billing " + nonce, "shipping": "py shipping " + nonce}
billing = client.threads.create({"name": "py billing"})
shipping = client.threads.create({"name": "py shipping"})
runs = [client.runs.wait({"entry": "support", "input": asked["billing"]}, thread_id=billing["id"])["status"],
        client.runs.wait({"entry": "support", "input": asked["shipping"]}, thread_id=shipping["id"])["status"]]
found = client.threads.search(values={"input": asked["billing"]}, extract={"asked": "input", "missing": "input.none"})
page = client.threads.list(values={"input": asked["billing"]}, extract={"asked": "input", "missing": "input.none"})
try:
    client.threads.search(extract={"bad alias": "input"})
    refused = "accepted"
except RemoteAgentError as error:
    refused = [error.status, error.code]
print(json.dumps({"ids": [billing["id"], shipping["id"]], "asked": asked, "runs": runs,
                  "found": [thread["id"] for thread in found], "total": page["total"],
                  "extracted": [thread.get("extracted") for thread in found],
                  "counts": [client.threads.count(values={"input": asked["billing"]}), client.threads.count(values={"input": asked["shipping"]}),
                             client.threads.count(values={"input": "py nobody " + nonce})],
                  "refused": refused}))
`;
  const run = spawnSync("python3", ["-I", "-c", program], {
    encoding: "utf8", timeout: 90_000,
    env: { PATH: process.env.PATH ?? "/usr/bin:/bin", OMEGA_PY_CLIENT: PYTHON_CLIENT, OMEGA_URL: url, OMEGA_TOKEN: TOKEN, OMEGA_NONCE: NONCE }
  });
  assert.equal(run.status, 0, `exit ${run.status}\nstdout:\n${run.stdout}\nstderr:\n${run.stderr}\nserver:\n${serveLog}`);
  const out = JSON.parse(run.stdout.trim().split("\n").at(-1));
  const [billing] = out.ids;
  assert.deepEqual(out.runs, ["succeeded", "succeeded"], serveLog);
  assert.deepEqual(out.found, [billing], "only the thread whose state holds the value");
  assert.equal(out.total, 1);
  assert.deepEqual(out.extracted, [{ asked: out.asked.billing, missing: null }]);
  assert.deepEqual(out.counts, [1, 1, 0]);
  assert.deepEqual(out.refused, [400, "invalid_request"]);
});
