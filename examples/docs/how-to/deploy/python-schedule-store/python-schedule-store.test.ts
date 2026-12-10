// The Python "Schedule runs, keep memory and go back in time" how-to: schedule_store.py's functions, run by python3
// with no key against `omega serve` of the support-bot example on 127.0.0.1, behind a token made for this test (the
// server gets only its sha256 digest). Each run starts from an empty store in a scratch directory. drive.py calls the
// functions in the order the page shows them and prints one JSON line per step.
import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { once } from "node:events";
import { mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { createServer, type AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { OMEGA_CLI, PROJECT } from "../../../deploy/omega-deploy/session.ts";

const REPO = fileURLToPath(new URL("../../../../../", import.meta.url));
const EXAMPLE = fileURLToPath(new URL("./schedule_store.py", import.meta.url));
const DRIVER = fileURLToPath(new URL("./drive.py", import.meta.url));
const TOKEN = randomBytes(32).toString("base64url");
const DIGEST = createHash("sha256").update(TOKEN).digest("hex");
const VALUE = { language: "German", channel: "email" };
const THIRTY_DAYS_MS = 30 * 24 * 60 * 60 * 1000;
const ANSWER = "Echo: Where is order 7?";
const NOT_REWOUND = ["sandbox files", "outside services", "memory", "model sampling"];
// One step's facts, as drive.py printed them.
type Facts = Record<string, any>;

let root = "";
let url = "";
let serve: ChildProcess | undefined;
let serveLog = "";

interface Run {
  readonly code: number | null;
  readonly steps: readonly Record<string, unknown>[];
  readonly printed: readonly string[];
  readonly stderr: string;
}

/** Run drive.py with only the variables the example reads: no key, no proxy, nothing else from this environment. */
function python(env: Readonly<Record<string, string>>): Promise<Run> {
  return new Promise((resolve, reject) => {
    const child = spawn("python3", ["-I", DRIVER], { env: { PATH: process.env.PATH ?? "", ...env }, timeout: 120_000 });
    let out = "";
    let stderr = "";
    child.stdout.setEncoding("utf8").on("data", (chunk: string) => { out += chunk; });
    child.stderr.setEncoding("utf8").on("data", (chunk: string) => { stderr += chunk; });
    child.on("error", reject);
    child.on("close", (code) => {
      const lines = out.split("\n").filter((line) => line !== "");
      resolve({
        code, stderr,
        steps: lines.filter((line) => line.startsWith("{")).map((line) => JSON.parse(line) as Record<string, unknown>),
        printed: lines.filter((line) => !line.startsWith("{"))
      });
    });
  });
}

async function freePort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as AddressInfo).port;
  await new Promise<void>((resolve) => server.close(() => resolve()));
  return port;
}

before(async () => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "omega-python-schedule-store-docs-")));
  const port = await freePort();
  // Only what the server needs: no key, and no store embedder, so a search with a query is a text match.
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

test("the page shows schedule_store.py's functions whole, so every line stays at 100 characters or fewer", () => {
  const lines = readFileSync(EXAMPLE, "utf8").split("\n");
  assert.deepEqual(lines.filter((line) => line.length > 100), []);
});

test("schedules, keeps memory, replays from an earlier checkpoint, reads the store with asyncio and starts a run later", { timeout: 180_000 }, async () => {
  const start = Date.now();
  const ran = await python({ SUPPORT_BOT_URL: url, SUPPORT_BOT_TOKEN: TOKEN });
  const why = `${ran.stderr}\n${serveLog}`;
  assert.equal(ran.code, 0, why);
  const step = (name: string) => {
    const found = ran.steps.find((item) => item.step === name);
    assert.ok(found !== undefined, `no ${name} step: ${JSON.stringify(ran.steps)}\n${why}`);
    return found as Facts;
  };
  assert.deepEqual(ran.steps.map((item) => item.step), [
    "create_cron", "list_crons", "pause_and_resume", "delete_cron", "remember", "search", "list_namespaces", "forget",
    "ask", "earlier_checkpoint", "preview_replay", "replay", "newest_refused", "remember_async",
    "start_later", "read_until_started", "read_the_rest", "start_now"
  ], why);

  // Crons: made by this token (named by a short digest, never the token), listed with the limit, paused and resumed.
  const { cron } = step("create_cron");
  assert.deepEqual([cron.entry, cron.schedule, cron.timezone, cron.threadId, cron.paused],
    ["support", "0 9 * * 1-5", "Europe/Berlin", null, false], why);
  assert.equal(typeof cron.nextRunAt, "string", why);
  assert.equal(cron.createdBy, `sha256:${DIGEST.slice(0, 12)}`, why);
  assert.equal("input" in cron, false, "a cron view never shows its input");
  assert.deepEqual(step("list_crons"), { step: "list_crons", ids: [cron.id], limit: 50 }, why);
  const pausing = step("pause_and_resume");
  assert.deepEqual(pausing.paused, [true, null], why);
  assert.equal(pausing.resumed[0], false, why);
  assert.equal(typeof pausing.resumed[1], "string", why);
  assert.deepEqual(step("delete_cron"), { step: "delete_cron", deleted: { id: cron.id, deleted: true }, left: [] }, why);

  // Memory: put with a 30-day TTL, read back, found by a text match (no embedder), listed, deleted.
  const { put, item } = step("remember");
  assert.deepEqual([put.namespace, put.key, put.value], [["users", "u1"], "preferences", VALUE], why);
  assert.ok(put.expiresAt >= start + THIRTY_DAYS_MS && put.expiresAt <= Date.now() + THIRTY_DAYS_MS, String(put.expiresAt));
  assert.deepEqual([item.namespace, item.key, item.value, item.expiresAt], [["users", "u1"], "preferences", VALUE, put.expiresAt], why);
  assert.deepEqual(step("search"), { step: "search", mode: "lexical", items: [[["users", "u1"], "preferences", 1]] }, why);
  assert.deepEqual(step("list_namespaces"), { step: "list_namespaces", namespaces: [["users", "u1"]] }, why);
  assert.deepEqual(step("forget"), { step: "forget", deleted: { deleted: true }, namespaces: [] }, why);

  // Time travel: the run ends at its newest checkpoint; a preview and a replay start from the oldest.
  const asked = step("ask");
  assert.deepEqual([asked.status, asked.output], ["succeeded", ANSWER], why);
  const checkpoint = step("earlier_checkpoint");
  assert.equal(checkpoint.order, "newest_first", why);
  assert.equal(checkpoint.newest_phase, "finished", why);
  assert.ok(checkpoint.count >= 2, `the run has ${String(checkpoint.count)} checkpoints\n${why}`);
  assert.notEqual(checkpoint.id, checkpoint.newest, why);
  const preview = step("preview_replay");
  assert.deepEqual([preview.kind, preview.run, preview.checkpoint, preview.not_rewound],
    ["replay", asked.id, checkpoint.id, NOT_REWOUND], why);
  assert.equal(typeof preview.from_step, "number", why);
  assert.ok(Array.isArray(preview.will_run), why);
  const replayed = step("replay");
  assert.deepEqual([replayed.kind, replayed.checkpoint, replayed.status], ["replay", checkpoint.id, "succeeded"], why);
  assert.equal(typeof replayed.id, "string", why);
  assert.notEqual(replayed.id, asked.id, "a replay is a new run");
  const refused = step("newest_refused");
  assert.deepEqual([refused.code, refused.status], ["checkpoint_not_replayable", 422], why);

  // The asyncio client: the same calls, awaited.
  assert.deepEqual(step("remember_async"), { step: "remember_async", value: { language: "French" }, namespaces: [] }, why);

  // A run started later: queued until startAfter, two seconds after it was accepted; its stream, dropped after the
  // run's first event, picks up after that event's id with nothing sent twice.
  const later = step("start_later");
  assert.equal(later.status, "queued", why);
  assert.equal(later.policy.afterSeconds, 2, why);
  assert.deepEqual(later.read, later.policy, why);
  const startAfter = Date.parse(later.policy.startAfter);
  const delay = startAfter - Date.parse(later.created);
  assert.ok(delay >= 2000 && delay < 3000, `startAfter is ${String(delay)} ms after createdAt\n${why}`);
  const dropped = step("read_until_started");
  assert.equal(dropped.last_event_id, "1", why);
  assert.ok(dropped.seen_at * 1000 >= startAfter, `the run started before startAfter\n${why}`);
  const rest = step("read_the_rest");
  const ids = rest.events.map((event: [string, string | null]) => event[1]).filter((id: string | null) => id !== null);
  assert.ok(ids.length >= 2, why);
  assert.deepEqual(ids, ids.map((_id: string, index: number) => String(index + 2)), "the events after id 1, in order, once each");
  assert.deepEqual(rest.events.at(-1), ["studio.end", null], why);
  assert.equal(rest.end.status, "succeeded", why);
  assert.deepEqual([rest.status, rest.output], ["succeeded", ANSWER], why);
  // after_seconds=0 starts the run now: it is not held, and has no startAfter.
  const now = step("start_now");
  assert.notEqual(now.status, "queued", why);
  assert.deepEqual([now.policy.afterSeconds, now.policy.startAfter], [0, null], why);

  // What the functions printed, in order.
  const printed = [...ran.printed];
  assert.equal(printed.length, 17, printed.join("\n"));
  assert.deepEqual(printed.slice(0, 12), [
    `created ${String(cron.id)} 0 9 * * 1-5 Europe/Berlin`,
    "1 of 50 crons",
    `${String(cron.id)} active`,
    "paused, next run None",
    "resumed, next run set: True",
    `deleted ${String(cron.id)}`,
    "preferences German email",
    "lexical preferences",
    "users/u1",
    "deleted True",
    `succeeded ${ANSWER}`,
    printed[11]
  ]);
  assert.match(printed[11] ?? "", /^replay from step \d+ runs/);
  assert.deepEqual(printed.slice(12, 14), [`not rewound: ${NOT_REWOUND.join(", ")}`, `replay ${String(replayed.id)} succeeded`]);
  assert.deepEqual(printed.slice(14), [
    `queued until ${String(later.policy.startAfter)}`,
    "dropped after event 1",
    "resumed at event 2 and read to studio.end"
  ]);

  // Nothing printed or answered the token, and the server never logged it.
  assert.ok(!JSON.stringify(ran).includes(TOKEN));
  assert.ok(!serveLog.includes(TOKEN));
});
