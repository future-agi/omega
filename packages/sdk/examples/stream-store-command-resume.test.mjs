// The run stream store (the store behind `useStream`) resumes a waiting thread with LangGraph's
// `submit(undefined, { command: { resume } })` against a real `omega serve` on 127.0.0.1. The project is the Studio
// fixture's keyless `wait-answer` workflow (input -> plan, a wait node -> final), copied into the checkout's .omega
// directory: a run waits at `plan` until it is answered, and the answer is the plan node's output. An auth module logs
// every operation the server is asked for, so the log shows a refused command sent nothing. No React, no API key, no
// model call. Needs a built checkout (pnpm install && pnpm build).
// Run: node --test packages/sdk/examples/stream-store-command-resume.test.mjs
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { once } from "node:events";
import { cpSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { connect, createRunStreamStore } from "../dist/index.js";

const REPO = fileURLToPath(new URL("../../../", import.meta.url));
const CLI = join(REPO, "packages/cli/dist/index.js");
const SOURCE_ENTRY = join(REPO, "packages/studio/fixtures/studio-fixture/entries/wait-answer.ts");
const TOKEN = randomBytes(32).toString("base64url");
const DIGEST = createHash("sha256").update(TOKEN).digest("hex");
const MANIFEST = {
  name: "stream-store-command-resume",
  entries: [{ id: "wait-answer", kind: "workflow", module: "./entries/wait-answer.ts", export: "workflow", label: "Wait for an answer" }],
  auth: { path: "./auth.mjs:auth" }
};
// Admits any bearer caller as one user and allows everything; it writes one log line per operation asked for.
const AUTH_MODULE = `
export const authenticate = ({ headers }) =>
  typeof headers.authorization === "string" && headers.authorization.startsWith("Bearer ") ? { kind: "user", id: "e2e-user" } : null;
export const auth = {
  authenticate,
  auth: { "*": (request) => { process.stdout.write("operation " + request.operationId + "\\n"); return { allow: true }; } }
};
`;
const TIMEOUT_MS = 30_000;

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

/** The operations the server logged after `mark`, once its output has been read. */
async function operationsSince(mark) {
  await sleep(300);
  return serveLog.slice(mark).split("\n").filter((line) => line.startsWith("operation ")).map((line) => line.slice("operation ".length));
}

before(async () => {
  root = mkdtempSync(join(tmpdir(), "omega-stream-command-"));
  // Inside the checkout so the copied entry resolves @omega/core from the workspace.
  const scratch = join(REPO, ".omega");
  mkdirSync(scratch, { recursive: true });
  project = mkdtempSync(join(scratch, "stream-command-project-"));
  mkdirSync(join(project, "entries"));
  cpSync(SOURCE_ENTRY, join(project, "entries/wait-answer.ts"));
  writeFileSync(join(project, "omega.studio.json"), JSON.stringify(MANIFEST, null, 2));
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

/** Resolves once the store's snapshot satisfies `test`, or rejects after the timeout. */
function until(store, test) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => { stop(); reject(new Error(`timed out: ${JSON.stringify(store.getSnapshot())}\n${serveLog}`)); }, TIMEOUT_MS);
    const check = () => { if (test(store.getSnapshot())) { clearTimeout(timer); stop(); resolve(store.getSnapshot()); } };
    const stop = store.subscribe(check);
    check();
  });
}

const ANSWER = { plan: "pro", seats: 3, note: "store" };

test("the run stream store resumes a waiting thread with submit(undefined, { command: { resume } })", { timeout: 120_000 }, async () => {
  let sent = 0;
  const client = connect(url, { token: TOKEN, fetch: (input, init) => { sent += 1; return fetch(input, init); } });
  const thread = await client.threads.create({ entryId: "wait-answer", name: "store resume" });
  const store = createRunStreamStore(client, { entry: "wait-answer", threadId: thread.id });

  await store.submit({ ticket: "store-1" });
  const waiting = await until(store, (snapshot) => !snapshot.isLoading);
  assert.equal(waiting.error, null, String(waiting.error));
  assert.ok(waiting.interrupt !== null, `the run waits for an answer: ${JSON.stringify(waiting)}`);
  const firstRun = waiting.runId;

  // A refused command is the snapshot's error, and nothing reaches the server.
  const mark = serveLog.length, before = sent;
  await store.submit(undefined, { command: { resume: ANSWER, goto: [] } });
  const refused = store.getSnapshot();
  assert.equal(refused.error?.code, "invalid_request");
  assert.match(refused.error?.message ?? "", /command\.goto is a node name/);
  assert.equal(sent, before, "a refused command sends no request");
  assert.deepEqual(await operationsSince(mark), [], "the server was asked for nothing");

  const resumeMark = serveLog.length;
  await store.submit(undefined, { command: { resume: ANSWER } });
  const done = store.getSnapshot();
  assert.equal(done.error, null, String(done.error));
  assert.equal(done.isLoading, false);
  assert.equal(done.interrupt, null, "the interrupt is cleared");
  assert.equal(done.runId, firstRun, "the waiting run carries on, streamed into the same store");
  assert.equal(done.threadId, thread.id);
  assert.deepEqual((await client.runs.get(done.runId)).output?.value, ANSWER, "the answer is the plan node's output");
  assert.ok(JSON.stringify(done.values).includes('"note":"store"'), `the answer is in the streamed values: ${JSON.stringify(done.values)}`);
  const operations = await operationsSince(resumeMark);
  assert.ok(operations.includes("listInterrupts") && operations.includes("resolveInterrupt"), operations.join(","));
  assert.ok(!operations.some((operation) => /^create.*Run/.test(operation)), `no run was started: ${operations.join(",")}`);

  // resume(value) on a second waiting thread.
  const other = await client.threads.create({ entryId: "wait-answer", name: "store resume shorthand" });
  const second = createRunStreamStore(client, { entry: "wait-answer", threadId: other.id });
  await second.submit({ ticket: "store-2" });
  assert.ok(second.getSnapshot().interrupt !== null, JSON.stringify(second.getSnapshot()));
  await second.resume({ plan: "team", seats: 9 });
  assert.equal(second.getSnapshot().error, null, String(second.getSnapshot().error));
  assert.equal(second.getSnapshot().interrupt, null);
  assert.deepEqual((await client.runs.get(second.getSnapshot().runId)).output?.value, { plan: "team", seats: 9 });
});
