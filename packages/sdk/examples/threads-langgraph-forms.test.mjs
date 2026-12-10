// The thread calls in LangGraph's forms through the JavaScript client, against a real `omega serve` of a copy of the
// keyless support-bot project on 127.0.0.1: state keys, a checkpoint as the second argument, patchState, select,
// search aliases and a history `before` config. No API key, no model call (the support-bot model echoes).
// Needs a built checkout (pnpm install && pnpm build).
// Run: node --test packages/sdk/examples/threads-langgraph-forms.test.mjs
// It uses the LangGraph-compatible client (@omega/sdk/langgraph), whose search and getHistory answer arrays.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { once } from "node:events";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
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
const TOKEN = randomBytes(32).toString("base64url");
const DIGEST = createHash("sha256").update(TOKEN).digest("hex");

const AUTH_MODULE = `
export const authenticate = ({ headers }) =>
  typeof headers.authorization === "string" && headers.authorization.startsWith("Bearer ") ? { kind: "user", id: "e2e-user" } : null;
export const auth = { authenticate, auth: { "*": () => ({ allow: true }) } };
`;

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
  root = mkdtempSync(join(tmpdir(), "omega-threads-forms-"));
  // Inside the checkout so the copied agent resolves @omega/core from the workspace.
  const scratch = join(REPO, ".omega");
  mkdirSync(scratch, { recursive: true });
  project = mkdtempSync(join(scratch, "threads-forms-project-"));
  cpSync(SOURCE_PROJECT, project, { recursive: true });
  const manifest = JSON.parse(readFileSync(join(project, "omega.studio.json"), "utf8"));
  writeFileSync(join(project, "omega.studio.json"), JSON.stringify({ ...manifest, auth: { path: "./auth.mjs:auth" } }, null, 2));
  writeFileSync(join(project, "auth.mjs"), AUTH_MODULE);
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

const bounded = () => ({ signal: AbortSignal.timeout(30_000) });

test("state reads carry LangGraph's keys, and a checkpoint is the second argument", { timeout: 120_000 }, async () => {
  const client = new Client({ apiUrl: url, apiKey: TOKEN });
  const thread = await client.threads.create({ name: "forms state" });
  const empty = await client.threads.getState(thread.id);
  assert.equal(empty.checkpoint, null);
  assert.deepEqual([empty.values, empty.next, empty.tasks, empty.interrupts], [{}, [], [], []]);
  await client.runs.wait({ entry: "support", input: "forms state" }, { threadId: thread.id, ...bounded() });
  const head = await client.threads.getState(thread.id);
  const checkpointId = head.state.checkpointId;
  assert.equal(typeof checkpointId, "string", serveLog);
  assert.deepEqual(head.checkpoint, { thread_id: thread.id, checkpoint_ns: "", checkpoint_id: checkpointId, checkpoint_map: {} });
  assert.equal(head.parent_checkpoint, null);
  assert.deepEqual(head.metadata, {});
  assert.deepEqual(head.values, head.state.values);
  assert.deepEqual(head.next, head.state.next);
  assert.equal(head.threadId, thread.id, "the Omega keys stay");

  // The checkpoint as LangGraph names it: an id, the config the state itself answered, and a trailing options object.
  for (const checkpoint of [checkpointId, { checkpoint_id: checkpointId }, head.checkpoint]) {
    const at = await client.threads.getState(thread.id, checkpoint, { subgraphs: true, ...bounded() });
    assert.equal(at.state.checkpointId, checkpointId);
    assert.deepEqual(at.subgraphs, []);
  }
  await assert.rejects(client.threads.getState(thread.id, { checkpoint_id: checkpointId, checkpoint_ns: "sub" }), (error) => error.code === "invalid_request");
  await assert.rejects(client.threads.getState(thread.id, "no-such-checkpoint"), (error) => error.status === 404);

  const selected = await client.threads.getState(thread.id, undefined, { select: ["values", "checkpoint"] });
  assert.deepEqual(Object.keys(selected).sort(), ["checkpoint", "values"]);
  await assert.rejects(client.threads.getState(thread.id, undefined, { select: ["bogus"] }), (error) => error.code === "invalid_request" && error.message.includes("bogus"));
});

test("patchState merges the thread's metadata and refuses a checkpoint", { timeout: 120_000 }, async () => {
  const client = new Client({ apiUrl: url, apiKey: TOKEN });
  const thread = await client.threads.create({ name: "forms patch", metadata: { team: "a", tier: 1 } });
  const patched = await client.threads.patchState(thread.id, { team: "b", note: "x" }, bounded());
  assert.deepEqual(patched.metadata, { team: "b", tier: 1, note: "x" });
  const again = await client.threads.patchState({ configurable: { thread_id: thread.id } }, { tier: 2 });
  assert.deepEqual(again.metadata, { team: "b", tier: 2, note: "x" });
  assert.deepEqual((await client.threads.get(thread.id)).metadata, again.metadata);
  await assert.rejects(client.threads.patchState({ configurable: { thread_id: thread.id, checkpoint_id: "c" } }, { a: 1 }),
    (error) => error.code === "invalid_request" && error.message.includes("a checkpoint's metadata is not editable on this server"));
  await assert.rejects(client.threads.patchState("thread_missing_forms", { a: 1 }), (error) => error.status === 404);
});

test("search takes LangGraph's select aliases, and history takes a before config", { timeout: 120_000 }, async () => {
  const client = new Client({ apiUrl: url, apiKey: TOKEN });
  const thread = await client.threads.create({ name: "forms search", metadata: { forms: "search" } });
  await client.runs.wait({ entry: "support", input: "forms history" }, { threadId: thread.id, ...bounded() });
  const found = await client.threads.search({ metadata: { forms: "search" }, select: ["thread_id", "created_at", "updated_at", "name"] });
  assert.equal(found.length, 1);
  const [one] = found;
  assert.deepEqual([one.thread_id, one.created_at, one.updated_at], [one.id, one.createdAt, one.updatedAt]);
  assert.equal(one.id, thread.id);
  assert.equal(one.name, "forms search");
  const plain = await client.threads.search({ metadata: { forms: "search" }, select: ["name"] });
  assert.equal(Object.hasOwn(plain[0], "thread_id"), false, "an alias not asked for is not added");
  await assert.rejects(client.threads.search({ select: ["threadId"] }), (error) => error.code === "invalid_request");
  // A thread status filter is Omega's: interrupted matches only a thread that is interrupted.
  assert.equal((await client.threads.search({ metadata: { forms: "search" }, status: "interrupted" })).length, 0);

  const history = await client.threads.getHistory(thread.id);
  assert.ok(Array.isArray(history) && history.length >= 2, "the run left checkpoints, as a real array");
  const newest = history[0].checkpoint.checkpoint_id, second = history[1].checkpoint.checkpoint_id;
  for (const before of [newest, { checkpoint_id: newest }, { checkpointId: newest }, { configurable: { thread_id: thread.id, checkpoint_ns: "", checkpoint_id: newest } }]) {
    const page = await client.threads.getHistory(thread.id, { before, limit: 1 });
    assert.equal(page[0].checkpoint.checkpoint_id, second, "the page starts after the named checkpoint");
  }
  await assert.rejects(client.threads.getHistory(thread.id, { before: { configurable: {} } }), (error) => error.code === "invalid_request" && error.message.includes("before"));
  const projected = await client.threads.getHistory(thread.id, { select: ["checkpoint"] });
  assert.deepEqual(Object.keys(projected[0]), ["checkpoint"]);
});

test("updateState accepts a one-element list and answers a checkpoint that getState takes back", { timeout: 120_000 }, async () => {
  const client = new Client({ apiUrl: url, apiKey: TOKEN });
  const thread = await client.threads.create({ name: "forms update" });
  await client.runs.wait({ entry: "support", input: "forms update" }, { threadId: thread.id, ...bounded() });
  for (const values of [null, undefined, [], [{ a: 1 }, { b: 2 }]]) {
    await assert.rejects(client.threads.updateState(thread.id, values), (error) => error.code === "invalid_request");
  }
  const written = await client.threads.updateState(thread.id, [{ note: "edited" }], bounded());
  assert.equal(typeof written.checkpoint.checkpoint_id, "string");
  const at = await client.threads.getState(thread.id, written.checkpoint);
  assert.equal(at.state.checkpointId, written.checkpoint.checkpoint_id);
});
