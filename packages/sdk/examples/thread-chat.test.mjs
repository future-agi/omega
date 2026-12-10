// Thread chat (get, send, edit, retry) through both clients against a real `omega serve` of a copy of the keyless
// support-bot project on 127.0.0.1. The agent answers with the built-in echo model: no API key, no model call.
// Needs a built checkout (pnpm install && pnpm build) and python3.
// Run: node --test packages/sdk/examples/thread-chat.test.mjs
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
  root = mkdtempSync(join(tmpdir(), "omega-thread-chat-"));
  // Inside the checkout so the copied agent resolves @omega/core from the workspace.
  const scratch = join(REPO, ".omega");
  mkdirSync(scratch, { recursive: true });
  project = mkdtempSync(join(scratch, "thread-chat-project-"));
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

const lastAgent = (chat) => chat.transcript.filter((message) => message.role === "agent").at(-1);

test("the JavaScript client sends, reads, edits and retries a chat turn", async () => {
  const client = connect(url, { token: TOKEN });
  const thread = await client.threads.create({ name: "js chat", entryId: "support" });
  const sent = await client.threads.chat.send(thread.id, "where is my order?");
  assert.equal(sent.status, "succeeded", serveLog);
  const chat = await client.threads.chat.get(thread.id);
  assert.equal(chat.protocol, "studio-chat/1");
  assert.equal(chat.transcript[0].role, "user");
  assert.equal(chat.transcript[0].text, "where is my order?");
  assert.equal(lastAgent(chat).runId, sent.id);
  assert.equal(chat.leaf, sent.id);

  const edited = await client.threads.chat.edit(thread.id, chat.transcript[0].turn, "where is order 7?");
  assert.equal(edited.status, "succeeded", serveLog);
  const afterEdit = await client.threads.chat.get(thread.id);
  assert.equal(afterEdit.transcript[0].text, "where is order 7?");
  assert.equal(afterEdit.navigation[0].choices.length, 2, "the edit is a second branch");
  assert.equal((await client.threads.chat.get(thread.id, { leaf: sent.id })).transcript[0].text, "where is my order?", "the first branch is kept");

  const retried = await client.threads.chat.retry(thread.id, edited.id);
  assert.equal(retried.status, "succeeded", serveLog);
  assert.notEqual(retried.id, edited.id);
  assert.equal(lastAgent(await client.threads.chat.get(thread.id)).runId, retried.id);

  await assert.rejects(client.threads.chat.get("thread_missing_js"), (error) => error.status === 404);
  await assert.rejects(client.threads.chat.send(thread.id, "  "), (error) => error.code === "invalid_request");
});

test("the JavaScript client starts a background reply, replays a key and sees a wrong path refused", async () => {
  const client = connect(url, { token: TOKEN });
  const thread = await client.threads.create({ name: "js chat background", entryId: "support" });
  const key = `thread-chat-${randomBytes(8).toString("hex")}`;
  const started = await client.threads.chat.send(thread.id, "background hello", { background: true, idempotencyKey: key });
  const replayed = await client.threads.chat.send(thread.id, "background hello", { background: true, idempotencyKey: key });
  assert.equal(replayed.id, started.id, "the same key answers the same run");
  await assert.rejects(client.threads.chat.send(thread.id, "another message", { idempotencyKey: key }), (error) => error.status === 422);
  let run = started;
  for (let attempt = 0; attempt < 100 && !["succeeded", "failed", "interrupted", "cancelled"].includes(run.status); attempt++) {
    await sleep(100);
    run = await client.runs.get(started.id);
  }
  assert.equal(run.status, "succeeded", serveLog);
  const chat = await client.threads.chat.get(thread.id);
  assert.equal(lastAgent(chat).runId, started.id);
  assert.equal(chat.transcript.filter((message) => message.role === "user").length, 1, "the replay added no second turn");
  // Control: a request to a path the server does not have is refused, so a wrong path in the client could not pass above.
  const wrong = await fetch(`${url}/studio/v1/threads/${thread.id}/chat/message`, {
    method: "POST", headers: { authorization: `Bearer ${TOKEN}`, "content-type": "application/json" }, body: JSON.stringify({ message: "x" })
  });
  assert.equal(wrong.status, 404);
});

test("the Python client reads and writes the same chat on the same server", () => {
  const program = `
import json, os, sys
sys.path.insert(0, os.environ["OMEGA_PY_CLIENT"])
from omega_client import connect, RemoteAgentError
client = connect(os.environ["OMEGA_URL"], os.environ["OMEGA_TOKEN"])
thread = client.threads.create({"name": "py chat", "entryId": "support"})
sent = client.threads.chat.send(thread["id"], "where is my order?")
chat = client.threads.chat.get(thread["id"])
edited = client.threads.chat.edit(thread["id"], chat["transcript"][0]["turn"], "where is order 7?")
retried = client.threads.chat.retry(thread["id"], edited["id"])
final = client.threads.chat.get(thread["id"])
keyed = client.threads.chat.send(thread["id"], "keyed", background=True, idempotency_key="py-chat-key-1")
replay = client.threads.chat.send(thread["id"], "keyed", background=True, idempotency_key="py-chat-key-1")
try:
    client.threads.chat.get("thread_missing_py")
    missing = "accepted"
except RemoteAgentError as error:
    missing = error.status
try:
    client.threads.chat.send(thread["id"], "   ")
    blank = "accepted"
except ValueError:
    blank = "ValueError"
print(json.dumps({"sent": sent["status"], "sentId": sent["id"], "chatLeaf": chat["leaf"], "firstText": chat["transcript"][0]["text"],
                  "edited": edited["status"], "retried": retried["status"], "retriedId": retried["id"], "editedId": edited["id"],
                  "finalLeaf": final["leaf"], "choices": len(final["navigation"][0]["choices"]), "missing": missing, "blank": blank,
                  "keyed": keyed["id"], "replay": replay["id"]}))
`;
  const run = spawnSync("python3", ["-I", "-c", program], {
    encoding: "utf8", timeout: 60_000,
    env: { PATH: process.env.PATH ?? "/usr/bin:/bin", OMEGA_PY_CLIENT: PYTHON_CLIENT, OMEGA_URL: url, OMEGA_TOKEN: TOKEN }
  });
  assert.equal(run.status, 0, `exit ${run.status}\nstdout:\n${run.stdout}\nstderr:\n${run.stderr}\nserver:\n${serveLog}`);
  const out = JSON.parse(run.stdout.trim().split("\n").at(-1));
  assert.deepEqual([out.sent, out.edited, out.retried], ["succeeded", "succeeded", "succeeded"]);
  assert.equal(out.chatLeaf, out.sentId);
  assert.equal(out.firstText, "where is my order?");
  assert.equal(out.finalLeaf, out.retriedId);
  assert.notEqual(out.retriedId, out.editedId);
  assert.equal(out.choices, 2);
  assert.equal(out.missing, 404);
  assert.equal(out.blank, "ValueError");
  assert.equal(out.replay, out.keyed, "the same key answers the same run");
});
