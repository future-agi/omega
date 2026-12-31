#!/usr/bin/env node
/**
 * Flat-memory proof for the durable work queue.
 *
 * Settles a long run of items through the real queue on a real store, with a checkpoint every few thousand settled
 * items as the swarm hub does, and samples memory after a forced garbage collection. A second process runs the same
 * workload without checkpoints: its memory must grow, which shows that the measurement can see a leak.
 *
 * Every settlement is counted twice: by the driver, and from the `completed` rows read back out of the store before
 * each checkpoint drops them. An item settled zero times is lost and one settled twice is a duplicate.
 *
 * Usage (after `pnpm --filter "@omega/core..." build`):
 *   node bench/swarm-multihost/queue-1m-flat-memory.mjs --report /tmp/queue-1m.json
 *   node bench/swarm-multihost/queue-1m-flat-memory.mjs --postgres-url postgres://user:password@127.0.0.1:5432/postgres
 */

import { execFileSync, spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { cpus, loadavg, tmpdir, totalmem } from "node:os";
import { dirname, join, resolve } from "node:path";
import { performance } from "node:perf_hooks";
import { DatabaseSync } from "node:sqlite";
import { setImmediate as nextTurn } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { setFlagsFromString } from "node:v8";
import { runInNewContext } from "node:vm";
import {
  createWorkQueue,
  createWorkQueuePostgresEventStore,
  createWorkQueueSqliteEventStore,
} from "../../packages/core/dist/harness-os/process-queue/index.js";

const WAVE = 100;
const TENANTS = 8;
const VISIBILITY_MS = 30_000;
const MB = 1024 * 1024;

/**
 * The limits: retained heap per settled item, peak RSS late against early, and the control. The heap's peak before a
 * collection is reported but has no limit: it holds garbage, and how much depends on when a busy machine collects it.
 */
const GATES = Object.freeze({
  heapBytesPerItem: 1,
  latePeakRssRatio: 1.15,
  controlHeapBytesPerItem: 800,
});

const round = (value, digits = 2) => Number(value.toFixed(digits));
const itemKey = (index) => `item-${index}`;

function forcedGc() {
  setFlagsFromString("--expose-gc");
  return runInNewContext("gc");
}

/** Open the store under test, with a reader that sees only what the store has committed. */
function openBackend({ dir, postgresUrl, table }) {
  if (postgresUrl !== undefined) {
    const psql = (sql) =>
      execFileSync(
        "psql",
        ["--no-psqlrc", "-v", "ON_ERROR_STOP=1", "-At", "-d", postgresUrl, "-c", sql],
        { encoding: "utf8", maxBuffer: 512 * MB },
      ).trim();
    return {
      open: () => createWorkQueuePostgresEventStore({ connectionString: postgresUrl, table }),
      completedKeys: () =>
        psql(`SELECT idempotency_key FROM "${table}" WHERE event_type = 'completed'`)
          .split("\n")
          .filter(Boolean),
      rows: () => Number(psql(`SELECT count(*) FROM "${table}"`)),
      bytes: () => Number(psql(`SELECT pg_total_relation_size('"${table}"')`)),
      close: () => psql(`DROP TABLE IF EXISTS "${table}"`),
    };
  }
  const databasePath = join(dir, `${table}.sqlite`);
  let reader;
  const read = (sql) =>
    (reader ??= new DatabaseSync(databasePath, { readOnly: true })).prepare(sql);
  return {
    open: () => createWorkQueueSqliteEventStore({ databasePath }),
    *completedKeys() {
      const rows = read(
        "SELECT idempotency_key AS key FROM omega_work_queue_events WHERE event_type = 'completed'",
      );
      for (const row of rows.iterate()) yield row.key;
    },
    rows: () => read("SELECT count(*) AS n FROM omega_work_queue_events").get().n,
    bytes: () =>
      ["", "-wal"].reduce(
        (sum, suffix) =>
          sum + (statSync(databasePath + suffix, { throwIfNoEntry: false })?.size ?? 0),
        0,
      ),
    close: () => reader?.close(),
  };
}

/** How many items were settled once, never, or more than once. */
function tally(counts) {
  let settled = 0;
  let lost = 0;
  let duplicates = 0;
  for (const count of counts) {
    settled += count;
    if (count === 0) lost += 1;
    else if (count > 1) duplicates += count - 1;
  }
  return { settled, lost, duplicates };
}

/** Settle `items` items and return the memory samples and both ledgers. */
async function runWorkload({ items, checkpointEvery, sampleEvery, ...where }) {
  const gc = forcedGc();
  const backend = openBackend(where);
  const queue = createWorkQueue({
    eventStore: backend.open(),
    leaseVisibilityMs: VISIBILITY_MS,
    shardEpoch: "flat-memory",
  });
  const driverCounts = new Uint8Array(items);
  const storedCounts = new Uint8Array(items);
  const counters = {
    checkpoints: 0,
    deduplicated: 0,
    retried: 0,
    expiredInBatches: 0,
    staleSettlementsRefused: 0,
    maxLiveItemsInCheckpoint: 0,
  };
  const samples = [];
  const startedAt = performance.now();
  let now = 1_000;
  let settled = 0;
  let peak = { heapUsed: 0, rss: 0 };

  const readStoredCompletions = () => {
    for (const key of backend.completedKeys()) storedCounts[Number(key.slice("item-".length))] += 1;
  };
  const observePeak = () => {
    const { heapUsed, rss } = process.memoryUsage();
    peak = { heapUsed: Math.max(peak.heapUsed, heapUsed), rss: Math.max(peak.rss, rss) };
  };
  const checkpoint = () => {
    readStoredCompletions();
    now += 1;
    const live = queue.checkpoint({ now }).items;
    if (live.some((item) => item.state !== "queued" && item.state !== "leased"))
      throw new Error("A checkpoint kept a settled item.");
    counters.checkpoints += 1;
    counters.maxLiveItemsInCheckpoint = Math.max(counters.maxLiveItemsInCheckpoint, live.length);
  };
  const sample = () => {
    gc();
    const { heapUsed, rss, external } = process.memoryUsage();
    samples.push({
      settled,
      heapUsedMb: round(heapUsed / MB),
      rssMb: round(rss / MB),
      externalMb: round(external / MB),
      peakHeapMbSinceLastSample: round(peak.heapUsed / MB),
      peakRssMbSinceLastSample: round(peak.rss / MB),
      itemsInMemory: queue.size(),
      eventsInMemory: queue.listEvents().length,
      storeRows: backend.rows(),
      storeMb: round(backend.bytes() / MB),
      elapsedSeconds: round((performance.now() - startedAt) / 1_000, 1),
    });
    peak = { heapUsed: 0, rss: 0 };
  };
  const leaseNext = (worker) => {
    now += 1;
    const leased = queue.lease(worker, { now });
    if (leased === undefined) throw new Error(`No item to lease after ${settled} settled.`);
    return leased;
  };
  const settle = (leased) => {
    now += 1;
    queue.complete(leased.leaseId, { now, result: { digest: leased.item.idempotencyKey } });
    driverCounts[leased.item.payload.index] += 1;
    settled += 1;
    if (settled % WAVE === WAVE / 2) observePeak();
    if (checkpointEvery > 0 && settled % checkpointEvery === 0) {
      observePeak();
      checkpoint();
    }
    if (settled % sampleEvery === 0) sample();
  };
  /** A worker takes the whole wave and disappears: one sweep returns it in one batched append. */
  const abandonWave = (count) => {
    const abandoned = Array.from({ length: count }, () => leaseNext("vanishing-worker"));
    now += VISIBILITY_MS + 1;
    counters.expiredInBatches += queue.expireLeases({ now }).length;
    for (const { leaseId } of abandoned) {
      try {
        queue.complete(leaseId, { now });
      } catch (error) {
        if (error.code !== "stale_lease") throw error;
        counters.staleSettlementsRefused += 1;
      }
    }
  };

  // A wave starts half a wave early, so every checkpoint also carries live items.
  let enqueued = 0;
  const enqueueUpTo = (end) => {
    for (; enqueued < Math.min(end, items); enqueued += 1) {
      now += 1;
      const input = {
        idempotencyKey: itemKey(enqueued),
        kind: "member",
        tenantId: `swarm-${enqueued % TENANTS}`,
        payload: { index: enqueued, prompt: `member ${enqueued} of a long swarm` },
      };
      queue.enqueue(input, { now });
      if (enqueued % 10 === 0 && queue.enqueue(input, { now }).deduped) counters.deduplicated += 1;
    }
  };
  enqueueUpTo(WAVE / 2);
  for (let wave = 0; settled < items; wave += 1) {
    enqueueUpTo(enqueued + WAVE);
    if (wave % 100 === 0) abandonWave(queue.list({ state: "queued" }).length);
    const goal = Math.min(items, settled + WAVE);
    while (settled < goal) {
      const leased = leaseNext(`worker-${settled % 16}`);
      if (leased.item.payload.index % 50 === 0 && leased.item.lastError !== "transient") {
        now += 1;
        queue.fail(leased.leaseId, "transient", { now });
        counters.retried += 1;
      } else settle(leased);
    }
    // A server turns its event loop between requests; the Postgres bridge frees its message ports only then.
    await nextTurn();
  }

  // A checkpoint already read, and dropped, the completions up to it; without checkpoints they are all still stored.
  if (checkpointEvery === 0 || items % checkpointEvery !== 0) readStoredCompletions();
  const liveAtEnd = queue.list({ state: "queued" }).length + queue.list({ state: "leased" }).length;
  queue.close();
  const reopenedAt = performance.now();
  const reopened = createWorkQueue({ eventStore: backend.open() });
  const restart = {
    milliseconds: round(performance.now() - reopenedAt),
    items: reopened.size(),
    events: reopened.listEvents().length,
  };
  reopened.close();
  backend.close();
  return {
    items,
    checkpointEvery,
    seconds: round((performance.now() - startedAt) / 1_000, 1),
    itemsPerSecond: Math.round(items / ((performance.now() - startedAt) / 1_000)),
    driverLedger: tally(driverCounts),
    storeLedger: tally(storedCounts),
    liveAtEnd,
    counters,
    processPeakRssMb: round(process.resourceUsage().maxRSS / 1_024),
    restart,
    samples,
  };
}

/** Least-squares growth of the heap after garbage collection, in bytes per settled item. */
function heapBytesPerItem(samples) {
  const meanX = samples.reduce((sum, s) => sum + s.settled, 0) / samples.length;
  const meanY = samples.reduce((sum, s) => sum + s.heapUsedMb * MB, 0) / samples.length;
  let covariance = 0;
  let variance = 0;
  for (const s of samples) {
    covariance += (s.settled - meanX) * (s.heapUsedMb * MB - meanY);
    variance += (s.settled - meanX) ** 2;
  }
  return round(covariance / variance);
}

/** The highest value of `field` in the second half of the samples over the highest in the first half. */
function lateOverEarly(samples, field) {
  const half = Math.floor(samples.length / 2);
  const highest = (part) => Math.max(...part.map((s) => s[field]));
  return round(highest(samples.slice(half)) / highest(samples.slice(0, half)), 3);
}

function evaluate(proof, control) {
  const measured = {
    heapBytesPerItem: heapBytesPerItem(proof.samples),
    controlHeapBytesPerItem: heapBytesPerItem(control.samples),
    latePeakHeapRatio: lateOverEarly(proof.samples, "peakHeapMbSinceLastSample"),
    latePeakRssRatio: lateOverEarly(proof.samples, "peakRssMbSinceLastSample"),
  };
  const exactlyOnce = ({ settled, lost, duplicates }, items) =>
    settled === items && lost === 0 && duplicates === 0;
  const checks = {
    settledExactlyOnceByDriver: exactlyOnce(proof.driverLedger, proof.items),
    settledExactlyOnceInStore: exactlyOnce(proof.storeLedger, proof.items),
    nothingLeftLive: proof.liveAtEnd === 0 && proof.restart.items === 0,
    heapIsFlat: measured.heapBytesPerItem <= GATES.heapBytesPerItem,
    peakRssIsFlat: measured.latePeakRssRatio <= GATES.latePeakRssRatio,
    controlGrows: measured.controlHeapBytesPerItem >= GATES.controlHeapBytesPerItem,
  };
  return { passed: Object.values(checks).every(Boolean), checks, measured, gates: GATES };
}

/** Run one workload in its own process, so neither run's memory is in the other's samples. */
function runInOwnProcess(workload) {
  const output = join(workload.dir, `${workload.table}.json`);
  const child = spawn(process.execPath, [fileURLToPath(import.meta.url)], {
    env: { ...process.env, QUEUE_WORKLOAD: JSON.stringify({ ...workload, output }) },
    stdio: ["ignore", "inherit", "inherit", "ipc"],
  });
  return new Promise((done, failed) => {
    child.on("error", failed);
    child.on("close", (code) =>
      code === 0
        ? done(JSON.parse(readFileSync(output, "utf8")))
        : failed(new Error(`The ${workload.table} run ended with ${code}.`)),
    );
  });
}

function positiveInteger(value, name) {
  const number = Number(value);
  if (!Number.isSafeInteger(number) || number < 1)
    throw new Error(`--${name} must be a positive integer.`);
  return number;
}

async function main() {
  const { values } = parseArgs({
    options: {
      items: { type: "string", default: "1000000" },
      "checkpoint-every": { type: "string", default: "1000" },
      "control-items": { type: "string", default: "50000" },
      "postgres-url": { type: "string" },
      dir: { type: "string", default: tmpdir() },
      report: { type: "string", default: ".omega/bench/swarm-multihost/queue-1m-flat-memory.json" },
    },
  });
  const items = positiveInteger(values.items, "items");
  const controlItems = positiveInteger(values["control-items"], "control-items");
  const dir = mkdtempSync(join(resolve(values.dir), "queue-flat-memory-"));
  const postgresUrl = values["postgres-url"];
  const startedAt = new Date().toISOString();
  try {
    const run = (name, count, checkpointEvery) =>
      runInOwnProcess({
        dir,
        postgresUrl,
        table: `queue_flat_${name}_${process.pid}`,
        items: count,
        checkpointEvery,
        sampleEvery: Math.max(1, Math.floor(count / 10)),
      });
    const [proof, control] = await Promise.all([
      run("proof", items, positiveInteger(values["checkpoint-every"], "checkpoint-every")),
      run("control", controlItems, 0),
    ]);
    const verdict = evaluate(proof, control);
    const report = {
      schema: "omega-queue-flat-memory/v1",
      startedAt,
      finishedAt: new Date().toISOString(),
      store: postgresUrl === undefined ? "sqlite" : "postgres",
      directory: postgresUrl === undefined ? resolve(values.dir) : null,
      environment: {
        commit: execFileSync("git", ["rev-parse", "HEAD"], {
          cwd: dirname(fileURLToPath(import.meta.url)),
          encoding: "utf8",
        }).trim(),
        node: process.version,
        platform: `${process.platform}-${process.arch}`,
        cpus: cpus().length,
        totalMemoryMb: Math.round(totalmem() / MB),
        loadAverage: loadavg().map((value) => round(value)),
      },
      verdict,
      proof,
      control,
    };
    const reportPath = resolve(values.report);
    mkdirSync(dirname(reportPath), { recursive: true });
    writeFileSync(reportPath, `${JSON.stringify(report, null, 2)}\n`);
    process.stdout.write(`${JSON.stringify(verdict, null, 2)}\nReport: ${reportPath}\n`);
    if (!verdict.passed) process.exitCode = 1;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

if (process.env.QUEUE_WORKLOAD === undefined) await main();
else {
  // End with the parent: a killed run must not leave its workload behind.
  process.once("disconnect", () => process.exit(1));
  process.channel?.unref();
  const { output, ...workload } = JSON.parse(process.env.QUEUE_WORKLOAD);
  writeFileSync(output, JSON.stringify(await runWorkload(workload)));
}
