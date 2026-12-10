// Real local omega serve, generated bearer digest, deterministic workflow approvals, no model.
// The project and SQLite store live under ignored .omega/ and are removed after the tests.
import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type AddressInfo } from "node:net";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { connect } from "@omega/sdk";
import { refundOrder } from "../hd/approve-tool-calls-from-a-web-ui.ts";
import { main, startReview, listWaiting, showRefusal } from "./resolve-many.ts";

type Result = Awaited<ReturnType<typeof main>>;
const REPO = fileURLToPath(new URL("../../../../../", import.meta.url));
const CLI = join(REPO, "packages/cli/dist/index.js");
const PYTHON = fileURLToPath(new URL("./resolve_many.py", import.meta.url));
const TOKEN = randomBytes(32).toString("base64url");
const DIGEST = createHash("sha256").update(TOKEN).digest("hex");
let root = "";
let url = "";
let serve: ChildProcess | undefined;
let serveLog = "";
let spawnError: Error | undefined;

async function freePort() {
  const server = createServer();
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const port = (server.address() as AddressInfo).port;
  await new Promise<void>((resolve) => server.close(() => resolve()));
  return port;
}

// hd serves /chat, not an omega project. Borrow its refund tool's policy, not its live model.
// Unlike in-flight tool interrupts, parallel workflow approvals share a waiting checkpoint.
function writeProject() {
  assert.deepEqual(refundOrder.annotations?.approval, {
    mode: "always", reason: "Refunds move money."
  });
  writeFileSync(join(root, "omega.studio.json"), JSON.stringify({
    entries: [{ id: "refund-review", kind: "workflow", module: "./entry.ts", export: "workflow" }]
  }));
  const policy = JSON.stringify({
    tool: refundOrder.name, reason: refundOrder.annotations!.approval!.reason
  });
  writeFileSync(join(root, "entry.ts"), `
import {
  approvalStep, createOmega, defineWorkflow, InMemoryTraceSink,
  inputStep, outputStep, workflowEdge
} from "@omega/core";
const policy = ${policy};
const orders = [
  { node: "refund-a", orderId: "A-7", amountUsd: 30 },
  { node: "refund-b", orderId: "B-8", amountUsd: 40 }
];
export const workflow = defineWorkflow({
  id: "refund-review",
  name: "Review simulated refunds",
  steps: [
    inputStep("input"),
    ...orders.map(({ node, orderId, amountUsd }) => approvalStep(node, {
      approvalId: node, reason: policy.reason,
      config: { input: { tool: policy.tool, orderId, amountUsd } }
    })),
    // Read the resumed nodes' outputs, not the submitted request or receipt metadata.
    outputStep("final", { config: { input: {
      reviews: orders.map(({ node }) => ({
        nodeId: node,
        approved: "{{nodes." + node + ".approved}}",
        reason: "{{nodes." + node + ".reason}}"
      }))
    } } })
  ],
  edges: orders.flatMap(({ node }) => [
    workflowEdge("input", node),
    ...[true, false].map((approved) => workflowEdge(node, "final", {
      id: node + "-" + approved,
      condition: { path: "output.approved", equals: approved }
    }))
  ])
});
// Both branches record review only: this fixture does not execute a refund or call a model.
export const app = createOmega({ trace: new InMemoryTraceSink() });
`);
}

before(async () => {
  const scratch = join(REPO, ".omega", "docs-resolve-many");
  mkdirSync(scratch, { recursive: true });
  root = realpathSync(mkdtempSync(join(scratch, "serve-")));
  writeProject();
  const port = await freePort();
  const env: NodeJS.ProcessEnv = {
    PATH: process.env.PATH ?? "/usr/bin:/bin",
    HOME: root, TMPDIR: root,
    OMEGA_NO_UPDATE_CHECK: "1", NO_COLOR: "1", NODE_NO_WARNINGS: "1",
    OMEGA_SERVE_TOKEN: `sha256:${DIGEST}`,
    ...(process.env.NODE_OPTIONS === undefined ? {} : { NODE_OPTIONS: process.env.NODE_OPTIONS })
  };
  serve = spawn(process.execPath, [
    CLI, "serve", "--project", root, "--host", "127.0.0.1", "--port", String(port),
    "--store", join(root, "runs.sqlite")
  ], { cwd: REPO, env, stdio: ["ignore", "pipe", "pipe"] });
  serve.on("error", (error) => { spawnError = error; });
  serve.stdout?.setEncoding("utf8").on("data", (chunk: string) => { serveLog += chunk; });
  serve.stderr?.setEncoding("utf8").on("data", (chunk: string) => { serveLog += chunk; });
  url = `http://127.0.0.1:${port}`;
  for (let attempt = 0; attempt < 300; attempt += 1) {
    if (spawnError !== undefined) throw spawnError;
    if (serve.exitCode !== null || serve.signalCode !== null) break;
    const response = await fetch(`${url}/health`, {
      signal: AbortSignal.timeout(1_000)
    }).catch(() => undefined);
    if (response !== undefined) await response.arrayBuffer();
    if (response?.status === 200) return;
    await sleep(100);
  }
  const safeLog = serveLog.split(TOKEN).join("[redacted]").split(DIGEST).join("[redacted]");
  throw new Error(`omega serve did not answer /health: ${safeLog}`);
}, { timeout: 60_000 });

after(async () => {
  try {
    if (serve?.pid !== undefined && serve.exitCode === null && serve.signalCode === null) {
      const exited = once(serve, "exit");
      serve.kill("SIGTERM");
      const kill = setTimeout(() => { serve?.kill("SIGKILL"); }, 5_000);
      try { await exited; } finally { clearTimeout(kill); }
    }
  } finally {
    if (root !== "") rmSync(root, { recursive: true, force: true });
  }
}, { timeout: 15_000 });

async function assertReview(result: Result) {
  const client = connect(url, { token: TOKEN });
  const waiting = result.waiting.interrupts;
  assert.equal(waiting.length, 2);
  assert.equal(new Set(waiting.map((item) => item.id)).size, 2);
  assert.equal(new Set(waiting.map((item) => item.checkpointId)).size, 1);
  assert.deepEqual(waiting.map((item) => item.nodeId), ["refund-a", "refund-b"]);
  for (const item of waiting) {
    assert.equal(item.runId, result.runId);
    assert.equal(item.kind, "approval");
    assert.equal(item.status, "pending");
    assert.equal(item.reason, "Refunds move money.");
    assert.equal(item.resolution, null);
    assert.deepEqual(item.decisions, ["approve", "reject", "respond"]);
  }
  assert.deepEqual([result.refused.status, result.refused.code], [409, "invalid_interrupt_batch"]);
  assert.deepEqual(result.refused.after, result.refused.before);
  assert.deepEqual(result.refused.before, result.waiting);
  assert.equal(result.batch.receipts.length, 2);
  assert.equal(new Set(result.receipts.map((receipt) => receipt.id)).size, 2);
  assert.deepEqual(result.receipts.map((receipt) => receipt.interruptId),
    waiting.map((item) => item.id));
  assert.deepEqual(result.receipts.map((receipt) => receipt.decision), ["approve", "reject"]);
  assert.deepEqual(result.receipts.map((receipt) => receipt.reason),
    [null, "The second refund needs an order check."]);
  for (const [index, receipt] of result.batch.receipts.entries()) {
    assert.equal(receipt.action, "interrupt.resolve");
    assert.equal(receipt.operationId, "resolveInterrupts");
    assert.equal(receipt.actor, "token");
    assert.equal(receipt.runId, result.runId);
    const decided = await client.interrupts.get(waiting[index]!.id);
    assert.equal(decided.status, "resolved");
    assert.equal(decided.resolution?.receiptId, receipt.id);
    assert.equal(decided.resolution?.decision, index === 0 ? "approve" : "reject");
  }
  assert.deepEqual(result.remaining.interrupts, []);
  assert.equal(result.remaining.pending, 0);
  const run = await client.runs.get(result.runId);
  assert.equal(run.status, "succeeded");
  assert.deepEqual(run.output, {
    reviews: [
      { nodeId: "refund-a", approved: true, reason: null },
      {
        nodeId: "refund-b", approved: false,
        reason: "The second refund needs an order check."
      }
    ]
  });
  assert.ok(!JSON.stringify(result).includes(TOKEN), "result omits the bearer");
  assert.ok(!serveLog.includes(TOKEN), "server log omits the bearer");
}

test("JS main lists, refuses atomically, then approves and rejects with ordered receipts", {
  timeout: 60_000
}, async (t) => {
  const log = t.mock.method(console, "log", () => {});
  assert.equal((await fetch(`${url}/studio/v1/interrupts`)).status, 401);
  const result = await main(url, TOKEN);
  await assertReview(result);
  assert.equal(log.mock.callCount(), 1);
  assert.deepEqual(JSON.parse(String(log.mock.calls[0]!.arguments[0])), result);
});

test("Python main uses the real SDK and the same local server", { timeout: 60_000 }, async () => {
  const output = await new Promise<{ stdout: string; stderr: string; code: number | null }>(
    (resolve, reject) => {
      const child = spawn("python3", ["-I", "-B", PYTHON], {
        cwd: root,
        env: {
          PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: root, TMPDIR: root,
          OMEGA_URL: url, OMEGA_TOKEN: TOKEN,
          OMEGA_PY_CLIENT: join(REPO, "sdks/python/omega_client/src")
        },
        stdio: ["ignore", "pipe", "pipe"]
      });
      let stdout = "";
      let stderr = "";
      child.stdout.setEncoding("utf8").on("data", (chunk: string) => { stdout += chunk; });
      child.stderr.setEncoding("utf8").on("data", (chunk: string) => { stderr += chunk; });
      const timer = setTimeout(() => { child.kill("SIGKILL"); }, 45_000);
      child.on("error", (error) => { clearTimeout(timer); reject(error); });
      child.on("close", (code) => { clearTimeout(timer); resolve({ stdout, stderr, code }); });
    }
  );
  assert.ok(!output.stdout.includes(TOKEN) && !output.stderr.includes(TOKEN));
  const safeError = output.stderr.split(TOKEN).join("[redacted]");
  assert.equal(output.code, 0, safeError);
  assert.equal(output.stdout.trim().split("\n").length, 1);
  await assertReview(JSON.parse(output.stdout) as Result);
});

test("unrelated approvals do not make a refused batch look partially applied", {
  timeout: 60_000
}, async () => {
  const control = connect(url, { token: TOKEN });
  const run = await startReview(control);
  const waiting = await listWaiting(control, run.id);
  let otherRunId: string | undefined;
  const client = connect(url, {
    token: TOKEN,
    fetch: async (input, init) => {
      const response = await fetch(input, init);
      if (init?.method === "POST" && response.status === 409) {
        otherRunId = (await startReview(control)).id;
      }
      return response;
    }
  });
  try {
    const refused = await showRefusal(client, run.id, waiting.interrupts[0]!.id);
    assert.deepEqual(refused.after.interrupts, refused.before.interrupts);
    assert.equal(refused.after.pending, refused.before.pending + 2);
    assert.notEqual(refused.after.lastEventId, refused.before.lastEventId);
  } finally {
    for (const id of [run.id, otherRunId]) {
      if (id === undefined) continue;
      const list = await listWaiting(control, id);
      await control.interrupts.resolveMany(list.interrupts.map((item) => ({
        interruptId: item.id, decision: "approve"
      })));
    }
  }
});

test("batches refuse cross-run approvals and missing rejection reasons without changes", {
  timeout: 60_000
}, async () => {
  const client = connect(url, { token: TOKEN });
  const first = await startReview(client);
  const second = await startReview(client);
  const a = await listWaiting(client, first.id);
  const b = await listWaiting(client, second.id);
  const before = await client.interrupts.list({ status: "pending" });
  await assert.rejects(client.interrupts.resolveMany([
    { interruptId: a.interrupts[0]!.id, decision: "approve" },
    { interruptId: b.interrupts[0]!.id, decision: "approve" }
  ]), { status: 409, code: "invalid_interrupt_batch" });
  await assert.rejects(client.interrupts.resolveMany([
    { interruptId: a.interrupts[0]!.id, decision: "approve" },
    { interruptId: a.interrupts[1]!.id, decision: "reject" }
  ]), { status: 422, code: "invalid_decision" });
  assert.deepEqual(await client.interrupts.list({ status: "pending" }), before);
  for (const list of [a, b]) {
    await client.interrupts.resolveMany(list.interrupts.map((item) => ({
      interruptId: item.id, decision: "approve"
    })));
  }
});
