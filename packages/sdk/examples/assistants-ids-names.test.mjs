// LangGraph's assistant_id, if_exists, context, graph_id, name and description through both clients, against a real
// `omega serve` of a copy of the keyless support-bot project on 127.0.0.1. The copy's manifest gives `support` a context
// schema and adds `desk`, the same agent under a second entry id, so an assistant can move between them. No API key,
// no model call. Needs a built checkout (pnpm install && pnpm build) and python3.
// Run: node --test packages/sdk/examples/assistants-ids-names.test.mjs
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
  root = mkdtempSync(join(tmpdir(), "omega-assistant-ids-names-"));
  // Inside the checkout so the copied agent resolves @omega/core from the workspace.
  const scratch = join(REPO, ".omega");
  mkdirSync(scratch, { recursive: true });
  project = mkdtempSync(join(scratch, "assistant-ids-names-project-"));
  cpSync(SOURCE_PROJECT, project, { recursive: true });
  const contextSchema = {
    type: "object", properties: { tier: { type: "string", enum: ["free", "pro"] } }, required: ["tier"], additionalProperties: false
  };
  writeFileSync(join(project, "omega.studio.json"), `${JSON.stringify({
    name: "support-bot",
    entries: [
      { id: "support", kind: "agent", module: "./agent.ts", export: "support", contextSchema },
      { id: "desk", kind: "agent", module: "./agent.ts", export: "support", contextSchema }
    ]
  }, null, 2)}\n`);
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

const owners = (assistant) => assistant.versions.map((version) => [version.name, version.description, version.entryId]);

test("the JavaScript client creates under its own id, renames, moves and sets context", async () => {
  const client = connect(url, { token: TOKEN });
  const created = await client.assistants.create("support", {
    assistantId: "js-pro", ifExists: "raise", name: "js pro", description: "pro tier", context: { tier: "pro" }
  });
  assert.deepEqual([created.id, created.entryId, created.latestVersion], ["js-pro", "support", 1], serveLog);
  assert.deepEqual(created.versions[0].config, { context: { tier: "pro" } });

  await assert.rejects(client.assistants.create("support", { assistantId: "js-pro", ifExists: "raise", name: "again" }),
    (error) => error.status === 409 && error.code === "preset_exists");
  const kept = await client.assistants.create("support", { assistantId: "js-pro", ifExists: "do_nothing", name: "again" });
  assert.deepEqual([kept.name, kept.latestVersion], ["js pro", 1]);

  const renamed = await client.assistants.update("js-pro", { name: "js pro renamed", description: "now described", context: { tier: "free" } });
  assert.deepEqual([renamed.name, renamed.description, renamed.latestVersion], ["js pro renamed", "now described", 2]);
  assert.deepEqual(renamed.versions[1].config, { context: { tier: "free" } });
  const moved = await client.assistants.update("js-pro", { graphId: "desk" });
  assert.deepEqual([moved.entryId, moved.latestVersion], ["desk", 3]);
  assert.deepEqual((await client.assistants.list("desk")).presets.map((preset) => preset.id), ["js-pro"]);
  assert.deepEqual(owners(moved), [["js pro", "pro tier", "support"], ["js pro renamed", "now described", "support"], ["js pro renamed", "now described", "desk"]]);

  await assert.rejects(client.assistants.update("js-pro", { graphId: "nowhere" }), (error) => error.status === 404 && error.code === "entry_not_found");
  await assert.rejects(client.assistants.update("js-pro", { context: { tier: "gold" } }), (error) => error.status === 422 && error.code === "invalid_context");
  assert.equal((await client.assistants.get("js-pro")).latestVersion, 3, "a refused update adds no version");

  const back = await client.assistants.setLatest("js-pro", 1);
  assert.deepEqual([back.name, back.description, back.entryId, back.activeVersion], ["js pro", "pro tier", "support", 1]);

  // A deleted id can be used again, as a new assistant.
  await client.assistants.delete("js-pro");
  const again = await client.assistants.create("support", { assistantId: "js-pro", ifExists: "raise", name: "js pro again" });
  assert.deepEqual([again.name, again.latestVersion], ["js pro again", 1]);
});

test("the Python client creates under its own id, renames, moves and sets context", () => {
  const program = `
import json, os, sys
sys.path.insert(0, os.environ["OMEGA_PY_CLIENT"])
from omega_client import connect, RemoteAgentError
client = connect(os.environ["OMEGA_URL"], os.environ["OMEGA_TOKEN"])
def code(call):
    try:
        call()
        return "accepted"
    except RemoteAgentError as error:
        return [error.status, error.code]
created = client.assistants.create("support", assistant_id="py-pro", if_exists="raise", name="py pro", description="pro tier",
                                   context={"tier": "pro"})
taken = code(lambda: client.assistants.create("support", assistant_id="py-pro", if_exists="raise", name="again"))
kept = client.assistants.create("support", assistant_id="py-pro", if_exists="do_nothing", name="again")
renamed = client.assistants.update("py-pro", name="py pro renamed", description="now described", context={"tier": "free"})
moved = client.assistants.update("py-pro", graph_id="desk")
missing = code(lambda: client.assistants.update("py-pro", graph_id="nowhere"))
unfit = code(lambda: client.assistants.update("py-pro", context={"tier": "gold"}))
back = client.assistants.activate("py-pro", 1)
client.assistants.delete("py-pro")
again = client.assistants.create("support", assistant_id="py-pro", if_exists="raise", name="py pro again")
print(json.dumps({"created": created, "taken": taken, "kept": kept, "renamed": renamed, "moved": moved, "missing": missing,
                  "unfit": unfit, "back": back, "again": again}))
`;
  const run = spawnSync("python3", ["-I", "-c", program], {
    encoding: "utf8", timeout: 60_000,
    env: { PATH: process.env.PATH ?? "/usr/bin:/bin", OMEGA_PY_CLIENT: PYTHON_CLIENT, OMEGA_URL: url, OMEGA_TOKEN: TOKEN }
  });
  assert.equal(run.status, 0, `exit ${run.status}\nstdout:\n${run.stdout}\nstderr:\n${run.stderr}\nserver:\n${serveLog}`);
  const out = JSON.parse(run.stdout.trim().split("\n").at(-1));
  assert.deepEqual([out.created.id, out.created.entryId, out.created.versions[0].config], ["py-pro", "support", { context: { tier: "pro" } }]);
  assert.deepEqual(out.taken, [409, "preset_exists"]);
  assert.deepEqual([out.kept.name, out.kept.latestVersion], ["py pro", 1]);
  assert.deepEqual([out.renamed.name, out.renamed.description, out.renamed.versions[1].config], ["py pro renamed", "now described", { context: { tier: "free" } }]);
  assert.deepEqual([out.moved.entryId, out.moved.latestVersion], ["desk", 3]);
  assert.deepEqual(out.missing, [404, "entry_not_found"]);
  assert.deepEqual(out.unfit, [422, "invalid_context"]);
  assert.deepEqual([out.back.name, out.back.description, out.back.entryId, out.back.activeVersion], ["py pro", "pro tier", "support", 1]);
  assert.deepEqual([out.again.name, out.again.latestVersion], ["py pro again", 1]);
});
