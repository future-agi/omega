import { spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, expect, it } from "vitest";
import { WorkQueueStaleLeaseError } from "./harness-os/process-queue/errors.js";
import { createWorkQueue } from "./harness-os/process-queue/queue.js";

const roots: string[] = [];
const workers: ChildProcess[] = [];

afterEach(async () => {
  try {
    await Promise.all(
      workers.splice(0).map(async (worker) => {
        if (worker.exitCode !== null || worker.signalCode !== null || worker.pid === undefined)
          return;
        await new Promise<void>((resolve) => {
          const done = () => {
            worker.off("close", done);
            worker.off("error", done);
            resolve();
          };
          worker.once("close", done);
          worker.once("error", done);
          if (!worker.kill("SIGKILL")) done();
        });
      }),
    );
  } finally {
    for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
  }
});

it("replays a worker's durable lease after SIGKILL and requeues it once its visibility expires", async () => {
  const root = mkdtempSync(path.join(tmpdir(), "omega-work-queue-crash-resume-"));
  roots.push(root);
  const filePath = path.join(root, "work.jsonl");
  const fixture = path.join(root, "lease-and-wait.mjs");
  const queueUrl = new URL("../dist/harness-os/process-queue/queue.js", import.meta.url).href;
  writeFileSync(
    fixture,
    `import { createWorkQueue } from ${JSON.stringify(queueUrl)};
const queue = createWorkQueue({ filePath: process.argv[2], now: () => 1_100, leaseVisibilityMs: 1_000, mintLeaseId: () => "lease-before-crash" });
const lease = queue.lease("worker-before-crash");
if (lease === undefined) process.exit(2);
console.log(JSON.stringify({ item: lease.item, leaseId: lease.leaseId }));
setInterval(() => undefined, 1_000);
`,
  );

  const seeded = createWorkQueue({
    filePath,
    now: () => 1_000,
    leaseVisibilityMs: 1_000,
    mintItemId: () => "job-1",
  });
  const accepted = seeded.enqueue({
    idempotencyKey: "fixture-order-1",
    kind: "fixture",
    payload: { order: 1 },
  });
  expect(accepted.item.state).toBe("queued");

  const worker = spawn(process.execPath, [fixture, filePath], {
    stdio: ["ignore", "pipe", "pipe"],
  });
  workers.push(worker);
  let stderr = "";
  worker.stderr.on("data", (chunk) => {
    stderr += String(chunk);
  });
  const leased = await new Promise<{
    item: { id: string; state: string; attempts: number; leaseExpiresAt: number };
    leaseId: string;
  }>((resolve, reject) => {
    let output = "";
    let settled = false;
    worker.stdout.on("data", (chunk) => {
      output += String(chunk);
      const newline = output.indexOf("\n");
      if (newline < 0 || settled) return;
      settled = true;
      try {
        resolve(JSON.parse(output.slice(0, newline)));
      } catch (error) {
        reject(error);
      }
    });
    worker.once("error", reject);
    worker.once("close", (code, signal) => {
      if (!settled) reject(new Error(`worker exited ${code ?? signal} before leasing: ${stderr}`));
    });
  });
  expect(leased).toMatchObject({
    item: { id: "job-1", state: "leased", attempts: 0, leaseExpiresAt: 2_100 },
    leaseId: "lease-before-crash",
  });

  const closed = once(worker, "close");
  expect(worker.kill("SIGKILL")).toBe(true);
  const [code, signal] = await closed;
  expect(code).toBeNull();
  expect(signal).toBe("SIGKILL");

  // Restart while the old lease is still visible: it remains leased and cannot be handed out twice.
  const beforeExpiry = createWorkQueue({ filePath, now: () => 2_000, leaseVisibilityMs: 1_000 });
  expect(beforeExpiry.get("job-1")).toMatchObject({
    state: "leased",
    leaseId: leased.leaseId,
    attempts: 0,
  });
  expect(beforeExpiry.lease("worker-too-early", { now: 2_000 })).toBeUndefined();

  // After visibility expires, a fresh queue instance replays the lease, records one expiry transition, and can resume it.
  const resumed = createWorkQueue({
    filePath,
    now: () => 2_101,
    leaseVisibilityMs: 1_000,
    mintLeaseId: () => "lease-after-restart",
  });
  expect(resumed.expireLeases({ now: 2_101 })).toMatchObject([
    { id: "job-1", state: "queued", attempts: 1 },
  ]);
  expect(() => resumed.complete(leased.leaseId, { now: 2_101 })).toThrow(WorkQueueStaleLeaseError);
  const next = resumed.lease("worker-after-restart", { now: 2_101 });
  expect(next).toMatchObject({
    item: { id: "job-1", state: "leased", attempts: 1 },
    leaseId: "lease-after-restart",
  });
  if (!next) throw new Error("replacement worker did not acquire the job");
  resumed.complete(next.leaseId, { now: 2_101, result: { processed: true } });

  const final = createWorkQueue({ filePath, now: () => 2_102, leaseVisibilityMs: 1_000 });
  expect(final.list()).toMatchObject([
    { id: "job-1", state: "done", attempts: 1, result: { processed: true } },
  ]);
  expect(final.listEvents().map((event) => event.type)).toEqual([
    "enqueued",
    "leased",
    "expired",
    "leased",
    "completed",
  ]);
}, 30_000);
