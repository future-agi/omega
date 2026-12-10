// Receipts through both clients against a real `omega serve` of a copy of the keyless support-bot project on
// 127.0.0.1: list the audit trail, check its chain, and read the receipt a run deletion leaves. No API key, no model
// call (the support-bot model echoes). Needs a built checkout (pnpm install && pnpm build) and python3.
// Run: node --test packages/sdk/examples/receipts.test.mjs
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { once } from "node:events";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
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
const PYTHON_CLIENT = join(REPO, "sdks/python/omega_client/src");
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
  root = mkdtempSync(join(tmpdir(), "omega-receipts-"));
  // Inside the checkout so the copied agent resolves @omega/core from the workspace.
  const scratch = join(REPO, ".omega");
  mkdirSync(scratch, { recursive: true });
  project = mkdtempSync(join(scratch, "receipts-project-"));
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

test("the JavaScript client deletes a run, then finds its receipt in the list and verifies the chain", { timeout: 120_000 }, async () => {
  const client = connect(url, { token: TOKEN });
  const bounded = () => ({ signal: AbortSignal.timeout(30_000) });
  const done = await client.runs.wait({ entry: "support", input: "js receipt" }, bounded());
  assert.equal(done.status, "succeeded", serveLog);

  const deleted = await client.runs.delete(done.id, { idempotencyKey: "js-receipt-1" });
  assert.equal(deleted.deleted, done.id);
  assert.equal(typeof deleted.receiptId, "string", "the deletion names its write receipt");
  const replay = await client.runs.delete(done.id, { idempotencyKey: "js-receipt-1" });
  assert.equal(replay.receiptId, deleted.receiptId, "a replay names the same receipt");

  const listed = await client.receipts.list({ runId: done.id });
  const found = listed.receipts.find((receipt) => receipt.id === deleted.receiptId);
  assert.ok(found, `the receipt ${deleted.receiptId} is in the list: ${JSON.stringify(listed.receipts.map((r) => r.id))}`);
  assert.equal(found.runId, done.id);
  assert.equal(typeof found.rowId, "string");
  assert.ok(listed.total >= listed.receipts.length);
  assert.ok((await client.receipts.list({ limit: 1 })).receipts.length <= 1);

  const verified = await client.receipts.verify();
  assert.equal(verified.ok, true, JSON.stringify(verified));
  assert.equal(verified.break, null);
  assert.ok(verified.length >= 1);

  await assert.rejects(client.receipts.list({ limit: 0 }), (error) => error.code === "invalid_request");
  await assert.rejects(client.receipts.list({ runId: "" }), (error) => error.code === "invalid_request");
});

test("the Python client reads the same receipts from the same server", { timeout: 120_000 }, () => {
  const program = `
import json, os, sys
sys.path.insert(0, os.environ["OMEGA_PY_CLIENT"])
from omega_client import connect, RemoteAgentError
client = connect(os.environ["OMEGA_URL"], os.environ["OMEGA_TOKEN"])
done = client.runs.wait({"entry": "support", "input": "py receipt"})
deleted = client.runs.delete(done["id"], idempotency_key="py-receipt-1")
listed = client.receipts.list(run_id=done["id"])
verified = client.receipts.verify()
try:
    client.receipts.list(limit=0)
    bad = "accepted"
except RemoteAgentError as error:
    bad = error.code
print(json.dumps({"run": done["id"], "deleted": deleted, "ids": [r["id"] for r in listed["receipts"]],
                  "run_ids": [r["runId"] for r in listed["receipts"]], "total": listed["total"], "verified": verified, "bad": bad}))
`;
  const run = spawnSync("python3", ["-I", "-c", program], {
    encoding: "utf8", timeout: 60_000,
    env: { PATH: process.env.PATH ?? "/usr/bin:/bin", OMEGA_PY_CLIENT: PYTHON_CLIENT, OMEGA_URL: url, OMEGA_TOKEN: TOKEN }
  });
  assert.equal(run.status, 0, `exit ${run.status}\nstdout:\n${run.stdout}\nstderr:\n${run.stderr}\nserver:\n${serveLog}`);
  const out = JSON.parse(run.stdout.trim().split("\n").at(-1));
  assert.equal(out.deleted.deleted, out.run);
  assert.equal(typeof out.deleted.receiptId, "string");
  assert.ok(out.ids.includes(out.deleted.receiptId), "the deletion's receipt is in the list");
  assert.ok(out.run_ids.every((id) => id === out.run), "the run filter lists only that run's receipts");
  assert.equal(out.verified.ok, true, JSON.stringify(out.verified));
  assert.equal(out.verified.break, null);
  assert.equal(out.bad, "invalid_request");
});
