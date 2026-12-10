// The code behind "Scale out workers": several worker processes drain one SQLite run store, fenced
// by a lease store they share, and one of them recovers runs whose worker died. Each `### Step` on
// the page includes one range of this file, in page order.
import { DatabaseSync } from "node:sqlite";
import { setTimeout as sleep } from "node:timers/promises";
import {
  DurableRunController,
  DurableRunWorker,
  SqliteDurableRunStore,
  createOmega,
  type DurableRunLease,
  type DurableRunLeaseStore
} from "@omega/core";

// Step 1: a lease store every worker reaches: one row per claimed run.
export class SqliteLeaseStore implements DurableRunLeaseStore {
  private readonly db: DatabaseSync;
  private writing = Promise.resolve();

  constructor(path: string) {
    this.db = new DatabaseSync(path, { timeout: 0 });
    this.db.exec("PRAGMA journal_mode = WAL"); // reads never block a lease write, nor it them
    this.db.exec("CREATE TABLE IF NOT EXISTS run_leases (run_id TEXT PRIMARY KEY, lease TEXT)");
  }

  async writeLease(lease: DurableRunLease): Promise<void> {
    await this.transaction(async () => { this.db
      .prepare("INSERT OR REPLACE INTO run_leases (run_id, lease) VALUES (?, ?)")
      .run(lease.runId, JSON.stringify(lease)); });
  }

  async readLease(runId: string): Promise<DurableRunLease | undefined> {
    const row = this.db.prepare("SELECT lease FROM run_leases WHERE run_id = ?").get(runId);
    return row ? (JSON.parse(String(row.lease)) as DurableRunLease) : undefined;
  }

  async releaseLease(runId: string): Promise<void> {
    await this.transaction(async () => { this.db.prepare("DELETE FROM run_leases WHERE run_id = ?").run(runId); });
  }

  async withLease<T>(
    runId: string, fenceToken: string, action: () => Promise<T>,
    update: { expiresAt?: string; release?: boolean } = {}
  ): Promise<T | undefined> {
    return this.transaction(async () => {
      const lease = await this.readLease(runId);
      if (lease?.fenceToken !== fenceToken) return undefined;
      const result = await action();
      if (update.release) this.db.prepare("DELETE FROM run_leases WHERE run_id = ?").run(runId);
      else if (update.expiresAt !== undefined) {
        this.db.prepare("UPDATE run_leases SET lease = ? WHERE run_id = ?")
          .run(JSON.stringify({ ...lease, expiresAt: update.expiresAt }), runId);
      }
      return result;
    });
  }

  private async transaction<T>(action: () => Promise<T>): Promise<T> {
    const previous = this.writing;
    let unlock!: () => void;
    this.writing = new Promise<void>((resolve) => { unlock = resolve; });
    await previous;
    try {
      // Await contention without blocking the event loop: another connection may hold its
      // transaction while awaiting a run-store write. All worker processes use this guard.
      const deadline = Date.now() + 5_000;
      for (;;) {
        try { this.db.exec("BEGIN IMMEDIATE"); break; }
        catch (error) {
          if (!(error instanceof Error) || !error.message.includes("database is locked") || Date.now() >= deadline) throw error;
          await sleep(10);
        }
      }
      try {
        const result = await action();
        this.db.exec("COMMIT");
        return result;
      } catch (error) {
        this.db.exec("ROLLBACK");
        throw error;
      }
    } finally {
      unlock();
    }
  }

  close(): void {
    this.db.close();
  }
}

// Step 2: every worker process opens the same run store and lease store.
export async function openController(dir: string) {
  const store = await SqliteDurableRunStore.open(`${dir}/runs.sqlite`); // (1)
  const leaseStore = new SqliteLeaseStore(`${dir}/leases.sqlite`);
  const controller = new DurableRunController({
    runtime: createOmega().runtime, // (2)
    store,
    leaseStore,
    leaseTtlMs: 10 * 60_000 // (3)
  });
  const close = () => {
    store.close();
    leaseStore.close();
  };
  return { controller, close };
}

// Step 3: start a worker in each process, and give one of them stale recovery.
export async function startWorker(dir: string, workerId: string, recoverStaleAfterMs?: number) {
  const { controller, close } = await openController(dir);
  const worker = new DurableRunWorker({
    controller,
    workerId, // (1)
    ...(recoverStaleAfterMs !== undefined ? { recoverStaleAfterMs } : {}) // (2)
  });
  try {
    return await worker.run();
  } finally {
    close();
  }
}

export const report = {
  id: "report",
  name: "Report",
  instructions: "Summarize the ticket.",
  model: "echo"
};

export async function main(dir = ".omega") {
  const store = await SqliteDurableRunStore.open(`${dir}/runs.sqlite`);
  const controller = new DurableRunController({ runtime: createOmega().runtime, store });
  for (let n = 1; n <= 6; n += 1) await controller.submit(report, { input: `Ticket ${n}` });
  store.close();

  const results = await Promise.all([
    startWorker(dir, "worker-1"),
    startWorker(dir, "worker-2"),
    startWorker(dir, "worker-3", 30 * 60_000)
  ]);
  const ran = results.flatMap((result) => result.runs.map((run) => run.id));
  console.log(`3 workers ran ${ran.length} runs, ${new Set(ran).size} distinct`);
  return results;
}

if (process.argv[1] === import.meta.filename) await main(process.argv[2]);
