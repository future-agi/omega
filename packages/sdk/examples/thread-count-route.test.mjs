// threads.count through both clients against a real `omega serve` of a copy of the keyless support-bot project on
// 127.0.0.1: the filters reach the server's count route and the answers match the list totals. No API key, no model call. Needs a built checkout (pnpm install && pnpm build) and python3.
// Run: node --test packages/sdk/examples/thread-count-route.test.mjs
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
  root = mkdtempSync(join(tmpdir(), "omega-thread-count-"));
  // Inside the checkout so the copied agent resolves @omega/core from the workspace.
  const scratch = join(REPO, ".omega");
  mkdirSync(scratch, { recursive: true });
  project = mkdtempSync(join(scratch, "thread-count-project-"));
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

test("the JavaScript client counts through the count route and agrees with the list totals", async () => {
  const client = connect(url, { token: TOKEN });
  const tag = `js${randomBytes(3).toString("hex")}`;
  const a1 = await client.threads.create({ name: `${tag} alpha`, metadata: { team: `${tag}-a` } });
  const a2 = await client.threads.create({ name: `${tag} beta`, metadata: { team: `${tag}-a` } });
  await client.threads.create({ name: `${tag} gamma`, metadata: { team: `${tag}-b` } });

  assert.equal(await client.threads.count({ metadata: { team: `${tag}-a` } }), 2, serveLog);
  assert.equal(await client.threads.count({ search: tag }), 3);
  assert.equal(await client.threads.count({ search: tag, ids: [a1.id, a2.id] }), 2);
  assert.equal(await client.threads.count({ ids: [a1.id, "thread_missing_js"] }), 1);
  assert.equal(await client.threads.count({ search: `${tag}-nothing` }), 0);
  const all = await client.threads.count();
  assert.equal(all, (await client.threads.list({ limit: 1 })).total, "an empty filter counts every thread");

  await assert.rejects(client.threads.count({ status: "unheard-of" }), (error) => error.status === 400 && error.code === "invalid_request");
  await assert.rejects(client.threads.count({ limit: 5 }), (error) => error.code === "invalid_request");
});

test("the Python client counts against the same server", () => {
  const program = `
import json, os, sys
sys.path.insert(0, os.environ["OMEGA_PY_CLIENT"])
from omega_client import connect, RemoteAgentError
client = connect(os.environ["OMEGA_URL"], os.environ["OMEGA_TOKEN"])
tag = os.environ["TAG"]
a1 = client.threads.create({"name": tag + " alpha", "metadata": {"team": tag + "-a"}})
a2 = client.threads.create({"name": tag + " beta", "metadata": {"team": tag + "-a"}})
client.threads.create({"name": tag + " gamma", "metadata": {"team": tag + "-b"}})
out = {
  "team": client.threads.count(metadata={"team": tag + "-a"}),
  "search": client.threads.count(search=tag),
  "ids": client.threads.count(search=tag, ids=[a1["id"], a2["id"]]),
  "none": client.threads.count(search=tag + "-nothing"),
  "all": client.threads.count(), "listed": client.threads.list(limit=1)["total"],
}
try:
    client.threads.count(status="unheard-of")
    out["refusal"] = "accepted"
except RemoteAgentError as error:
    out["refusal"] = [error.status, error.code]
try:
    client.threads.count(limit=5)
    out["limit"] = "accepted"
except ValueError:
    out["limit"] = "ValueError"
print(json.dumps(out))
`;
  const run = spawnSync("python3", ["-I", "-c", program], {
    encoding: "utf8", timeout: 60_000,
    env: { PATH: process.env.PATH ?? "/usr/bin:/bin", OMEGA_PY_CLIENT: PYTHON_CLIENT, OMEGA_URL: url, OMEGA_TOKEN: TOKEN, TAG: `py${randomBytes(3).toString("hex")}` }
  });
  assert.equal(run.status, 0, `exit ${run.status}\nstdout:\n${run.stdout}\nstderr:\n${run.stderr}\nserver:\n${serveLog}`);
  const out = JSON.parse(run.stdout.trim().split("\n").at(-1));
  assert.deepEqual([out.team, out.search, out.ids, out.none], [2, 3, 2, 0]);
  assert.equal(out.all, out.listed);
  assert.deepEqual(out.refusal, [400, "invalid_request"]);
  assert.equal(out.limit, "ValueError");
});
