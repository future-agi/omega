// Thread ttl, graph id and metadata keywords through both clients against a real `omega serve` of a copy of the keyless
// support-bot project on 127.0.0.1. No API key, no model call, no run. Needs a built checkout (pnpm install && pnpm build)
// and python3.
// Run: node --test packages/sdk/examples/thread-ttl.test.mjs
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
const ENTRY = "support";
const TOKEN = randomBytes(32).toString("base64url");
const DIGEST = createHash("sha256").update(TOKEN).digest("hex");
const CALL_MS = 15_000;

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

/** The call's answer, or a failure once CALL_MS pass without one. */
async function bounded(promise, what) {
  let timer;
  const timeout = new Promise((_resolve, reject) => {
    timer = setTimeout(() => reject(new Error(`${what} did not answer within ${CALL_MS} ms\n${serveLog}`)), CALL_MS);
  });
  try { return await Promise.race([promise, timeout]); } finally { clearTimeout(timer); }
}

before(async () => {
  root = mkdtempSync(join(tmpdir(), "omega-thread-ttl-"));
  // Inside the checkout so the copied agent resolves @omega/core from the workspace.
  const scratch = join(REPO, ".omega");
  mkdirSync(scratch, { recursive: true });
  project = mkdtempSync(join(scratch, "thread-ttl-project-"));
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

test("the JavaScript client sets, reads, changes and clears a thread ttl, and creates with graphId and metadata", async () => {
  const client = connect(url, { token: TOKEN });
  const minutes = await bounded(client.threads.create({ name: "js minutes", ttl: 30 }), "create with ttl minutes");
  assert.deepEqual(minutes.ttl, { strategy: "delete", ttlMinutes: 30 }, serveLog);
  assert.deepEqual((await bounded(client.threads.get(minutes.id), "get")).ttl, { strategy: "delete", ttlMinutes: 30 });

  const mapping = await bounded(client.threads.create({ name: "js mapping", ttl: { strategy: "delete", ttl: 45 } }), "create with ttl mapping");
  assert.deepEqual((await bounded(client.threads.get(mapping.id), "get")).ttl, { strategy: "delete", ttlMinutes: 45 });

  const changed = await bounded(client.threads.update(minutes.id, { ttl: 90 }), "update ttl minutes");
  assert.deepEqual(changed.ttl, { strategy: "delete", ttlMinutes: 90 });
  await bounded(client.threads.update(minutes.id, { ttl: { strategy: "delete", ttl: 120 } }), "update ttl mapping");
  assert.deepEqual((await bounded(client.threads.get(minutes.id), "get")).ttl, { strategy: "delete", ttlMinutes: 120 });
  await bounded(client.threads.update(minutes.id, { ttl: null }), "clear ttl");
  assert.equal(Object.hasOwn(await bounded(client.threads.get(minutes.id), "get"), "ttl"), false, "a cleared ttl is gone from the view");

  const bound = await bounded(client.threads.create({ graphId: ENTRY, metadata: { team: "js" } }), "create with graphId");
  const read = await bounded(client.threads.get(bound.id), "get");
  assert.equal(read.entryId, ENTRY);
  assert.deepEqual(read.metadata, { team: "js" });

  // Refused by the client: no thread is created, and the refused update leaves the ttl as it was.
  const before = await bounded(client.threads.count(), "count before the refusals");
  await assert.rejects(bounded(client.threads.create({ ttl: 0 }), "refused create"), (error) => error.code === "invalid_request");
  await assert.rejects(bounded(client.threads.update(mapping.id, { ttl: { strategy: "archive", ttl: 5 } }), "refused update"),
    (error) => error.code === "invalid_request");
  assert.equal(await bounded(client.threads.count(), "count after the refusals"), before, "a refused create creates nothing");
  assert.deepEqual((await bounded(client.threads.get(mapping.id), "get")).ttl, { strategy: "delete", ttlMinutes: 45 }, "a refused update changes nothing");
});

test("the Python client does the same against the same server", () => {
  const program = `
import json, os, sys
sys.path.insert(0, os.environ["OMEGA_PY_CLIENT"])
from omega_client import connect
client = connect(os.environ["OMEGA_URL"], os.environ["OMEGA_TOKEN"], timeout=15)
out = {}
minutes = client.threads.create({"name": "py minutes"}, ttl=30)
out["created"] = minutes.get("ttl")
out["read"] = client.threads.get(minutes["id"]).get("ttl")
mapping = client.threads.create(ttl={"strategy": "delete", "ttl": 45})
out["mapping"] = client.threads.get(mapping["id"]).get("ttl")
out["changed"] = client.threads.update(minutes["id"], ttl=90).get("ttl")
client.threads.update(minutes["id"], ttl={"strategy": "delete", "ttl": 120})
out["changed_mapping"] = client.threads.get(minutes["id"]).get("ttl")
client.threads.update(minutes["id"], {"ttl": None})
out["cleared"] = "ttl" in client.threads.get(minutes["id"])
bound = client.threads.create(graph_id=os.environ["OMEGA_ENTRY"], metadata={"team": "py"})
read = client.threads.get(bound["id"])
out["bound"] = [read["entryId"], read["metadata"]]
refused = []
for call in (lambda: client.threads.create(ttl=0), lambda: client.threads.create(supersteps=[]),
             lambda: client.threads.update(mapping["id"], ttl={"strategy": "archive", "ttl": 5})):
    try:
        call()
        refused.append("accepted")
    except ValueError:
        refused.append("ValueError")
out["refused"] = refused
out["unchanged"] = client.threads.get(mapping["id"]).get("ttl")
print(json.dumps(out))
`;
  const run = spawnSync("python3", ["-I", "-c", program], {
    encoding: "utf8", timeout: 60_000,
    env: { PATH: process.env.PATH ?? "/usr/bin:/bin", OMEGA_PY_CLIENT: PYTHON_CLIENT, OMEGA_URL: url, OMEGA_TOKEN: TOKEN, OMEGA_ENTRY: ENTRY }
  });
  assert.equal(run.status, 0, `exit ${run.status}\nstdout:\n${run.stdout}\nstderr:\n${run.stderr}\nserver:\n${serveLog}`);
  const out = JSON.parse(run.stdout.trim().split("\n").at(-1));
  assert.deepEqual(out, {
    created: { strategy: "delete", ttlMinutes: 30 },
    read: { strategy: "delete", ttlMinutes: 30 },
    mapping: { strategy: "delete", ttlMinutes: 45 },
    changed: { strategy: "delete", ttlMinutes: 90 },
    changed_mapping: { strategy: "delete", ttlMinutes: 120 },
    cleared: false,
    bound: [ENTRY, { team: "py" }],
    refused: ["ValueError", "ValueError", "ValueError"],
    unchanged: { strategy: "delete", ttlMinutes: 45 }
  });
});
