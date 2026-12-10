// assistants.getVersions / get_versions through both clients against a real `omega serve` of a copy of the keyless
// support-bot project on 127.0.0.1: the metadata filter, LangGraph's argument order in Python, and the server's refusal
// of an unknown assistant. No API key, no model call. Needs a built checkout (pnpm install && pnpm build) and python3.
// Run: node --test packages/sdk/examples/assistant-versions.test.mjs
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
  root = mkdtempSync(join(tmpdir(), "omega-assistant-versions-"));
  // Inside the checkout so the copied agent resolves @omega/core from the workspace.
  const scratch = join(REPO, ".omega");
  mkdirSync(scratch, { recursive: true });
  project = mkdtempSync(join(scratch, "assistant-versions-project-"));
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


// Three versions with their own metadata: 1 {team: a, tier: 1}, 2 {team: b}, 3 {team: a, tags: [x, y]}.
async function seed(client) {
  const created = await client.assistants.create("support", { name: "versions e2e", config: { metadata: { team: "a", tier: 1 } } });
  await client.assistants.createVersion(created.id, { config: { metadata: { team: "b" } } });
  await client.assistants.createVersion(created.id, { config: { metadata: { team: "a", tags: ["x", "y"] } } });
  return created.id;
}

test("the JavaScript client filters versions on their own metadata, then pages, and the server refuses an unknown assistant", async () => {
  const client = connect(url, { token: TOKEN });
  const id = await seed(client);
  const numbers = async (options) => (await client.assistants.getVersions(id, options)).map((item) => item.version);
  assert.deepEqual(await numbers({}), [3, 2, 1], serveLog);
  assert.deepEqual(await numbers({ metadata: { team: "a" } }), [3, 1]);
  assert.deepEqual(await numbers({ metadata: { team: "a", tier: 1 } }), [1]);
  assert.deepEqual(await numbers({ metadata: { tags: ["x", "y"] } }), [3]);
  assert.deepEqual(await numbers({ metadata: { team: "a" }, limit: 1, offset: 1 }), [1]);
  assert.deepEqual(await numbers({ metadata: { team: "c" } }), []);
  await assert.rejects(client.assistants.getVersions(id, { metadata: [] }), (error) => error.code === "invalid_request");
  await assert.rejects(client.assistants.getVersions("preset_missing_js"), (error) => error.status === 404);
});

test("the Python client takes LangGraph's argument order against the same server", () => {
  const program = `
import json, os, sys
sys.path.insert(0, os.environ["OMEGA_PY_CLIENT"])
from omega_client import connect, RemoteAgentError
client = connect(os.environ["OMEGA_URL"], os.environ["OMEGA_TOKEN"])
created = client.assistants.create("support", {"name": "versions py", "config": {"metadata": {"team": "a", "tier": 1}}})
client.assistants.create_version(created["id"], {"config": {"metadata": {"team": "b"}}})
client.assistants.create_version(created["id"], {"config": {"metadata": {"team": "a", "tags": ["x", "y"]}}})
numbers = lambda *args, **kwargs: [item["version"] for item in client.assistants.get_versions(created["id"], *args, **kwargs)]
try:
    client.assistants.get_versions("preset_missing_py")
    missing = "accepted"
except RemoteAgentError as error:
    missing = error.status
try:
    client.assistants.get_versions(created["id"], ["team"])
    bad = "accepted"
except RemoteAgentError as error:
    bad = error.code
print(json.dumps({"all": numbers(), "team_a": numbers({"team": "a"}), "tier": numbers(metadata={"team": "a", "tier": 1}),
                  "tags": numbers({"tags": ["x", "y"]}), "paged": numbers({"team": "a"}, 1, 1),
                  "none": numbers({"team": "c"}), "missing": missing, "bad": bad}))
`;
  const run = spawnSync("python3", ["-I", "-c", program], {
    encoding: "utf8", timeout: 60_000,
    env: { PATH: process.env.PATH ?? "/usr/bin:/bin", OMEGA_PY_CLIENT: PYTHON_CLIENT, OMEGA_URL: url, OMEGA_TOKEN: TOKEN }
  });
  assert.equal(run.status, 0, `exit ${run.status}\nstdout:\n${run.stdout}\nstderr:\n${run.stderr}\nserver:\n${serveLog}`);
  assert.deepEqual(JSON.parse(run.stdout.trim().split("\n").at(-1)), {
    all: [3, 2, 1], team_a: [3, 1], tier: [1], tags: [3], paged: [1], none: [], missing: 404, bad: "invalid_request"
  });
});
