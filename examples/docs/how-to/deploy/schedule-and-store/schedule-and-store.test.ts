// The "Schedule runs and keep memory" how-to: schedule.ts and store.ts run against `omega serve` of the support-bot
// example on 127.0.0.1, behind a token made for this test (the server gets only its sha256 digest), with no API key
// and no model call. Each run starts from an empty store in a scratch directory.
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
import { connect } from "@omega/sdk";
import { OMEGA_CLI, PROJECT } from "../../../deploy/omega-deploy/session.ts";
import { createCron, main as schedule } from "./schedule.ts";
import { main as store } from "./store.ts";

const REPO = fileURLToPath(new URL("../../../../../", import.meta.url));
const TOKEN = randomBytes(32).toString("base64url");
const DIGEST = createHash("sha256").update(TOKEN).digest("hex");
const VALUE = { language: "German", channel: "email" };
const THIRTY_DAYS_MS = 30 * 24 * 60 * 60 * 1000;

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
  root = realpathSync(mkdtempSync(join(tmpdir(), "omega-schedule-store-docs-")));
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

test("schedule.ts creates a cron, lists it with the limit, pauses and resumes it, and deletes it", { timeout: 60_000 }, async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const ran = await schedule(url, TOKEN);
  const { cron } = ran;
  assert.deepEqual([cron.entry, cron.schedule, cron.timezone, cron.threadId, cron.paused],
    ["support", "0 9 * * 1-5", "Europe/Berlin", null, false]);
  assert.equal(typeof cron.nextRunAt, "string");
  // The cron names the token that made it by a short digest, never the token.
  assert.equal(cron.createdBy, `sha256:${DIGEST.slice(0, 12)}`);
  assert.equal(ran.listed.limit, 50);
  assert.deepEqual(ran.listed.crons.map((item) => item.id), [cron.id]);
  // Paused, it has no next run; resumed, it has one again.
  assert.deepEqual([ran.paused.paused, ran.paused.nextRunAt], [true, null]);
  assert.equal(ran.resumed.paused, false);
  assert.equal(typeof ran.resumed.nextRunAt, "string");
  assert.deepEqual(ran.deleted, { id: cron.id, deleted: true });
  assert.deepEqual(log.mock.calls.map((call) => call.arguments), [
    ["created", cron.id, "0 9 * * 1-5", "Europe/Berlin"],
    ["1 of 50 crons"],
    [cron.id, "active"],
    ["paused", null],
    ["resumed", false],
    ["deleted", cron.id]
  ]);
  const client = connect(url, { token: TOKEN });
  assert.deepEqual((await client.crons.list()).crons, []);
  // No view shows the run's input or the token, and the server never printed the token.
  const shown = JSON.stringify(ran);
  assert.ok(!shown.includes("orders still open"), shown);
  assert.ok(!shown.includes(TOKEN));
  assert.ok(!serveLog.includes(TOKEN));
});

test("a create sent twice makes two crons, and one past the limit is refused with 409 cron_limit", { timeout: 60_000 }, async (t) => {
  t.mock.method(console, "log", () => {});
  const client = connect(url, { token: TOKEN });
  const { limit } = await client.crons.list();
  const made: Awaited<ReturnType<typeof createCron>>[] = [];
  for (let index = 0; index < limit; index += 1) made.push(await createCron(client));
  // The same request each time, and a new cron each time.
  assert.equal(new Set(made.map((cron) => cron.id)).size, limit);
  await assert.rejects(createCron(client), { code: "cron_limit", status: 409 });
  for (const cron of made) await client.crons.delete(cron.id);
  assert.deepEqual((await client.crons.list()).crons, []);
});

test("store.ts puts an item, reads it back, finds it, lists its namespace and deletes it", { timeout: 60_000 }, async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const start = Date.now();
  const ran = await store(url, TOKEN);
  assert.deepEqual([ran.put.namespace, ran.put.key, ran.put.value], [["users", "u1"], "preferences", VALUE]);
  const expiresAt = ran.put.expiresAt ?? 0;
  assert.ok(expiresAt >= start + THIRTY_DAYS_MS && expiresAt <= Date.now() + THIRTY_DAYS_MS, String(expiresAt));
  assert.deepEqual([ran.item.namespace, ran.item.key, ran.item.value, ran.item.expiresAt],
    [["users", "u1"], "preferences", VALUE, ran.put.expiresAt]);
  // With no embedder on the server, a query is a text match: mode "lexical", score 1 for a match.
  assert.equal(ran.found.mode, "lexical");
  assert.deepEqual(ran.found.items.map((item) => [item.namespace, item.key, item.score]), [[["users", "u1"], "preferences", 1]]);
  assert.deepEqual(ran.namespaces, [["users", "u1"]]);
  assert.deepEqual(ran.deleted, { deleted: true });
  assert.deepEqual(log.mock.calls.map((call) => call.arguments), [
    ["preferences", JSON.stringify(VALUE)],
    ["lexical", "preferences"],
    ["users/u1"],
    ["deleted", true]
  ]);
  const client = connect(url, { token: TOKEN });
  await assert.rejects(client.store.getItem(["users", "u1"], "preferences"), { code: "not_found", status: 404 });
  assert.deepEqual(await client.store.listNamespaces(), []);
});

test("the store refuses a value that is not an object, a TTL out of range and a namespace of nine parts", async () => {
  const client = connect(url, { token: TOKEN });
  const refused = { code: "invalid_request", status: 400 };
  await assert.rejects(client.store.putItem(["users", "u1"], "list", ["German"] as never), refused);
  await assert.rejects(client.store.putItem(["users", "u1"], "prefs", VALUE, { ttlSeconds: 0 }), refused);
  await assert.rejects(client.store.putItem(["users", "u1"], "prefs", VALUE, { ttlSeconds: 31_536_001 }), refused);
  const nine = ["a", "b", "c", "d", "e", "f", "g", "h", "i"];
  await assert.rejects(client.store.putItem(nine, "prefs", VALUE), refused);
  // A single string is refused before any request is sent.
  await assert.rejects(client.store.putItem("users" as never, "prefs", VALUE), { code: "invalid_request", status: null });
  // At the edges of the range, the item is kept.
  const longest = await client.store.putItem(["users", "u1"], "prefs", VALUE, { ttlSeconds: 31_536_000 });
  assert.equal(longest.key, "prefs");
  await client.store.deleteItem(["users", "u1"], "prefs");
});
