/**
 * Cookbook 43: a fair work queue for agent jobs, with leases, retries, a dead-letter list and crash recovery.
 *
 * Three tenants submit support jobs to one durable queue. A worker process leases the critical incident
 * and is killed with SIGKILL while it holds the lease. A second worker reopens the queue from its event
 * log and drains it: priority first, then weighted fairness between tenants, then first-in first-out.
 * One job keeps failing, retries once after a backoff and lands on the dead-letter list. The crashed
 * worker's job comes back when its lease times out. A zombie ack from the dead worker is refused. The
 * dead job is re-submitted once its cause is fixed. Reopening the log again rebuilds the same state.
 *
 * No model is called: the job handler is a plain function, which is where you would call runAgent.
 * Time is a simulated clock, so the run is instant and the same every time.
 *
 *     node examples/cookbook/43-fair-work-queue/index.mjs            # JSONL event log
 *     node examples/cookbook/43-fair-work-queue/index.mjs --sqlite   # SQLite event store
 */
import { spawn } from "node:child_process";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { createWorkQueue, createWorkQueueSqliteEventStore } from "@omega/core";
import { isMain, tempDir } from "../_shared/fixtures.mjs";

export const START = Date.parse("2026-09-24T09:00:00.000Z");

/** A simulated clock. The queue reads time only through `now`, so leases and backoff follow it. */
export function createClock(start = START) {
  let t = start;
  return { now: () => t, advance: (ms) => (t += ms), set: (ms) => (t = ms) };
}

// 1. Open the queue. Every change is appended to the event log (a JSONL file, or SQLite) before the
//    in-memory table changes, and opening the queue replays that log. acme pays for a double share.
export const TENANT_WEIGHTS = { acme: 2 };

export function openQueue({ dir, store = "jsonl", clock, tenantWeights = TENANT_WEIGHTS }) {
  const log =
    store === "sqlite"
      ? { eventStore: createWorkQueueSqliteEventStore({ databasePath: join(dir, "queue.sqlite") }) }
      : { filePath: join(dir, "queue.jsonl") };
  return createWorkQueue({ ...log, now: clock.now, leaseVisibilityMs: 30_000, tenantWeights });
}

// 2. Submit. The idempotency key is the submitter's name for the effect, scoped to its tenant, so a
//    retried submission returns the existing job instead of queueing a second one.
export const JOBS = [
  { tenantId: "acme", idempotencyKey: "ticket-101", kind: "triage", payload: { subject: "Login page is slow" } },
  { tenantId: "acme", idempotencyKey: "ticket-102", kind: "triage", payload: { subject: "Invoice PDF is blank" } },
  { tenantId: "acme", idempotencyKey: "ticket-103", kind: "triage", payload: { subject: "Add a second admin" } },
  { tenantId: "acme", idempotencyKey: "ticket-104", kind: "triage", payload: { subject: "Export fails on Safari" } },
  { tenantId: "globex", idempotencyKey: "ticket-201", kind: "triage", payload: { subject: "Password reset email late" } },
  { tenantId: "globex", idempotencyKey: "ticket-202", kind: "triage", payload: { subject: "Sync CRM contacts", needsCrm: true }, maxAttempts: 1 },
  { tenantId: "initech", idempotencyKey: "ticket-301", kind: "triage", payload: { subject: "Feature idea: dark mode" }, priority: "low" },
  { tenantId: "globex", idempotencyKey: "incident-900", kind: "incident", payload: { subject: "Checkout is down" }, priority: "critical" }
];

export function submitAll(queue, jobs = JOBS) {
  return jobs.map((job) => {
    const { item, deduped } = queue.enqueue(job);
    return { tenantId: item.tenantId, key: item.idempotencyKey, id: item.id, deduped };
  });
}

// 3. The job handler is the effect. A real worker would run an agent here (runAgent) and return its answer.
//    Jobs that need the CRM fail while the CRM is down.
export function createHandler({ crmUp }) {
  return (item) => {
    if (item.payload.needsCrm && !crmUp) throw new Error("upstream CRM returned 503");
    return `${item.kind} ${item.idempotencyKey} handled for ${item.tenantId}`;
  };
}

//    The worker loop: lease, run, then complete or fail. `fail` requeues the job with a backoff until
//    its retries run out, then dead-letters it. When nothing is leasable, a real worker sleeps and
//    polls; this one moves the simulated clock to the next moment something becomes leasable.
export function drain(queue, { workerId, clock, handler, stepMs = 1_000, retryInMs = 10_000 }) {
  const served = [];
  for (;;) {
    const lease = queue.lease(workerId);
    if (lease === undefined) {
      const wakeAt = nextWakeAt(queue, clock.now());
      if (wakeAt === undefined) return served;
      clock.set(wakeAt);
      continue;
    }
    const { item, leaseId } = lease;
    const leasedAt = clock.now();
    clock.advance(stepMs); // the job takes one simulated second
    let outcome;
    try {
      handler(item);
      outcome = queue.complete(leaseId).state; // "done"
    } catch (error) {
      outcome = queue.fail(leaseId, error.message, { retryInMs }).state; // "queued" (will retry) or "dead"
    }
    served.push({ at: clockTime(leasedAt), tenantId: item.tenantId, key: item.idempotencyKey, attempt: item.attempts + 1, outcome });
  }
}

/** "09:00:30.001": the simulated time of day, to the millisecond. */
export const clockTime = (ms) => new Date(ms).toISOString().slice(11, 23);

/** The earliest future time a queued job's backoff ends or a held lease expires. */
export function nextWakeAt(queue, now) {
  const times = [
    ...queue.list({ state: "queued" }).map((item) => item.notBefore),
    ...queue.list({ state: "leased" }).map((item) => item.leaseExpiresAt + 1)
  ].filter((at) => at !== undefined && at > now);
  return times.length > 0 ? Math.min(...times) : undefined;
}

// 4. A worker in another process leases the next job and is killed with SIGKILL while holding it.
//    worker.mjs prints the lease once it is on disk, then hangs until the kill.
export async function crashWorker({ dir, store, at }) {
  const worker = fileURLToPath(new URL("./worker.mjs", import.meta.url));
  const child = spawn(process.execPath, [worker, dir, store, String(at)], { stdio: ["ignore", "pipe", "inherit"] });
  const exited = new Promise((resolve) => child.once("exit", (code, signal) => resolve({ code, signal })));
  const leased = await new Promise((resolve, reject) => {
    let out = "";
    child.stdout.on("data", (chunk) => {
      out += chunk;
      if (out.includes("\n")) resolve(JSON.parse(out.split("\n")[0]));
    });
    exited.then(({ code, signal }) => reject(new Error(`worker.mjs exited (${code ?? signal}) before leasing: ${out}`)));
  });
  child.kill("SIGKILL");
  return { ...leased, signal: (await exited).signal };
}

// 5. The whole desk: submit, crash a worker, reopen the log, drain, refuse the zombie ack, redrive the
//    dead-letter once the CRM is back, then reopen once more and compare.
export async function runDesk({ store = "jsonl", dir = tempDir("omega-cookbook-43-"), tenantWeights = TENANT_WEIGHTS } = {}) {
  const clock = createClock();
  const first = openQueue({ dir, store, clock, tenantWeights });
  const submitted = submitAll(first, [...JOBS, JOBS[0]]); // acme's client retries ticket-101
  first.close();

  const crash = await crashWorker({ dir, store, at: clock.now() });

  const queue = openQueue({ dir, store, clock, tenantWeights });
  const afterCrash = queue.getLiveByIdempotencyKey(crash.key, crash.tenantId);
  const served = drain(queue, { workerId: "worker-2", clock, handler: createHandler({ crmUp: false }) });
  const deadLetters = queue.listDead().map((item) => ({ tenantId: item.tenantId, key: item.idempotencyKey, attempts: item.attempts, lastError: item.lastError }));

  let zombieAck;
  try {
    queue.complete(crash.leaseId);
  } catch (error) {
    zombieAck = { name: error.name, code: error.code };
  }

  const dead = queue.listDead()[0];
  const redrive = queue.enqueue({ tenantId: dead.tenantId, idempotencyKey: dead.idempotencyKey, kind: dead.kind, payload: dead.payload });
  const redriven = drain(queue, { workerId: "worker-2", clock, handler: createHandler({ crmUp: true }) });

  const finalState = queue.list();
  const eventCount = queue.listEvents().length;
  queue.close();
  const reopened = openQueue({ dir, store, clock, tenantWeights });
  const replay = { events: reopened.listEvents().length, sameState: JSON.stringify(reopened.list()) === JSON.stringify(finalState) };
  reopened.close();

  return { dir, submitted, crash, afterCrash, served, deadLetters, zombieAck, redrive: { deduped: redrive.deduped, newId: redrive.item.id !== dead.id }, redriven, finalState, eventCount, replay };
}

if (isMain(import.meta.url)) {
  const store = process.argv.includes("--sqlite") ? "sqlite" : "jsonl";
  const run = await runDesk({ store });
  const dupes = run.submitted.filter((entry) => entry.deduped).map((entry) => `${entry.tenantId}/${entry.key}`);
  console.log(`store: ${store}`);
  console.log(`submitted: ${run.submitted.length} submissions, ${run.submitted.length - dupes.length} jobs (deduped: ${dupes.join(", ")})`);
  console.log(`crash: worker-1 leased ${run.crash.tenantId}/${run.crash.key} and was killed (${run.crash.signal})`);
  console.log(`reopened: ${run.crash.key} is ${run.afterCrash.state}, attempts=${run.afterCrash.attempts}`);
  for (const job of [...run.served, ...run.redriven]) {
    console.log(`  ${job.at}  ${`${job.tenantId}/${job.key}`.padEnd(20)} attempt ${job.attempt} -> ${job.outcome}`);
  }
  for (const dead of run.deadLetters) console.log(`dead letter: ${dead.tenantId}/${dead.key} after ${dead.attempts} attempts (${dead.lastError})`);
  console.log(`zombie ack from worker-1: ${run.zombieAck.name} (${run.zombieAck.code})`);
  console.log(`redrive: deduped=${run.redrive.deduped}, new item=${run.redrive.newId}`);
  console.log(`replay: ${run.replay.events} of ${run.eventCount} events, same state=${run.replay.sameState}`);
}
