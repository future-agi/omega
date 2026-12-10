// Keyless test for cookbook 43. Run: node --test examples/cookbook/43-fair-work-queue/index.test.mjs
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import { createWorkQueue } from "@omega/core";
import { tempDir } from "../_shared/fixtures.mjs";
import { JOBS, START, createClock, createHandler, drain, openQueue, runDesk, submitAll } from "./index.mjs";

// The recipe calls no model; this keeps the test keyless even if the shell exported the flag.
delete process.env.OMEGA_LIVE_VERTEX;

const order = (served) => served.map((job) => `${job.tenantId}/${job.key}#${job.attempt}:${job.outcome}`);

const EXPECTED_SERVED = [
  "acme/ticket-101#1:done", // globex already had a turn: the dead worker's lease of incident-900 counts
  "acme/ticket-102#1:done",
  "globex/ticket-201#1:done", // acme 2 turns / weight 2 = globex 1 turn / weight 1: tie, globex served longer ago
  "acme/ticket-103#1:done",
  "acme/ticket-104#1:done",
  "globex/ticket-202#1:queued", // CRM down: requeued with a 10 s backoff
  "initech/ticket-301#1:done", // low priority runs last, while ticket-202 backs off
  "globex/ticket-202#2:dead", // maxAttempts 1 = one retry; the second failure dead-letters it
  "globex/incident-900#2:done" // back once the dead worker's 30 s lease expired
];

let jsonlRun;
const runJsonl = async () => (jsonlRun ??= await runDesk({ store: "jsonl" }));

test("JSONL: the crashed lease survives, then the drain goes priority, weighted-fair, FIFO", async () => {
  const run = await runJsonl();

  // Nine submissions, eight jobs: the retried ticket-101 came back as the existing job.
  assert.equal(run.submitted.length, 9);
  assert.deepEqual(run.submitted.filter((s) => s.deduped).map((s) => s.key), ["ticket-101"]);
  assert.equal(run.submitted[8].id, run.submitted[0].id);

  // worker-1 took the critical incident first and died holding it.
  assert.equal(run.crash.signal, "SIGKILL");
  assert.deepEqual([run.crash.tenantId, run.crash.key], ["globex", "incident-900"]);
  assert.equal(run.crash.leaseExpiresAt, START + 30_000);
  // Reopening the log replayed the lease: still held, no attempt consumed yet.
  assert.equal(run.afterCrash.state, "leased");
  assert.equal(run.afterCrash.leaseId, run.crash.leaseId);
  assert.equal(run.afterCrash.attempts, 0);

  assert.deepEqual(order(run.served), EXPECTED_SERVED);
  // The incident came back 1 ms after its lease expired, with the expiry counted as an attempt.
  assert.equal(run.served.at(-1).at, "09:00:30.001");
  const incident = run.finalState.find((item) => item.idempotencyKey === "incident-900");
  assert.equal(incident.state, "done");
  assert.equal(incident.attempts, 1);
  assert.match(incident.lastError, /lease expired at \d+ \(visibility timeout\)/);

  assert.deepEqual(run.deadLetters, [{ tenantId: "globex", key: "ticket-202", attempts: 2, lastError: "upstream CRM returned 503" }]);
});

test("JSONL: the zombie ack is refused, the redrive is a new job, and a reopen replays the same state", async () => {
  const run = await runJsonl();
  assert.deepEqual(run.zombieAck, { name: "WorkQueueStaleLeaseError", code: "stale_lease" });

  // A dead job releases its key, so the re-submission is a fresh job that now succeeds.
  assert.deepEqual(run.redrive, { deduped: false, newId: true });
  assert.deepEqual(order(run.redriven), ["globex/ticket-202#1:done"]);
  const ticket202 = run.finalState.filter((item) => item.idempotencyKey === "ticket-202").map((item) => item.state);
  assert.deepEqual(ticket202, ["dead", "done"]);

  // Every change is one line in the log; reopening it rebuilds the identical table.
  const lines = readFileSync(join(run.dir, "queue.jsonl"), "utf8").trim().split("\n").map((line) => JSON.parse(line));
  assert.equal(lines.length, run.eventCount);
  assert.deepEqual(lines.map((event) => event.seq), [...lines.keys()]);
  assert.equal(lines.filter((event) => event.type === "enqueued").length, 9); // 8 jobs + the redrive; the dedup wrote nothing
  assert.deepEqual(run.replay, { events: run.eventCount, sameState: true });
});

test("SQLite: the same scenario gives the same order and the same replay", async () => {
  const run = await runDesk({ store: "sqlite" });
  const jsonl = await runJsonl();
  assert.ok(existsSync(join(run.dir, "queue.sqlite")));
  assert.ok(!existsSync(join(run.dir, "queue.jsonl")));
  assert.deepEqual(order(run.served), EXPECTED_SERVED);
  assert.deepEqual(order(run.redriven), order(jsonl.redriven));
  assert.deepEqual(run.zombieAck, jsonl.zombieAck);
  assert.deepEqual(run.replay, { events: jsonl.eventCount, sameState: true });
});

test("the weight is what gives acme two turns per globex turn", () => {
  const jobs = ["acme", "globex"].flatMap((tenantId) =>
    [1, 2, 3, 4].map((n) => ({ tenantId, idempotencyKey: `${tenantId[0]}${n}`, kind: "triage", payload: {} }))
  );
  const drainWith = (tenantWeights) => {
    const clock = createClock();
    const queue = openQueue({ dir: tempDir("omega-cookbook-43-weights-"), clock, tenantWeights });
    submitAll(queue, jobs);
    return drain(queue, { workerId: "w", clock, handler: createHandler({ crmUp: true }) }).map((job) => job.key).join(" ");
  };
  // With weight 2, acme gets four of the first six turns.
  assert.equal(drainWith({ acme: 2 }), "a1 g1 a2 g2 a3 a4 g3 g4");
  // Equal weights alternate.
  assert.equal(drainWith({}), "a1 g1 a2 g2 a3 g3 a4 g4");
});

test("dedup is per tenant: done keeps the key, dead releases it", () => {
  const queue = createWorkQueue({ now: () => START });
  const job = { idempotencyKey: "report-7", kind: "report", payload: { n: 1 } };
  const a = queue.enqueue({ ...job, tenantId: "acme" });
  const aAgain = queue.enqueue({ ...job, tenantId: "acme", payload: { n: 999 } });
  const b = queue.enqueue({ ...job, tenantId: "globex" });
  assert.equal(aAgain.deduped, true);
  assert.deepEqual(aAgain.item.payload, { n: 1 }); // the duplicate's payload is ignored
  assert.equal(b.deduped, false);
  assert.notEqual(b.item.id, a.item.id);

  queue.complete(queue.lease("w", { tenantId: "acme" }).leaseId);
  assert.equal(queue.enqueue({ ...job, tenantId: "acme" }).deduped, true); // done still dedups

  const flakyQueue = createWorkQueue({ now: () => START });
  const once = flakyQueue.enqueue({ idempotencyKey: "flaky", kind: "report", payload: {}, maxAttempts: 1 });
  flakyQueue.fail(flakyQueue.lease("w").leaseId, "boom");
  flakyQueue.fail(flakyQueue.lease("w").leaseId, "boom");
  assert.equal(flakyQueue.get(once.item.id).state, "dead");
  const again = flakyQueue.enqueue({ idempotencyKey: "flaky", kind: "report", payload: {} });
  assert.equal(again.deduped, false); // dead released the key: a new job with a new id
  assert.notEqual(again.item.id, once.item.id);
  assert.equal(again.item.attempts, 0);
});

test("maxAttempts is a retry budget: maxAttempts 1 means two leases before the dead-letter list", () => {
  const queue = createWorkQueue({ now: () => START });
  queue.enqueue({ idempotencyKey: "p", kind: "k", payload: {}, maxAttempts: 1 });
  const states = [];
  for (let lease = queue.lease("w"); lease !== undefined; lease = queue.lease("w")) {
    states.push(queue.fail(lease.leaseId, "boom").state);
  }
  assert.deepEqual(states, ["queued", "dead"]);
  assert.equal(queue.listDead().length, 1);
});

test("lease errors are typed: unknown, stale and expired leases settle nothing", () => {
  const clock = createClock();
  const queue = createWorkQueue({ now: clock.now, leaseVisibilityMs: 30_000 });
  queue.enqueue({ idempotencyKey: "a", kind: "k", payload: {} });
  queue.enqueue({ idempotencyKey: "b", kind: "k", payload: {} });
  const codeOf = (fn) => {
    try {
      fn();
    } catch (error) {
      return `${error.name}:${error.code}`;
    }
    return "no error";
  };

  assert.equal(codeOf(() => queue.complete("lease-made-up")), "WorkQueueUnknownLeaseError:unknown_lease");
  const first = queue.lease("w");
  queue.complete(first.leaseId);
  assert.equal(codeOf(() => queue.complete(first.leaseId)), "WorkQueueStaleLeaseError:stale_lease");

  const second = queue.lease("w");
  clock.advance(30_001);
  assert.equal(codeOf(() => queue.complete(second.leaseId)), "WorkQueueLeaseExpiredError:lease_expired");
  assert.equal(queue.get(second.item.id).state, "leased"); // the refused ack changed nothing; the sweep owns it
  assert.equal(queue.expireLeases()[0].state, "queued");
});

test("two queue objects on one JSONL log share it: each sees the other's jobs and the same key dedupes", () => {
  const dir = tempDir("omega-cookbook-43-two-");
  const clock = createClock();
  const one = openQueue({ dir, clock });
  const two = openQueue({ dir, clock });
  one.enqueue(JOBS[0]);
  assert.equal(two.size(), 1); // every read catches up with the log
  assert.equal(two.enqueue(JOBS[0]).deduped, true); // every write runs under <file>.lock after catching up
  const reopened = openQueue({ dir, clock });
  assert.equal(reopened.list({ state: "queued" }).length, 1);
});

test("two queue objects on one SQLite log: a write catches up and dedupes, a read catches up on refresh()", () => {
  const dir = tempDir("omega-cookbook-43-two-sqlite-");
  const clock = createClock();
  const one = openQueue({ dir, store: "sqlite", clock });
  const two = openQueue({ dir, store: "sqlite", clock });
  one.enqueue(JOBS[0]);
  assert.equal(two.size(), 0); // a read shows what this object has seen
  assert.equal(two.enqueue(JOBS[0]).deduped, true); // the write replays the other writer's events first
  const three = openQueue({ dir, store: "sqlite", clock });
  one.enqueue(JOBS[1]);
  assert.equal(three.size(), 1);
  three.refresh();
  assert.equal(three.size(), 2);
  for (const queue of [one, two, three]) queue.close?.();
});

test("node examples/cookbook/43-fair-work-queue/index.mjs prints the drain, the dead letter and the replay", () => {
  const env = { ...process.env };
  delete env.OMEGA_LIVE_VERTEX;
  const run = spawnSync(process.execPath, [fileURLToPath(new URL("./index.mjs", import.meta.url))], { env, encoding: "utf8" });
  assert.equal(run.status, 0, run.stderr);
  assert.match(run.stdout, /^submitted: 9 submissions, 8 jobs \(deduped: acme\/ticket-101\)$/m);
  assert.match(run.stdout, /^crash: worker-1 leased globex\/incident-900 and was killed \(SIGKILL\)$/m);
  assert.match(run.stdout, /^ {2}09:00:30\.001 {2}globex\/incident-900 {2}attempt 2 -> done$/m);
  assert.match(run.stdout, /^dead letter: globex\/ticket-202 after 2 attempts \(upstream CRM returned 503\)$/m);
  assert.match(run.stdout, /^zombie ack from worker-1: WorkQueueStaleLeaseError \(stale_lease\)$/m);
  assert.match(run.stdout, /^replay: 31 of 31 events, same state=true$/m);
});
