// Per-run breakpoints and the store's TTL and search through both clients, against a real `omega serve` on 127.0.0.1.
// The served project is a copy of the agent server's keyless fixture: its `greet` workflow (input -> greeter -> final)
// has named nodes a run can pause before, and its model is a local function model. The docs example projects are
// Omega agents, which have no node a run can pause at. No API key, no model call leaves the machine.
// Needs a built checkout (pnpm install && pnpm build) and python3.
// Run: node --test packages/sdk/examples/breakpoints-and-store.test.mjs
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
const SOURCE_PROJECT = join(REPO, "packages/agent-server/fixtures/serve-fixture");
const PYTHON_CLIENT = join(REPO, "sdks/python/omega_client/src");
const TOKEN = randomBytes(32).toString("base64url");
const DIGEST = createHash("sha256").update(TOKEN).digest("hex");
const TEST_TIMEOUT = 90_000;
const REQUEST_TIMEOUT = 20_000;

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
  root = mkdtempSync(join(tmpdir(), "omega-breakpoints-store-"));
  // Inside the checkout so the copied workflow resolves @omega/core from the workspace.
  const scratch = join(REPO, ".omega");
  mkdirSync(scratch, { recursive: true });
  project = mkdtempSync(join(scratch, "breakpoints-store-project-"));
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

const signal = () => ({ signal: AbortSignal.timeout(REQUEST_TIMEOUT) });

/** A paused run as the server reports it: paused before `final`, after input and greeter ran. */
function assertPausedBeforeFinal(run, label) {
  assert.equal(run.status, "paused", `${label}: ${JSON.stringify(run)}\n${serveLog}`);
  assert.equal(run.output?.waiting?.kind, "breakpoint", label);
  assert.deepEqual(run.output.waiting.before, ["final"], label);
  assert.deepEqual(run.output.waiting.nextNodeIds, ["final"], label);
  assert.deepEqual(run.steps.map((step) => step.nodeId), ["input", "greeter"], `${label}: final has not run`);
}

/** An expiry about `seconds` from `start` (both epoch milliseconds), allowing for the request's own time. */
function assertExpiresIn(item, seconds, start, end, label) {
  assert.equal(typeof item.expiresAt, "number", `${label}: ${JSON.stringify(item)}`);
  assert.ok(item.expiresAt >= start + seconds * 1_000 - 1_000 && item.expiresAt <= end + seconds * 1_000 + 1_000,
    `${label}: expiresAt ${item.expiresAt} is not ${seconds}s after [${start}, ${end}]`);
}

test("the JavaScript client pauses a run before a named node, and keeps, refreshes, searches and expires store items",
  { timeout: TEST_TIMEOUT }, async () => {
    const client = connect(url, { token: TOKEN });

    const created = await client.runs.create({ entry: "greet", input: { name: "Ada" }, interruptBefore: ["final"] }, signal());
    assertPausedBeforeFinal(await client.runs.join(created.id, signal()), "js interruptBefore");

    const ns = ["e2e", "js"];
    let start = Date.now();
    const minutes = await client.store.putItem(ns, "minutes", { color: "blue", note: "kept for a minute" }, { ttl: 1, ...signal() });
    assertExpiresIn(minutes, 60, start, Date.now(), "js ttl minutes");
    start = Date.now();
    const seconds = await client.store.putItem(ns, "seconds", { color: "red", note: "kept for two minutes" }, { ttlSeconds: 120, ...signal() });
    assertExpiresIn(seconds, 120, start, Date.now(), "js ttlSeconds");

    await sleep(50);
    const plain = await client.store.getItem(ns, "minutes", signal());
    assert.equal(plain.expiresAt, minutes.expiresAt, "a read without refresh_ttl keeps the expiry");
    const refreshed = await client.store.getItem(ns, "minutes", { refreshTtl: true, ...signal() });
    assert.ok(refreshed.expiresAt > minutes.expiresAt, `refresh_ttl moves expiresAt forward: ${minutes.expiresAt} -> ${refreshed.expiresAt}`);

    const filtered = await client.store.searchItems(["e2e"], { filter: { color: "blue" }, ...signal() });
    assert.equal(filtered.mode, "list");
    assert.deepEqual(filtered.items.map((item) => [item.namespace, item.key]), [[ns, "minutes"]]);
    const queried = await client.store.searchItems(ns, { query: "two minutes", ...signal() });
    assert.notEqual(queried.mode, "list");
    assert.deepEqual(queried.items.map((item) => item.key), ["seconds"]);

    const brief = await client.store.putItem(ns, "brief", { color: "blue" }, { ttl: 1 / 60, ...signal() });
    await sleep(Math.max(0, brief.expiresAt - Date.now()) + 500);
    await assert.rejects(client.store.getItem(ns, "brief", signal()), (error) => error.status === 404 && error.code === "not_found");
    const live = await client.store.searchItems(ns, { filter: { color: "blue" }, ...signal() });
    assert.deepEqual(live.items.map((item) => item.key), ["minutes"], "an expired item is not found by search");

    await assert.rejects(client.store.putItem(ns, "both", { a: 1 }, { ttl: 1, ttlSeconds: 60, ...signal() }), (error) => error.code === "invalid_request" && error.status === null);
    await assert.rejects(client.store.getItem(ns, "both", signal()), (error) => error.status === 404, "a refused put sends nothing");
  });

test("the Python client pauses a run before a named node, and keeps, refreshes, searches and expires store items",
  { timeout: TEST_TIMEOUT }, () => {
    const program = `
import json, os, sys, time
sys.path.insert(0, os.environ["OMEGA_PY_CLIENT"])
from omega_client import connect, RemoteAgentError
client = connect(os.environ["OMEGA_URL"], os.environ["OMEGA_TOKEN"], timeout=20)
def now(): return int(time.time() * 1000)
def refused(call):
    try:
        call()
        return None
    except RemoteAgentError as error:
        return [error.status, error.code]
out = {}
created = client.runs.create({"entry": "greet", "input": {"name": "Ada"}}, interrupt_before=["final"])
out["paused"] = client.runs.join(created["id"])
ns = ["e2e", "py"]
start = now(); out["minutes"] = client.store.put_item(ns, "minutes", {"color": "blue", "note": "kept for a minute"}, ttl=1); out["minutes_window"] = [start, now()]
start = now(); out["seconds"] = client.store.put_item(ns, "seconds", {"color": "red", "note": "kept for two minutes"}, ttl_seconds=120); out["seconds_window"] = [start, now()]
time.sleep(0.05)
out["plain"] = client.store.get_item(ns, "minutes")
out["refreshed"] = client.store.get_item(ns, "minutes", refresh_ttl=True)
out["filtered"] = client.store.search_items(["e2e", "py"], filter={"color": "blue"})
out["queried"] = client.store.search_items(ns, query="two minutes")
brief = client.store.put_item(ns, "brief", {"color": "blue"}, ttl=1 / 60)
time.sleep(max(0, brief["expiresAt"] - now()) / 1000 + 0.5)
out["expired"] = refused(lambda: client.store.get_item(ns, "brief"))
out["live"] = client.store.search_items(ns, filter={"color": "blue"})
out["both"] = refused(lambda: client.store.put_item(ns, "both", {"a": 1}, ttl=1, ttl_seconds=60))
out["both_after"] = refused(lambda: client.store.get_item(ns, "both"))
print(json.dumps(out))
`;
    const run = spawnSync("python3", ["-I", "-c", program], {
      encoding: "utf8", timeout: 75_000,
      env: { PATH: process.env.PATH ?? "/usr/bin:/bin", OMEGA_PY_CLIENT: PYTHON_CLIENT, OMEGA_URL: url, OMEGA_TOKEN: TOKEN }
    });
    assert.equal(run.status, 0, `exit ${run.status}\nstdout:\n${run.stdout}\nstderr:\n${run.stderr}\nserver:\n${serveLog}`);
    const out = JSON.parse(run.stdout.trim().split("\n").at(-1));
    assertPausedBeforeFinal(out.paused, "py interrupt_before");
    assertExpiresIn(out.minutes, 60, ...out.minutes_window, "py ttl minutes");
    assertExpiresIn(out.seconds, 120, ...out.seconds_window, "py ttl_seconds");
    assert.equal(out.plain.expiresAt, out.minutes.expiresAt, "a read without refresh_ttl keeps the expiry");
    assert.ok(out.refreshed.expiresAt > out.minutes.expiresAt, "refresh_ttl moves expiresAt forward");
    assert.equal(out.filtered.mode, "list");
    assert.deepEqual(out.filtered.items.map((item) => [item.namespace, item.key]), [[["e2e", "py"], "minutes"]]);
    assert.notEqual(out.queried.mode, "list");
    assert.deepEqual(out.queried.items.map((item) => item.key), ["seconds"]);
    assert.deepEqual(out.expired, [404, "not_found"]);
    assert.deepEqual(out.live.items.map((item) => item.key), ["minutes"], "an expired item is not found by search");
    assert.deepEqual(out.both, [null, "invalid_request"]);
    assert.deepEqual(out.both_after, [404, "not_found"], "a refused put sends nothing");
  });
