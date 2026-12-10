// "Share a queue fairly": weighted turns between tenants, per-tenant idempotency keys, retries with a
// backoff, dead letters, a lease that expires when its worker dies, the same order from a SQLite
// event log, and shares that count every lease since the log began.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createWorkQueue } from "@omega/core";
import { main, openQueue, openSqliteQueue, submit, work } from "./share-a-queue-fairly.ts";

function tempDir(t: { after: (fn: () => void) => void }) {
  const dir = mkdtempSync(join(tmpdir(), "omega-docs-hw2-queue-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

const FAIR_ORDER = [
  "acme/A-1", "beta/B-1", "gamma/G-1", "acme/A-2", "beta/B-2", "gamma/G-2 failed, retry in 30 s",
  "acme/A-3", "acme/A-4", "beta/B-3", "gamma/G-3", "acme/A-5", "acme/A-6"
];

test("step 3: tenants take turns by weight, and the failed job comes back after its backoff", async (t) => {
  t.mock.method(console, "log", () => {});
  const { first, later, queue } = await main(join(tempDir(t), "q.jsonl"));
  assert.deepEqual(first, FAIR_ORDER);
  assert.deepEqual(later, ["gamma/G-2"]);
  const g2 = queue.getLiveByIdempotencyKey("G-2", "gamma")!;
  assert.deepEqual([g2.state, g2.attempts], ["done", 1]);
});

test("step 1: without weights, the three tenants alternate one for one", async (t) => {
  let clock = 0;
  const queue = createWorkQueue({ filePath: join(tempDir(t), "q.jsonl"), now: () => clock });
  submit(queue, "acme", ["A-1", "A-2", "A-3"]);
  submit(queue, "beta", ["B-1", "B-2"]);
  submit(queue, "gamma", ["G-1", "G-2"]);
  const served = await work(queue, "w", async () => { clock += 1_000; });
  assert.deepEqual(served, ["acme/A-1", "beta/B-1", "gamma/G-1", "acme/A-2", "beta/B-2", "gamma/G-2", "acme/A-3"]);
});

test("step 1: a queue reopened on its log has the same jobs and states", async (t) => {
  const path = join(tempDir(t), "q.jsonl");
  let clock = 0;
  const queue = openQueue(path, () => clock);
  submit(queue, "acme", ["A-1", "A-2"]);
  await work(queue, "w", async () => { clock += 1_000; });
  const reopened = openQueue(path, () => clock);
  assert.deepEqual(reopened.list(), queue.list());
  assert.deepEqual(reopened.list().map((job) => job.state), ["done", "done"]);
});

test("step 2: a repeated submission is deduped per tenant", (t) => {
  const queue = openQueue(join(tempDir(t), "q.jsonl"), () => 0);
  const [first] = submit(queue, "acme", ["T-1"]);
  const [again] = submit(queue, "acme", ["T-1"]);
  const [other] = submit(queue, "beta", ["T-1"]);
  assert.equal(first!.deduped, false);
  assert.deepEqual([again!.deduped, again!.item.id], [true, first!.item.id]);
  assert.equal(other!.deduped, false, "the same key under another tenant is another job");
  assert.equal(queue.size(), 2);
});

test("step 3: a job that keeps failing is dead-lettered after its attempts run out", async (t) => {
  let clock = 0;
  const queue = openQueue(join(tempDir(t), "q.jsonl"), () => clock);
  submit(queue, "acme", ["A-1"]);
  const attempts: string[][] = [];
  for (let round = 0; round < 5; round += 1) {
    attempts.push(await work(queue, "w", async () => { throw new Error("CRM returned 503"); }));
    clock += 30_000;
  }
  // maxAttempts defaults to 3 retries, so the job runs four times, then waits on the dead list.
  assert.deepEqual(attempts.map((served) => served.length), [1, 1, 1, 1, 0]);
  const [dead] = queue.listDead();
  assert.deepEqual([dead!.idempotencyKey, dead!.attempts, dead!.lastError], ["A-1", 4, "CRM returned 503"]);
});

test("a worker that dies holding a lease: the job is leased again once the lease expires", async (t) => {
  let clock = 0;
  const queue = openQueue(join(tempDir(t), "q.jsonl"), () => clock);
  submit(queue, "acme", ["A-1"]);
  const held = queue.lease("worker-that-dies")!;
  assert.equal(queue.lease("worker-2"), undefined, "held for leaseVisibilityMs");
  clock += 60_001;
  const again = queue.lease("worker-2")!;
  assert.deepEqual([again.item.idempotencyKey, again.item.attempts], ["A-1", 1]);
  assert.throws(() => queue.complete(held.leaseId), { name: "WorkQueueStaleLeaseError" });
});

test("variation: a SQLite event log serves the same order", async (t) => {
  const dir = tempDir(t);
  let clock = Date.parse("2026-09-25T09:00:00.000Z");
  const queue = openSqliteQueue(join(dir, "q.sqlite"), () => clock);
  t.after(() => queue.close?.());
  submit(queue, "acme", ["A-1", "A-2", "A-3", "A-4", "A-5", "A-6"]);
  submit(queue, "beta", ["B-1", "B-2", "B-3"]);
  submit(queue, "gamma", ["G-1", "G-2", "G-3"]);
  let crmDown = true;
  const served = await work(queue, "worker-1", async (job) => {
    clock += 1_000;
    if (job.idempotencyKey === "G-2" && crmDown) throw new Error("CRM returned 503");
  });
  crmDown = false;
  assert.deepEqual(served, FAIR_ORDER);
});

test("shares count every lease since the log began: a new tenant is served first", async (t) => {
  t.mock.method(console, "log", () => {});
  const { queue } = await main(join(tempDir(t), "q.jsonl"));
  submit(queue, "acme", ["A-7", "A-8"]);
  submit(queue, "delta", ["D-1", "D-2", "D-3", "D-4"]);
  const served = await work(queue, "w", async () => {});
  // acme has had 6 leases at weight 2 (a score of 3), so delta, at 0, takes three turns in a row.
  assert.deepEqual(served.slice(0, 4), ["delta/D-1", "delta/D-2", "delta/D-3", "acme/A-7"]);
});
