// Real, keyless support-bot behind a token digest; both SDKs use the same loopback server.
// This is a deterministic echo-model integration test, not a live-provider result.
import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { createServer, type AddressInfo } from "node:net";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { after, before, test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { connect } from "@omega/sdk";
import { OMEGA_CLI, PROJECT } from "../../../deploy/omega-deploy/session.ts";
import { changeCron, createCron, main, pauseCron, runNow } from "./cron-change-run.ts";

const REPO = fileURLToPath(new URL("../../../../../", import.meta.url));
const PYTHON = fileURLToPath(new URL("./cron_change_run.py", import.meta.url));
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
  root = realpathSync(mkdtempSync(join(scratch, "cron-change-run-")));
  const port = await freePort();
  // Do not inherit provider keys or send the bearer token to the server process.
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
  const args = [OMEGA_CLI, "serve", "--project", PROJECT, "--host", "127.0.0.1",
    "--port", String(port), "--store", join(root, "runs.sqlite")];
  serve = spawn(process.execPath, args, { cwd: REPO, env, stdio: ["ignore", "pipe", "pipe"] });
  serve.stdout?.setEncoding("utf8").on("data", (chunk: string) => { serveLog += chunk; });
  serve.stderr?.setEncoding("utf8").on("data", (chunk: string) => { serveLog += chunk; });
  url = `http://127.0.0.1:${port}`;
  for (let attempt = 0; attempt < 300 && serve.exitCode === null; attempt += 1) {
    if ((await fetch(`${url}/health`).catch(() => undefined))?.status === 200) return;
    await sleep(100);
  }
  throw new Error(`omega serve did not answer /health: ${serveLog}`);
}, { timeout: 40_000 });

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

function assertSteps(result: Result) {
  const { created, changed, paused, now, resumed, unavailable, conflict } = result;
  assert.deepEqual([created.entry, created.schedule, created.timezone, created.threadId],
    ["support", "0 0 1 1 *", "UTC", null]);
  assert.equal(created.createdBy, `sha256:${DIGEST.slice(0, 12)}`);
  assert.equal(changed.id, created.id);
  assert.deepEqual([changed.schedule, changed.timezone, changed.paused],
    ["0 9 1 7 *", "America/New_York", false]);
  assert.equal(typeof changed.nextRunAt, "string");
  assert.notEqual(changed.nextRunAt, created.nextRunAt);
  assert.deepEqual([paused.paused, paused.nextRunAt], [true, null]);
  assert.equal(now.run.id, now.replay.id);
  assert.equal(now.finished.id, now.run.id);
  assert.equal(now.finished.status, "succeeded");
  assert.equal(now.finished.threadId, null);
  assert.equal(now.finished.entryId, "support");
  // The cron view hides input/metadata: the completed echo run proves what was saved.
  assert.ok(JSON.stringify(now.finished.output).includes("Where is order 42?"));
  assert.ok(!JSON.stringify(now.finished.output).includes("Where is order 7?"));
  const saved = savedSchedulerState(created.id).cron;
  assert.ok(saved);
  const request = JSON.parse(String(saved.request_json));
  assert.deepEqual(request.metadata, { topic: "shipping" });
  assert.equal(request.input, "Where is order 42?");
  assert.deepEqual(now.after, paused);
  for (const cron of [created, changed, paused, now.after, resumed]) {
    assert.equal(cron.lastRunAt, null);
    assert.equal(cron.lastRunId, null);
    assert.equal(cron.lastSkippedAt, null);
    assert.equal(Object.hasOwn(cron, "input"), false);
    assert.equal(Object.hasOwn(cron, "metadata"), false);
  }
  assert.equal(resumed.paused, false);
  assert.equal(resumed.nextRunAt, changed.nextRunAt);
  assert.equal(resumed.schedule, changed.schedule);
  assert.equal(resumed.timezone, changed.timezone);
  assert.deepEqual(unavailable, { status: 409, code: "cron_run_unavailable" });
  assert.deepEqual(conflict.refusal, { status: 422, code: "idempotency_conflict" });
  assert.notEqual(conflict.first.id, conflict.fresh.id);
  assert.equal(conflict.first.status, "succeeded");
  assert.equal(conflict.fresh.status, "succeeded");
  assert.ok(JSON.stringify(conflict.first.output).includes("Where is order 7?"));
  assert.ok(JSON.stringify(conflict.fresh.output).includes("Where is order 99?"));
  assert.ok(!JSON.stringify(result).includes(TOKEN));
  assert.ok(!serveLog.includes(TOKEN));
}

// Inspect read-only persistence as well as the public lastRun* fields: no manual firing is written.
function savedSchedulerState(cronId: string) {
  const db = new DatabaseSync(join(root, "runs.sqlite"), { readOnly: true });
  try {
    return {
      cron: db.prepare("SELECT * FROM studio_crons WHERE id = ?").get(cronId),
      firings: db.prepare(
        "SELECT * FROM studio_cron_firings WHERE cron_id = ? ORDER BY scheduled_at"
      ).all(cronId)
    };
  } finally {
    db.close();
  }
}

test("TypeScript changes, pauses, runs with replay, resumes and explains refusals",
  { timeout: 60_000 }, async () => {
    const result = await main(url, TOKEN);
    const client = connect(url, { token: TOKEN });
    try {
      assertSteps(result);
      assert.deepEqual(await client.crons.get(result.created.id), result.resumed);
      assert.deepEqual(savedSchedulerState(result.created.id).firings, []);
      // Only the successful manual starts exist: replay and both refusals add no run.
      const ids = (await client.runs.list()).runs.map((run) => run.id);
      assert.deepEqual(new Set(ids), new Set([
        result.now.run.id, result.conflict.first.id, result.conflict.fresh.id
      ]));
      assert.deepEqual((await client.crons.list()).crons.map((cron) => cron.id),
        [result.created.id]);
    } finally {
      await client.crons.delete(result.created.id);
    }
  });

test("Python uses the same authenticated server and returns one JSON line",
  { timeout: 60_000 }, async () => {
    const child = spawn("python3", ["-I", PYTHON], {
      cwd: root,
      env: {
        PATH: process.env.PATH ?? "/usr/bin:/bin",
        HOME: root,
        TMPDIR: root,
        OMEGA_URL: url,
        OMEGA_TOKEN: TOKEN,
        OMEGA_PY_CLIENT: join(REPO, "sdks", "python", "omega_client", "src")
      },
      stdio: ["ignore", "pipe", "pipe"]
    });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8").on("data", (chunk: string) => { stdout += chunk; });
    child.stderr.setEncoding("utf8").on("data", (chunk: string) => { stderr += chunk; });
    const [code] = await once(child, "close");
    assert.equal(code, 0, stderr);
    assert.equal(stderr, "");
    assert.equal(stdout.trim().split("\n").length, 1);
    assert.ok(!stdout.includes(TOKEN));
    const result = JSON.parse(stdout) as Result;
    const client = connect(url, { token: TOKEN });
    try {
      assertSteps(result);
      assert.deepEqual(await client.crons.get(result.created.id), result.resumed);
      assert.deepEqual(savedSchedulerState(result.created.id).firings, []);
    } finally {
      await client.crons.delete(result.created.id);
    }
  });

test("run-now preserves stored schedule and firing history, active or paused",
  { timeout: 60_000 }, async () => {
    const client = connect(url, { token: TOKEN });
    const cron = await createCron(client);
    try {
      await changeCron(client, cron.id);
      for (const paused of [false, true]) {
        if (paused) await pauseCron(client, cron.id);
        const view = await client.crons.get(cron.id);
        const saved = savedSchedulerState(cron.id);
        assert.ok(saved.cron);
        assert.equal(typeof saved.cron.next_run_at, "string");
        const now = await runNow(client, cron.id, `scheduler-state-${paused}`);
        assert.equal(now.finished.status, "succeeded");
        assert.equal(now.replay.id, now.run.id);
        assert.deepEqual(now.after, view);
        assert.deepEqual(savedSchedulerState(cron.id), saved);
      }
    } finally {
      await client.crons.delete(cron.id);
    }
  });
