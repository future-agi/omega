import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { setImmediate as nextMacrotask } from "node:timers/promises";
import { describe, expect, it } from "vitest";
import {
  FileOmegaProofReceiptStore,
  type OmegaProofReceiptRecord,
  type OmegaVisualProofReceipt
} from "./index.js";

const receipt: OmegaVisualProofReceipt = {
  protocol: "omega-builder-visual-proof/v0",
  status: "passed",
  generatedAt: "2026-05-30T10:00:00.000Z",
  surface: "builder-command-brief",
  command: {
    package: "@omega/builder",
    script: "proof:command-brief",
    recommendedRootCommand: "pnpm proof:builder-command-brief"
  },
  screenshots: {
    desktop: ".omega/proofs/builder-command-brief/desktop-command-continuity.png"
  },
  checks: [{
    id: "desktop-command-continuity",
    status: "passed",
    viewport: "1440x980",
    assertions: ["saved command brief rendered", "no horizontal overflow"]
  }]
};

const createdAt = (n: number): string => new Date(Date.parse("2026-05-30T10:01:00.000Z") + n * 1_000).toISOString();

/** Runs `body` against a store file that already holds one record, `seed`, in a fresh temp dir. */
async function withSeededStoreFile(body: (storePath: string) => Promise<void>): Promise<void> {
  const dir = await mkdtemp(path.join(tmpdir(), "omega-proof-store-race-"));
  try {
    const storePath = path.join(dir, "proof-receipts.json");
    // The file must exist: a first read that finds no file leaves the instance's map as it is.
    await new FileOmegaProofReceiptStore(storePath).save({ receipt, id: "seed", createdAt: createdAt(0) });
    await body(storePath);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

/** Ids a fresh instance reads back from the file. An unreadable file counts as losing every record. */
async function persistedIds(storePath: string): Promise<Set<string>> {
  try {
    return new Set((await new FileOmegaProofReceiptStore(storePath).list()).map((record) => record.id));
  } catch (error) {
    return new Set([`<unreadable store file: ${error instanceof Error ? error.message : String(error)}>`]);
  }
}

/**
 * Saves that rejected, and acknowledged ids (plus `seed`) a fresh instance does not find. allSettled
 * on purpose: a rejected save is reported in the assertion instead of aborting the test.
 */
async function lossReport(
  storePath: string,
  results: readonly PromiseSettledResult<OmegaProofReceiptRecord>[]
): Promise<{ readonly rejected: string[]; readonly lost: string[] }> {
  const acknowledged = ["seed", ...results.flatMap((result) => (result.status === "fulfilled" ? [result.value.id] : []))];
  const rejected = results.flatMap((result) => (result.status === "rejected"
    ? [result.reason instanceof Error ? result.reason.message : String(result.reason)]
    : []));
  const persisted = await persistedIds(storePath);
  return { rejected, lost: acknowledged.filter((id) => !persisted.has(id)) };
}

describe("FileOmegaProofReceiptStore saves beside reads and other writers", () => {
  it("keeps every acknowledged save while list() and get() poll the same instance", async () => {
    const lost: string[] = [];
    // Each round uses a fresh instance on a seeded file: the readers and the first save start in one
    // synchronous block, so all of them are inside the instance's first read of the file together.
    for (let round = 0; round < 5; round += 1) {
      await withSeededStoreFile(async (storePath) => {
        const store = new FileOmegaProofReceiptStore(storePath);
        const acknowledged: string[] = [];
        let stop = false;
        const first = store.save({ receipt, id: `p${round}-0`, createdAt: createdAt(1) });
        // Four readers on the instance the saves use. Each yields a macrotask per call, so a read
        // served from memory cannot starve the saves' file I/O.
        const pollers = Array.from({ length: 4 }, async (_, n) => {
          while (!stop) {
            if (n % 2 === 0) await store.list();
            else await store.get(`p${round}-0`);
            await nextMacrotask();
          }
        });
        try {
          acknowledged.push((await first).id);
          for (let i = 1; i < 30; i += 1) {
            acknowledged.push((await store.save({ receipt, id: `p${round}-${i}`, createdAt: createdAt(i + 1) })).id);
          }
        } finally {
          stop = true;
          await Promise.all(pollers);
        }
        const persisted = await persistedIds(storePath);
        lost.push(...["seed", ...acknowledged].filter((id) => !persisted.has(id)));
      });
    }
    expect(lost).toEqual([]);
  }, 30_000);

  it("keeps every acknowledged save when two instances on one file save at once", async () => {
    await withSeededStoreFile(async (storePath) => {
      // Two instances on one path stand in for two processes, such as parallel `omega proof save` runs.
      const stores = [new FileOmegaProofReceiptStore(storePath), new FileOmegaProofReceiptStore(storePath)];
      const results = await Promise.allSettled(stores.flatMap((store, s) => Array.from({ length: 15 }, (_, i) =>
        store.save({ receipt, id: `w${s}-${i}`, createdAt: createdAt(s * 15 + i + 1) }))));
      expect(await lossReport(storePath, results)).toEqual({ rejected: [], lost: [] });
    });
  }, 30_000);

  it("keeps every acknowledged save when one instance saves concurrently", async () => {
    await withSeededStoreFile(async (storePath) => {
      const store = new FileOmegaProofReceiptStore(storePath);
      const results = await Promise.allSettled(Array.from({ length: 30 }, (_, i) =>
        store.save({ receipt, id: `c-${i}`, createdAt: createdAt(i + 1) })));
      expect(await lossReport(storePath, results)).toEqual({ rejected: [], lost: [] });
    });
  }, 30_000);
});
