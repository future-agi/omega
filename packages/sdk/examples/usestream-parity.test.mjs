// Our clients take LangGraph's call forms against a real `omega serve` on 127.0.0.1: the positional run calls, the
// `{ event, data }` stream parts, `info({ signal })`, and the `useStream` store with `frameView: "langgraph"` (thread
// created on the first submit and kept, onThreadId, `{}` values, `Message[]`, interrupts with `value`, switchThread). The project is the Studio
// fixture's keyless `wait-answer` workflow (input -> plan, a wait node -> final), copied into the checkout's .omega
// directory: a run waits at `plan` until it is answered, and the answer is the plan node's output. An auth module logs
// every operation the server is asked for, so the log shows a refused command sent nothing. No React, no API key, no
// model call. Needs a built checkout (pnpm install && pnpm build).
// Run: node --test packages/sdk/examples/usestream-parity.test.mjs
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
  name: "usestream-parity",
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
  root = mkdtempSync(join(tmpdir(), "omega-usestream-"));
  // Inside the checkout so the copied entry resolves @omega/core from the workspace.
  const scratch = join(REPO, ".omega");
  mkdirSync(scratch, { recursive: true });
  project = mkdtempSync(join(scratch, "usestream-project-"));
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

const ANSWER = { plan: "pro", seats: 3 };

test("a store with frameView langgraph keeps one thread across submits, shows Message[] and interrupt.value, and switchThread reads a thread", { timeout: 120_000 }, async () => {
  const client = connect(url, { token: TOKEN });
  const seen = [];
  const store = createRunStreamStore(client, { entry: "wait-answer", frameView: "langgraph", onThreadId: (id) => seen.push(id) });
  assert.deepEqual(store.getSnapshot().values, {});
  assert.equal(store.getSnapshot().interrupt, undefined);

  await store.submit({ ticket: "lg-1" });
  const waiting = await until(store, (snapshot) => !snapshot.isLoading);
  assert.equal(waiting.error, null, String(waiting.error));
  assert.ok(typeof waiting.threadId === "string", "a thread was created on the first submit");
  assert.deepEqual(seen, [waiting.threadId]);
  assert.ok(waiting.interrupt !== undefined && Object.hasOwn(waiting.interrupt, "value"), JSON.stringify(waiting.interrupt));
  assert.equal(waiting.interrupts.length, 1);
  assert.ok(Array.isArray(waiting.messages), "messages is a list");
  const thread = waiting.threadId;

  await store.resume(ANSWER);
  const done = store.getSnapshot();
  assert.equal(done.error, null, String(done.error));
  assert.equal(done.threadId, thread, "the resumed run stays on the thread");
  assert.deepEqual(seen, [thread], "onThreadId fires once");

  const other = createRunStreamStore(client, { entry: "wait-answer", frameView: "langgraph" });
  await other.switchThread(thread);
  assert.equal(other.getSnapshot().threadId, thread);
  assert.equal(other.getSnapshot().isThreadLoading, false);
  assert.equal(other.getSnapshot().error, null, String(other.getSnapshot().error));
  assert.ok(JSON.stringify(other.getSnapshot().values).includes("pro"), JSON.stringify(other.getSnapshot().values));
});

test("runs.stream(threadId, assistantId, payload) reads { event, data } parts with frameView langgraph, and tools is refused first", { timeout: 120_000 }, async () => {
  const client = connect(url, { token: TOKEN });
  const thread = await client.threads.create({ entryId: "wait-answer", name: "positional" });
  const assistant = await client.assistants.create("wait-answer", { name: "positional", config: {} });
  const events = [];
  let valuesData;
  const controller = new AbortController();
  for await (const part of client.runs.stream(thread.id, assistant.id, { input: { ticket: "p-1" }, streamMode: ["values", "messages-tuple"], frameView: "langgraph", signal: controller.signal })) {
    events.push(part.event);
    if (part.event === "values") valuesData = part.data;
  }
  assert.ok(events.includes("values") && events.at(-1) === "end", events.join(","));
  assert.ok(valuesData !== undefined && !Object.hasOwn(valuesData, "mode"), `data is the state, not the frame: ${JSON.stringify(valuesData)}`);

  const mark = serveLog.length;
  await assert.rejects(async () => { for await (const part of client.runs.stream(thread.id, assistant.id, { input: 1, streamMode: "tools" })) void part; },
    /streamMode tools is not a mode/);
  assert.deepEqual(await operationsSince(mark), [], "the refused call asked the server for nothing");

  const run = await client.runs.create(thread.id, assistant.id, { input: { ticket: "p-2" } });
  assert.ok(typeof run.id === "string");
  await assert.rejects(client.info({ signal: AbortSignal.abort() }));
  assert.ok((await client.info()) !== undefined);
});
