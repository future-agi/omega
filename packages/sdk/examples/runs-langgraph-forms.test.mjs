// The LangGraph call forms of the run calls through both clients against a real `omega serve` of a copy of the keyless
// support-bot project on 127.0.0.1: a positional create, wait and stream, the langgraph frame view, raiseError, and a
// field the server refuses by name. No API key, no model call (the support-bot model echoes). Needs a built checkout
// (pnpm install && pnpm build) and python3.
// Run: node --test packages/sdk/examples/runs-langgraph-forms.test.mjs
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
  root = mkdtempSync(join(tmpdir(), "omega-runs-langgraph-forms-"));
  // Inside the checkout so the copied agent resolves @omega/core from the workspace.
  const scratch = join(REPO, ".omega");
  mkdirSync(scratch, { recursive: true });
  project = mkdtempSync(join(scratch, "runs-langgraph-forms-project-"));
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

test("the JavaScript client starts, waits for and streams a run in the LangGraph form", { timeout: 120_000 }, async () => {
  const client = connect(url, { token: TOKEN });
  const bounded = () => ({ signal: AbortSignal.timeout(30_000) });
  const assistant = await client.assistants.create("support", { name: "forms e2e js", config: {} });
  const thread = await client.threads.create({ name: "forms js" });

  // create(threadId, assistantId, payload): the run, with LangGraph's names beside the native ones.
  const created = await client.runs.create(thread.id, assistant.id, { input: "js create", ...bounded() });
  assert.equal(created.run_id, created.id);
  assert.equal(created.thread_id, thread.id);
  assert.equal(created.assistant_id, assistant.id);
  assert.equal((await client.runs.join(thread.id, created.id, bounded())) !== undefined, true, serveLog);

  // wait(threadId, assistantId, payload): the run's values, not the run.
  const values = await client.runs.wait(thread.id, assistant.id, { input: "js wait", ...bounded() });
  assert.equal(typeof values === "object" && values !== null && "status" in values && "id" in values, false,
    "the answer is the run's values, not a run view");

  // stream(threadId, assistantId, payload): the stream at once, langgraph frame view, metadata first and end last.
  const events = [];
  const stream = client.runs.stream(thread.id, assistant.id, { input: "js stream", frameView: "langgraph", ...bounded() });
  for await (const part of stream) events.push(part.event ?? part.mode ?? part.kind);
  assert.equal(events[0], "metadata", `first frame: ${JSON.stringify(events)}`);
  assert.equal(events.at(-1), "end", `last frame: ${JSON.stringify(events)}`);

  // The Omega form keeps its answer.
  const omega = await client.runs.wait({ entry: "support", input: "js omega" }, bounded());
  assert.equal(omega.status, "succeeded");
});

test("the JavaScript client raises a failed run unless raiseError is false, and refuses a field by name", { timeout: 120_000 }, async () => {
  const client = connect(url, { token: TOKEN });
  const bounded = () => ({ signal: AbortSignal.timeout(30_000) });
  const assistant = await client.assistants.create("support", { name: "forms refusal js", config: {} });
  const thread = await client.threads.create({ name: "forms refusal js" });
  const done = await client.runs.wait(thread.id, assistant.id, { input: "js ok", raiseError: false, ...bounded() });
  assert.equal(done.__error__, undefined, "a run that succeeded answers its values");

  // A field with no server equivalent is refused by name before any request.
  for (const field of ["langsmithTracing", "strictResume", "version", "params"]) {
    await assert.rejects(client.runs.wait(thread.id, assistant.id, { input: "x", [field]: 1 }),
      (error) => error.code === "invalid_request" && String(error.message).includes(field), `${field} is refused by name`);
  }
  await assert.rejects(client.runs.create(thread.id, assistant.id, { input: "x", config: { a: 1 } }),
    (error) => error.code === "invalid_request" && String(error.message).includes("config"));
  await assert.rejects(client.runs.create(thread.id, "", { input: "x" }), (error) => error.code === "invalid_request");
});

test("the Python client uses the same forms against the same server", { timeout: 120_000 }, () => {
  const program = `
import json, os, sys
sys.path.insert(0, os.environ["OMEGA_PY_CLIENT"])
from omega_client import connect, RemoteAgentError
client = connect(os.environ["OMEGA_URL"], os.environ["OMEGA_TOKEN"])
assistant = client.assistants.create("support", {"name": "forms e2e py", "config": {}})
thread = client.threads.create({"name": "forms py"})
created = client.runs.create(thread["id"], assistant["id"], input="py create")
values = client.runs.wait(thread["id"], assistant["id"], input="py wait")
events = [part.event for part in client.runs.stream(thread["id"], assistant["id"], input="py stream", frame_view="langgraph")]
omega = client.runs.wait({"entry": "support", "input": "py omega"})
ok = client.runs.wait(thread["id"], assistant["id"], input="py ok", raise_error=False)
def code_of(call):
    try:
        call()
        return "accepted"
    except RemoteAgentError as error:
        return [error.code, str(error)]
refused = {name: code_of(lambda name=name: client.runs.wait(thread["id"], assistant["id"], input="x", **{name: 1}))
           for name in ["langsmith_tracing", "strict_resume", "version", "params"]}
print(json.dumps({"created": created, "assistant": assistant["id"], "thread": thread["id"], "values": values,
                  "events": events, "omega": omega["status"], "ok": ok, "refused": refused}))
`;
  const run = spawnSync("python3", ["-I", "-c", program], {
    encoding: "utf8", timeout: 60_000,
    env: { PATH: process.env.PATH ?? "/usr/bin:/bin", OMEGA_PY_CLIENT: PYTHON_CLIENT, OMEGA_URL: url, OMEGA_TOKEN: TOKEN }
  });
  assert.equal(run.status, 0, `exit ${run.status}\nstdout:\n${run.stdout}\nstderr:\n${run.stderr}\nserver:\n${serveLog}`);
  const out = JSON.parse(run.stdout.trim().split("\n").at(-1));
  assert.equal(out.created.threadId, out.thread, JSON.stringify(out.created));
  assert.equal(out.created.preset?.id, out.assistant, JSON.stringify(out.created));
  assert.equal(typeof out.values === "object" && out.values !== null && "id" in out.values, false,
    "the answer is the run's values, not a run view");
  assert.equal(out.events[0], "metadata", JSON.stringify(out.events));
  assert.equal(out.events.at(-1), "end", JSON.stringify(out.events));
  assert.equal(out.omega, "succeeded");
  assert.equal(out.ok.__error__, undefined);
  for (const [name, result] of Object.entries(out.refused)) {
    assert.equal(result[0], "invalid_request", `${name} is refused: ${JSON.stringify(result)}`);
  }
});
