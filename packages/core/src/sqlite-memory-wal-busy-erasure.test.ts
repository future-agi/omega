import { spawn } from "node:child_process";
import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
import { verifiablyDeleteMemory } from "@omega/memory";
import { SqliteMemoryStore } from "./index.js";

// C3: a concurrent reader blocks the WAL checkpoint; the store ignored the busy row and the receipt certified the erase while the
// record's pages stayed in the WAL. The bounded retry empties the WAL once the reader is gone, and the store reports the residual while
// one still holds it. Review P3-6: each outcome is asserted on its own, not as a disjunction.

const CANARY = "ERASURE_CANARY_3";
const TIMEOUT_MS = 5_000;

async function walHolds(file: string, token: string): Promise<boolean> {
  try {
    return (await readFile(`${file}-wal`)).includes(Buffer.from(token));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
}

const busyTimeout = (store: SqliteMemoryStore): number =>
  Number(((store as unknown as { db: DatabaseSync }).db.prepare("PRAGMA busy_timeout;").get() as { timeout: number }).timeout);

async function seeded(dir: string) {
  const file = join(dir, "mem.db");
  const store = await SqliteMemoryStore.open(file, { timeoutMs: TIMEOUT_MS });
  await store.put({ scope: "agent", kind: "semantic", agentId: "a1", content: "Bo filler note", tags: [], importance: 0.5 });
  const ana = await store.put({ scope: "agent", kind: "semantic", agentId: "a1", content: `Ana note ${CANARY}`, tags: [], importance: 0.5 });
  return { file, store, ana };
}

// A reader in another process: it holds a read transaction for `holdMs`, prints "ready" once it does, then releases.
function transientReader(file: string, holdMs: number): Promise<{ released: Promise<void> }> {
  const script = `import { DatabaseSync } from "node:sqlite";
    const db = new DatabaseSync(process.argv[1]);
    db.exec("BEGIN;"); db.prepare("SELECT COUNT(*) AS n FROM omega_memory").get();
    process.stdout.write("ready");
    setTimeout(() => { db.exec("ROLLBACK;"); db.close(); }, ${holdMs});`;
  const child = spawn(process.execPath, ["--no-warnings", "--input-type=module", "-e", script, file], { stdio: ["ignore", "pipe", "inherit"] });
  const released = new Promise<void>((resolve, reject) => { child.once("exit", (code) => (code === 0 ? resolve() : reject(new Error(`reader exited ${String(code)}`)))); });
  return new Promise((resolve, reject) => {
    child.once("error", reject);
    child.stdout.once("data", () => resolve({ released }));
  });
}

describe("SqliteMemoryStore erasure under a WAL-blocking reader (C3)", () => {
  it("reports a residual and does not certify the erase while a reader keeps the record's pages in the WAL, and certifies it once the reader is gone", { timeout: 60_000 }, async () => {
    const dir = await mkdtemp(join(tmpdir(), "omega-sqlite-wal-busy-"));
    try {
      const { file, store, ana } = await seeded(dir);
      const reader = new DatabaseSync(file);
      reader.exec("BEGIN;");
      reader.prepare("SELECT COUNT(*) AS n FROM omega_memory").get();
      try {
        const receipt = await verifiablyDeleteMemory(store, ana.id, { verifyAttempts: 1 });
        expect((await stat(file)).size).toBeGreaterThan(0);
        expect(store.physicalErasureResidual()).toBe(true);
        expect(await walHolds(file, CANARY)).toBe(true);
        expect(receipt.physicalResidual).toBe(true);
        expect(receipt.verified).toBe(false);
        expect(busyTimeout(store)).toBe(TIMEOUT_MS); // the checkpoint's lifted timeout is restored after the wait
      } finally {
        reader.exec("ROLLBACK;");
        reader.close();
      }
      const again = await verifiablyDeleteMemory(store, ana.id, { verifyAttempts: 1 });
      expect(store.physicalErasureResidual()).toBe(false);
      expect(await walHolds(file, CANARY)).toBe(false);
      expect(again.physicalResidual).toBe(false);
      expect(again.verified).toBe(true);
      store.close();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("certifies the erase when a reader in another process releases within the bounded wait", { timeout: 60_000 }, async () => {
    const dir = await mkdtemp(join(tmpdir(), "omega-sqlite-wal-transient-"));
    try {
      const { file, store, ana } = await seeded(dir);
      const { released } = await transientReader(file, 700);
      const receipt = await verifiablyDeleteMemory(store, ana.id, { verifyAttempts: 1 });
      await released;
      expect(store.physicalErasureResidual()).toBe(false);
      expect(receipt.physicalResidual).toBe(false);
      expect(receipt.verified).toBe(true);
      expect(await walHolds(file, CANARY)).toBe(false);
      expect(busyTimeout(store)).toBe(TIMEOUT_MS);
      store.close();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
