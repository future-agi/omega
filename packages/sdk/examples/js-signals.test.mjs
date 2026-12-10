// Abort signals on assistant and run reads, and the store's camelCase timestamps, through the JavaScript client against
// a real `omega serve` of a copy of the keyless support-bot project on 127.0.0.1. No API key, no model call.
// Needs a built checkout (pnpm install && pnpm build).
// Run: node --test packages/sdk/examples/js-signals.test.mjs
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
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
const SOURCE_PROJECT = join(REPO, "examples/docs/deploy/omega-deploy/support-bot");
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
  root = mkdtempSync(join(tmpdir(), "omega-js-signals-"));
  // Inside the checkout so the copied agent resolves @omega/core from the workspace.
  const scratch = join(REPO, ".omega");
  mkdirSync(scratch, { recursive: true });
  project = mkdtempSync(join(scratch, "js-signals-project-"));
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

test("assistant and run reads take a live signal, and a fired signal stops a write before the server applies it", async () => {
  const client = connect(url, { token: TOKEN });
  const live = new AbortController();
  const options = { signal: live.signal };

  const catalog = await client.assistants.list("support", options);
  assert.ok(Array.isArray(catalog.presets), serveLog);
  await assert.rejects(client.assistants.get("assistant_missing", options), (error) => error.status === 404, "a server refusal still reaches the caller");

  const run = await client.runs.create({ entry: "support", input: "hello" });
  assert.equal((await client.runs.get(run.id, options)).id, run.id, serveLog);
  assert.ok((await client.runs.state(run.id, options)) !== undefined);

  const reason = new Error("stopped by the caller");
  const fired = new AbortController();
  fired.abort(reason);
  await assert.rejects(client.assistants.list("support", { signal: fired.signal }), (error) => error === reason);
  await assert.rejects(client.assistants.delete("assistant_missing", { signal: fired.signal }), (error) => error === reason);
  await assert.rejects(client.runs.get("run_missing", { signal: fired.signal }), (error) => error === reason);
  await assert.rejects(client.runs.state("run_missing", { signal: fired.signal }), (error) => error === reason);
  await assert.rejects(client.assistants.get("assistant_missing", { signal: { aborted: false } }), (error) => error.code === "invalid_request" && error.status === null);

  // The server did not see a write made with a fired signal: its preset list holds the live one only.
  const preset = (name) => ({ name, config: { instructions: "Answer in one line." } });
  await assert.rejects(client.assistants.create("support", preset("signal-fired"), { signal: fired.signal }), (error) => error === reason);
  const made = await client.assistants.create("support", preset("signal-live"), options);
  assert.equal(made.name, "signal-live", serveLog);
  const names = (await client.assistants.list("support")).presets.map((item) => item.name);
  assert.ok(names.includes("signal-live"), JSON.stringify(names));
  assert.ok(!names.includes("signal-fired"), JSON.stringify(names));
});

test("store items carry createdAt and updatedAt beside created_at and updated_at", async () => {
  const client = connect(url, { token: TOKEN });
  const ns = ["js-signals", "stamps"];
  const put = await client.store.putItem(ns, "item", { color: "blue" });
  assert.equal(typeof put.created_at, "string", serveLog);
  assert.equal(put.createdAt, put.created_at);
  assert.equal(put.updatedAt, put.updated_at);
  const got = await client.store.getItem(ns, "item");
  assert.equal(got.createdAt, got.created_at);
  assert.equal(got.updatedAt, got.updated_at);
  const found = await client.store.searchItems(ns, {});
  assert.equal(found.items.length, 1);
  assert.equal(found.items[0].createdAt, found.items[0].created_at);
  assert.equal(found.items[0].updatedAt, found.items[0].updated_at);
});
