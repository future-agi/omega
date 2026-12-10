// The "Go back in time from TypeScript" how-to: time-travel.ts runs against `omega serve` of the support-bot example on
// 127.0.0.1, behind a token made for this test (the server gets only its sha256 digest), with no API key: the entry's
// agent uses the keyless echo model. Each run starts from an empty store in a scratch directory.
import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { once } from "node:events";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { createServer, type AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { connect, remoteGraph } from "@omega/sdk";
import { OMEGA_CLI, PROJECT } from "../../../deploy/omega-deploy/session.ts";
import { main, runOnce, type SupportState } from "./time-travel.ts";

const REPO = fileURLToPath(new URL("../../../../../", import.meta.url));
const TOKEN = randomBytes(32).toString("base64url");
const DIGEST = createHash("sha256").update(TOKEN).digest("hex");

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
  root = realpathSync(mkdtempSync(join(tmpdir(), "omega-time-travel-docs-")));
  const port = await freePort();
  // Only what the server needs: no key.
  const env: NodeJS.ProcessEnv = {
    PATH: process.env.PATH ?? "/usr/bin:/bin",
    HOME: root,
    TMPDIR: tmpdir(),
    OMEGA_NO_UPDATE_CHECK: "1",
    NO_COLOR: "1",
    NODE_NO_WARNINGS: "1",
    OMEGA_SERVE_TOKEN: `sha256:${DIGEST}`,
    ...(process.env.NODE_OPTIONS === undefined ? {} : { NODE_OPTIONS: process.env.NODE_OPTIONS })
  };
  serve = spawn(process.execPath, [OMEGA_CLI, "serve", "--project", PROJECT, "--host", "127.0.0.1", "--port", String(port),
    "--store", join(root, "runs.sqlite")], { cwd: REPO, env, stdio: ["ignore", "pipe", "pipe"] });
  serve.stdout?.setEncoding("utf8").on("data", (chunk: string) => { serveLog += chunk; });
  serve.stderr?.setEncoding("utf8").on("data", (chunk: string) => { serveLog += chunk; });
  url = `http://127.0.0.1:${port}`;
  for (let attempt = 0; attempt < 300 && serve.exitCode === null; attempt += 1) {
    if ((await fetch(`${url}/health`).catch(() => undefined))?.status === 200) return;
    await sleep(100);
  }
  throw new Error(`omega serve did not answer /health: ${serveLog}`);
});

after(async () => {
  if (serve !== undefined && serve.exitCode === null) {
    const exited = once(serve, "exit");
    serve.kill("SIGTERM");
    const kill = setTimeout(() => { serve?.kill("SIGKILL"); }, 10_000);
    await exited;
    clearTimeout(kill);
  }
  if (root !== "") rmSync(root, { recursive: true, force: true });
});

test("time-travel.ts runs, forks from the oldest checkpoint, reads the graph and writes the thread's state", { timeout: 60_000 }, async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const ran = await main(url, TOKEN);
  const { run, threadId } = ran;
  assert.equal(run.status, "succeeded");
  assert.equal(run.threadId, threadId);
  assert.notEqual(ran.oldest, ran.newest);

  // The preview is a replay from step 1: the agent node runs first again. Nothing is created.
  const { plan } = ran.preview;
  assert.deepEqual([plan.kind, plan.runId, plan.checkpointId, plan.step, plan.frontier, plan.editedNodeIds],
    ["replay", run.id, ran.oldest, 1, ["support"], []]);
  // The fork is a new run on the same thread; the run it came from does not change.
  const forked = ran.forked.run;
  assert.notEqual(forked.id, run.id);
  assert.deepEqual([forked.status, forked.threadId, ran.forked.plan.checkpointId], ["succeeded", threadId, ran.oldest]);
  assert.deepEqual(forked.output, run.output);
  const client = connect<SupportState>(url, { token: TOKEN });
  assert.deepEqual((await client.runs.get(run.id)).checkpoints, run.checkpoints);
  const count = (await client.runs.checkpoints(run.id, { limit: 200 })).items.length;

  // The graph is input -> support -> final, and the agent node is the one written as.
  assert.equal(ran.asNode, "support");
  assert.deepEqual(ran.graph.nodes.map((node) => node.id).sort(), ["final", "input", "support"]);
  assert.equal(ran.graph.nodes.find((node) => node.id === "support")?.kind, "agent");
  assert.equal(ran.graph.xray.requested, 1);

  // A write is a new run that ran nothing and stops paused before the next node.
  const { written } = ran;
  assert.deepEqual([written.run.status, written.run.threadId, written.plan.kind, written.plan.editedNodeIds],
    ["paused", threadId, "fork", ["support"]]);
  assert.equal(written.state.values?.nodes.support?.content, "Order 42 ships on Monday.");
  assert.deepEqual(written.state.next, ["final"]);

  // The graph write lands on the thread's newest run, which is now the first write's.
  const { config, values } = ran.viaGraph;
  assert.equal(config.configurable?.thread_id, threadId);
  assert.equal(typeof config.configurable?.run_id, "string");
  assert.notEqual(config.configurable?.run_id, written.run.id);
  assert.equal(values?.nodes.support?.content, "Order 42 ships on Tuesday.");
  const { state } = await client.threads.state(threadId);
  assert.deepEqual([state?.runId, state?.status, state?.next], [config.configurable?.run_id, "paused", ["final"]]);

  assert.deepEqual(log.mock.calls.map((call) => call.arguments), [
    ["ran", "succeeded"],
    [`${count} checkpoints`],
    ["replay", "from step", 1, "runs", ["support"]],
    ["forked", "succeeded"],
    [ran.graph.nodes.map((node) => `${node.id} (${node.kind})`).join(", ")],
    ["paused", "before", ["final"], "Order 42 ships on Monday."],
    ["wrote", config.configurable?.run_id, "before", ["final"], "Order 42 ships on Tuesday."]
  ]);
  // The token is never printed, by the example or the server.
  assert.ok(!JSON.stringify(ran).includes(TOKEN));
  assert.ok(!serveLog.includes(TOKEN));
});

test("a replay from the newest checkpoint and a write to a thread with no run are refused", { timeout: 60_000 }, async (t) => {
  t.mock.method(console, "log", () => {});
  const client = connect<SupportState>(url, { token: TOKEN });
  const { run } = await runOnce(client);
  const newest = (await client.runs.checkpoints(run.id)).items[0]?.checkpoint;
  // The newest checkpoint of a finished run is where it ended: there is nothing left to run from it.
  assert.equal(newest?.phase, "finished");
  await assert.rejects(client.runs.previewFork(run.id, { checkpointId: String(newest?.id) }),
    { code: "checkpoint_not_replayable", status: 422 });
  // A thread with no run has no state to write.
  const empty = await client.threads.create();
  await assert.rejects(client.threads.updateState(empty.id, { content: "Hello." }, { asNode: "support" }),
    { code: "thread_has_no_state", status: 409 });
  // A remote graph reads the thread's newest state only: a checkpoint id in the config is refused before any request.
  await assert.rejects(remoteGraph(client).getState({ configurable: { thread_id: empty.id, checkpoint_id: String(newest?.id) } }),
    { code: "invalid_request", status: null });
});
