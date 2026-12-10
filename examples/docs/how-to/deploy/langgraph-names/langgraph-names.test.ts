// Both SDKs call a real, keyless support-bot server behind a fresh token digest.
// The copied project, database and all runtime files stay under ignored .omega/docs-tests.
import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { once } from "node:events";
import { cpSync, mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { createServer, type AddressInfo } from "node:net";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { connect } from "@omega/sdk";
import { Client as LangGraphClient } from "@omega/sdk/langgraph";
import { OMEGA_CLI, PROJECT } from "../../../deploy/omega-deploy/session.ts";
import { main, resumeStream } from "./langgraph-names.ts";

const REPO = fileURLToPath(new URL("../../../../../", import.meta.url));
const PYTHON = fileURLToPath(new URL("./langgraph_names.py", import.meta.url));
const TOKEN = randomBytes(32).toString("base64url");
const DIGEST = createHash("sha256").update(TOKEN).digest("hex");
type Result = Awaited<ReturnType<typeof main>>;

let root = "";
let url = "";
let serve: ChildProcess | undefined;
let serveLog = "";

async function freePort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as AddressInfo).port;
  await new Promise<void>((resolve) => server.close(() => resolve()));
  return port;
}

before(async () => {
  const scratch = join(REPO, ".omega", "docs-tests");
  mkdirSync(scratch, { recursive: true });
  root = realpathSync(mkdtempSync(join(scratch, "langgraph-names-")));
  const project = join(root, "support-bot");
  cpSync(PROJECT, project, { recursive: true });
  const port = await freePort();
  const env: NodeJS.ProcessEnv = {
    PATH: process.env.PATH ?? "/usr/bin:/bin",
    HOME: root,
    TMPDIR: root,
    OMEGA_NO_UPDATE_CHECK: "1",
    NO_COLOR: "1",
    NODE_NO_WARNINGS: "1",
    OMEGA_SERVE_TOKEN: `sha256:${DIGEST}`,
    ...(process.env.NODE_OPTIONS === undefined ? {} : { NODE_OPTIONS: process.env.NODE_OPTIONS })
  };
  serve = spawn(process.execPath, [
    OMEGA_CLI, "serve", "--project", project, "--host", "127.0.0.1", "--port", String(port),
    "--store", join(root, "runs.sqlite")
  ], { cwd: root, env, stdio: ["ignore", "pipe", "pipe"] });
  serve.stdout?.setEncoding("utf8").on("data", (chunk: string) => { serveLog += chunk; });
  serve.stderr?.setEncoding("utf8").on("data", (chunk: string) => { serveLog += chunk; });
  serve.on("error", (error) => { serveLog += error.message; });
  url = `http://127.0.0.1:${port}`;
  for (let attempt = 0; attempt < 300 && serve.exitCode === null; attempt += 1) {
    const health = await fetch(`${url}/health`, { signal: AbortSignal.timeout(1000) })
      .catch(() => undefined);
    if (health?.status === 200) return;
    await sleep(100);
  }
  throw new Error(`omega serve did not answer /health: ${serveLog.replaceAll(TOKEN, "[token]")}`);
});

after(async () => {
  if (serve !== undefined && serve.exitCode === null && serve.signalCode === null) {
    const closed = once(serve, "close");
    serve.kill("SIGTERM");
    const kill = setTimeout(() => { serve?.kill("SIGKILL"); }, 10_000);
    try { await closed; } finally { clearTimeout(kill); }
  }
  if (root !== "") rmSync(root, { recursive: true, force: true });
});

async function pythonResult(): Promise<Result> {
  const child = spawn("python3", ["-I", "-B", PYTHON], {
    cwd: root,
    env: {
      PATH: process.env.PATH ?? "/usr/bin:/bin",
      HOME: root,
      TMPDIR: root,
      OMEGA_URL: url,
      OMEGA_TOKEN: TOKEN,
      OMEGA_PY_CLIENT: join(REPO, "sdks/python/omega_client/src")
    },
    stdio: ["ignore", "pipe", "pipe"]
  });
  let stdout = "", stderr = "";
  child.stdout.setEncoding("utf8").on("data", (chunk: string) => { stdout += chunk; });
  child.stderr.setEncoding("utf8").on("data", (chunk: string) => { stderr += chunk; });
  const kill = setTimeout(() => { child.kill("SIGKILL"); }, 60_000);
  try {
    const [code] = await once(child, "close"); // Drain both output pipes before parsing.
    assert.equal(code, 0, stderr.replaceAll(TOKEN, "[token]"));
    assert.equal(stdout.includes(TOKEN), false);
    assert.equal(stderr.includes(TOKEN), false);
    const lines = stdout.trim().split("\n");
    assert.equal(lines.length, 1, "Python prints exactly one JSON result");
    return JSON.parse(lines[0]!) as Result;
  } finally {
    clearTimeout(kill);
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
  }
}

async function assertSteps(result: Result, language: string) {
  const { namespace, seeded, assistants, versions, description, threads, replay, cancellation } =
    result;
  const client = connect(url, { token: TOKEN });
  assert.ok(namespace.startsWith(`langgraph-names-${language}-`));
  assert.equal(seeded.assistant.default, false);
  assert.equal(assistants.total, 1);
  assert.deepEqual(assistants.matches.map((item) => item.id), [seeded.assistant.id]);
  assert.equal(versions.updated.activeVersion, 2);
  assert.deepEqual(versions.saved.map((item) => item.version), [2, 1]);
  assert.deepEqual(versions.older.map((item) => item.version), [1]);
  assert.deepEqual(versions.saved[0]?.config, { metadata: { example: namespace, revision: 2 } });
  assert.equal(versions.saved[1]?.config.instructions, "Answer briefly.");
  assert.equal(versions.selected.activeVersion, 1);
  assert.equal(versions.selected.latestVersion, 2); // setLatest activates; it does not renumber.
  assert.equal(versions.selected.default, false);
  assert.equal(description.graph.protocol, "studio-graph/1");
  assert.equal(description.graph.entryId, "support");
  assert.equal(description.graph.xray.requested, 1);
  assert.deepEqual(description.graph.nodes.map((node) => node.id).sort(),
    ["final", "input", "support"]);
  assert.equal(description.schemas.protocol, "studio-schemas/1");
  assert.equal(description.schemas.entryId, "support");
  assert.equal(description.schemas.state, null);

  assert.equal(threads.run.status, "succeeded");
  assert.equal(threads.run.threadId, seeded.thread.id);
  assert.equal(threads.total, 1);
  assert.deepEqual(threads.matches.map((item) => item.id), [seeded.thread.id]);
  assert.equal(threads.state.runId, threads.run.id);
  assert.equal(threads.state.state?.status, "succeeded");
  assert.equal(threads.history.length, 1);
  assert.ok(threads.history[0]?.checkpoint.checkpoint_id); // the `before` of the older page
  assert.ok(threads.older.length > 0);
  assert.ok([...threads.history, ...threads.older].every((item) =>
    item.checkpoint.thread_id === seeded.thread.id && item.metadata.run_id === threads.run.id));
  assert.notEqual(threads.history[0]?.checkpoint.checkpoint_id, threads.older[0]?.checkpoint.checkpoint_id);

  assert.ok(replay.lastEventId);
  assert.equal(replay.received.at(-1)?.id, replay.lastEventId);
  const resumedIds = replay.resumed.flatMap((part) => part.id == null ? [] : [part.id]);
  assert.ok(resumedIds.length > 0);
  assert.ok(resumedIds.every((id) => Number(id) > Number(replay.lastEventId)));
  assert.equal(replay.resumed.at(-1)?.event, "studio.end");
  assert.deepEqual(replay.resumed.at(-1)?.data,
    { kind: "studio.end", runId: threads.run.id, status: "succeeded" });
  const fullIds: string[] = [];
  const full = client.runs.joinStream(threads.run.id);
  try {
    for await (const part of full) if (part.id !== undefined) fullIds.push(part.id);
  } finally { full.close(); }
  const receivedIds = replay.received.flatMap((part) => part.id == null ? [] : [part.id]);
  assert.deepEqual([...receivedIds, ...resumedIds], fullIds);
  assert.equal(new Set(fullIds).size, fullIds.length);

  // Cancel an actual paused run, not a completed run on which cancel could be a no-op.
  assert.equal(cancellation.paused.status, "paused");
  assert.equal(cancellation.before.state?.status, "paused");
  assert.deepEqual(cancellation.before.state?.next, ["support"]);
  assert.equal(cancellation.cancelled.id, cancellation.paused.id);
  assert.equal(cancellation.cancelled.status, "cancelled");
  assert.equal((await client.runs.get(cancellation.paused.id)).status, "cancelled");
  assert.deepEqual(cancellation.cancelled.checkpoints, cancellation.paused.checkpoints);
  assert.equal(JSON.stringify(result).includes(TOKEN), false);
}

type UpdateOutcome = { step: string; name?: string; description?: string | null; code?: string; status?: number | null };

/** Runs the Python client's assistants.update: the accepted fields, an unknown entry, and a context this entry cannot take. */
async function pythonUpdates(assistantId: string): Promise<UpdateOutcome[]> {
  const script = [
    "import json, os, sys",
    "sys.path.insert(0, os.environ['OMEGA_PY_CLIENT'])",
    "from omega_client import connect, RemoteAgentError",
    "client = connect(os.environ['OMEGA_URL'], token=os.environ['OMEGA_TOKEN'])",
    "aid = os.environ['ASSISTANT_ID']",
    "out = []",
    "before = client.assistants.get(aid)",
    "done = client.assistants.update(aid, name='Renamed by python', description='Described by python')",
    "out.append({'step': 'accepted', 'name': done['name'], 'description': done['description']})",
    "client.assistants.update(aid, name=before['name'], description=before['description'] or '')",
    "for step, keywords in (('unknown entry', {'graph_id': 'no-such-entry'}), ('context without a schema', {'context': {'tone': 'plain'}}), ('malformed context', {'context': 'x'})):",
    "    try:",
    "        client.assistants.update(aid, config={}, **keywords)",
    "    except RemoteAgentError as error:",
    "        out.append({'step': step, 'code': error.code, 'status': error.status})",
    "print(json.dumps(out))"
  ].join("\n");
  const child = spawn("python3", ["-I", "-B", "-c", script], {
    cwd: root,
    env: {
      PATH: process.env.PATH ?? "/usr/bin:/bin",
      HOME: root,
      TMPDIR: root,
      OMEGA_URL: url,
      OMEGA_TOKEN: TOKEN,
      OMEGA_PY_CLIENT: join(REPO, "sdks/python/omega_client/src"),
      ASSISTANT_ID: assistantId
    },
    stdio: ["ignore", "pipe", "pipe"]
  });
  let stdout = "", stderr = "";
  child.stdout.setEncoding("utf8").on("data", (chunk: string) => { stdout += chunk; });
  child.stderr.setEncoding("utf8").on("data", (chunk: string) => { stderr += chunk; });
  const kill = setTimeout(() => { child.kill("SIGKILL"); }, 60_000);
  try {
    const [code] = await once(child, "close");
    assert.equal(code, 0, stderr.replaceAll(TOKEN, "[token]"));
    return JSON.parse(stdout.trim()) as UpdateOutcome[];
  } finally {
    clearTimeout(kill);
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
  }
}

test("LangGraph names from both SDKs on one local server", { timeout: 120_000 }, async (t) => {
  const client = connect(url, { token: TOKEN });
  const defaultBefore = (await client.assistants.list("support")).defaultPresetId;
  let js!: Result;
  await t.test("TypeScript: each step and a real stream resume", async () => {
    js = await main(url, TOKEN);
    await assertSteps(js, "js");
  });
  await t.test("Python: same APIs with snake_case names", async () => {
    const py = await pythonResult();
    await assertSteps(py, "py");
    assert.notEqual(py.namespace, js.namespace);
    assert.equal(await client.assistants.count({ metadata: { example: js.namespace } }), 1);
    assert.equal(await client.assistants.count({ metadata: { example: py.namespace } }), 1);
  });
  await t.test("saved SSE id becomes Last-Event-ID, without a fabricated cursor", async () => {
    const headers: (string | null)[] = [];
    const observed = new LangGraphClient({
      apiUrl: url,
      apiKey: TOKEN,
      callerOptions: {
        fetch: async (input, init) => {
          assert.equal(new URL(input).origin, url);
          if (new URL(input).pathname.endsWith("/stream")) {
            headers.push(new Headers(init?.headers).get("last-event-id"));
          }
          return fetch(input, init);
        }
      }
    });
    const replay = await resumeStream(observed, js.threads.run.id);
    assert.deepEqual(headers, [null, replay.lastEventId]);
  });
  await t.test("state subgraphs and history metadata are accepted", async () => {
    const threadId = js.seeded.thread.id;
    const plain = await client.threads.getState(threadId);
    assert.equal("subgraphs" in plain, false);
    // The support agent starts no child workflow, so the list is empty.
    const withSubgraphs = await client.threads.getState(threadId, { subgraphs: true });
    assert.deepEqual(withSubgraphs.subgraphs, []);
    assert.equal(withSubgraphs.runId, plain.runId);
    // The filter runs before the page: each item's metadata holds source, step and run_id.
    const loop = (await client.threads.getHistory(threadId, { metadata: { source: "loop" } })).items;
    assert.ok(loop.length > 0);
    assert.ok(loop.every((item) => item.metadata?.source === "loop"));
    assert.deepEqual((await client.threads.getHistory(threadId, { metadata: { source: "other" } })).items, []);
  });
  await t.test("update takes name and description; an unknown entry, a context the entry has no schema for and a malformed context are refused", async () => {
    const id = js.seeded.assistant.id;
    const before = await client.assistants.get(id);
    const done = await client.assistants.update(id, { name: "Renamed by js", description: "Described by js" });
    assert.equal(done.name, "Renamed by js");
    assert.equal(done.description, "Described by js");
    await client.assistants.update(id, { name: before.name, description: before.description ?? "" });
    // A malformed value is refused by the SDK before any request (status null). The server refuses an entry the deployment lacks
    // (404) and a context for an entry that declares no context schema (422).
    await assert.rejects(client.assistants.update(id, { config: {}, context: { tone: "plain" } }), { code: "invalid_context", status: 422 });
    await assert.rejects(client.assistants.update(id, { config: {}, context: "x" as never }), { code: "invalid_request", status: null });
    await assert.rejects(client.assistants.update(id, { config: {}, graphId: "no-such-entry" }), { status: 404 });
    // The Python client takes the same fields and refuses the same values.
    assert.deepEqual(await pythonUpdates(id), [
      { step: "accepted", name: "Renamed by python", description: "Described by python" },
      { step: "unknown entry", code: "entry_not_found", status: 404 },
      { step: "context without a schema", code: "invalid_context", status: 422 },
      { step: "malformed context", code: "invalid_request", status: null }
    ]);
    await assert.rejects(client.runs.cancel(js.threads.run.id, "interrupt", { wait: true }),
      { code: "run_not_cancellable", status: 409 });
  });
  assert.equal((await client.assistants.list("support")).defaultPresetId, defaultBefore);
  assert.equal((await fetch(`${url}/studio/v1/threads`)).status, 401);
  assert.equal(serveLog.includes(TOKEN), false);
});
