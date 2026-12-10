import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { createMemorySnapshotBundle, type MemorySnapshotBundle } from "@omega/memory";
import { SqliteMemoryStore } from "./index.js";

// Delete race r4 (P1-4, P2-d): a delete decides (the record's read, the ownership check, its orgId, its logged `before`) and writes in one
// BEGIN IMMEDIATE transaction. A restore that re-homes the record between the check and the write must make the delete a no-op for
// the record's new organization, and two concurrent erases of one id are one erase. The names are synthetic.

const ADMIN = { userId: "platform-admin" } as const;
const ANA_ID = { orgId: "acme", ownerId: "ana" } as const;
const CANARY = "Ana keeps RACE_CANARY_R4";
const ROUNDS = 20;

async function scratch<T>(run: (dir: string) => Promise<T>): Promise<T> {
  const dir = await mkdtemp(join(tmpdir(), "omega-sqlite-delete-race-"));
  try {
    return await run(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

type Arrangement = "delete-first" | "restore-first";

/** One fresh store: ana's record in acme, a bundle that re-homes it to globex, and the delete and the restore started together. */
async function rehomeRace(dir: string, round: number, order: Arrangement, redactContent: boolean) {
  const store = await SqliteMemoryStore.open(join(dir, `${order}-${redactContent}-${round}.db`), { tenancy: "multi-tenant" });
  try {
    const record = await store.put({ scope: "user", orgId: "acme", ownerId: "ana", content: CANARY, tags: [], importance: 0.5 });
    const bundle = await store.exportSnapshot();
    const moved: MemorySnapshotBundle = createMemorySnapshotBundle({
      snapshot: bundle.snapshot, blocks: [], links: [], operations: [],
      records: bundle.records.map((entry) => (entry.id === record.id ? { ...entry, orgId: "globex" } : entry))
    });
    const restore = () => store.restoreSnapshot(moved, { allowOrgRehome: true, actor: ADMIN, allowFingerprintMismatch: true });
    const erase = () => store.delete(record.id, { identity: ANA_ID, ...(redactContent ? { redactContent: true } : {}) });
    const settled = await Promise.allSettled(order === "delete-first" ? [erase(), restore()] : [restore(), erase()]);
    const [erased, restored] = order === "delete-first" ? settled : [settled[1]!, settled[0]!];
    const deleted = erased.status === "fulfilled" ? erased.value : `rejected: ${String((erased as PromiseRejectedResult).reason)}`;
    const live = (await store.list(undefined, { allTenants: true, actor: ADMIN })).filter((entry) => entry.id === record.id);
    const deleteEntries = (await store.listOperations({ kind: "record.delete" }, { allTenants: true })).filter((entry) => entry.memoryId === record.id);
    return { deleted, restored: restored.status, orgs: live.map((entry) => entry.orgId ?? null), deleteEntries: deleteEntries.length, listed: (await store.erasedIds()).includes(record.id) };
  } finally {
    store.close();
  }
}

describe("a delete that a restore re-homes under is no delete of the new organization's record (delete race r4, P1-4)", () => {
  for (const redactContent of [true, false]) {
    for (const order of ["delete-first", "restore-first"] as const) {
      it(`${order}, redactContent ${redactContent}: acme's erase never deletes the record re-homed to globex`, { timeout: 120_000 }, async () => {
        await scratch(async (dir) => {
          // Whichever way the two interleave, one of two serial outcomes holds. The erase ran first and deleted acme's record (it is logged once;
          // a restore that follows either re-creates the record in globex or, for a listed id, is refused). Or the restore ran first, and the
          // erase, which no longer owns the record, returns false, logs nothing and lists nothing. The one outcome that is neither: the restore
          // committed, and the erase then deleted the record that now belongs to globex, on the strength of its stale read.
          await warmTokenizer(dir); // the text tokenizer loads once per process: warm, the erase's first await is as short in every round
          const violations: string[] = [];
          for (let round = 0; round < ROUNDS; round += 1) {
            const outcome = await rehomeRace(dir, round, order, redactContent);
            const note = (what: string) => violations.push(`round ${round}: ${what} ${JSON.stringify(outcome)}`);
            if (outcome.restored === "fulfilled" && outcome.orgs.join() !== "globex") note("the restore re-homed the record to globex but the record is gone or not in globex");
            if (outcome.deleted === false && (outcome.deleteEntries > 0 || outcome.listed || outcome.orgs.join() !== "globex")) note("the erase returned false but left a delete entry, a listed id or no globex record");
            if (outcome.deleted === true && outcome.deleteEntries !== 1) note("the erase returned true without exactly one record.delete entry");
            if (typeof outcome.deleted !== "boolean") note("the erase threw");
          }
          expect(violations).toEqual([]);
        });
      });
    }
  }
});

describe("two concurrent erases of one id are one erase (delete race r4, P2-d condition 2)", () => {
  it("exactly one resolves true and the log holds exactly one record.delete entry for the id", { timeout: 120_000 }, async () => {
    await scratch(async (dir) => {
      const seen: Array<{ results: boolean[]; entries: number }> = [];
      for (let round = 0; round < ROUNDS; round += 1) {
        const store = await SqliteMemoryStore.open(join(dir, `twice-${round}.db`), { tenancy: "multi-tenant" });
        try {
          const record = await store.put({ scope: "user", orgId: "acme", ownerId: "ana", content: CANARY, tags: [], importance: 0.5 });
          const results = await Promise.all([
            store.delete(record.id, { identity: ANA_ID, redactContent: true }),
            store.delete(record.id, { identity: ANA_ID, redactContent: true })
          ]);
          const entries = (await store.listOperations({ kind: "record.delete" }, { allTenants: true })).filter((entry) => entry.memoryId === record.id);
          seen.push({ results: results.sort(), entries: entries.length });
          expect(await store.erasedIds()).toContain(record.id);
        } finally {
          store.close();
        }
      }
      expect(seen).toEqual(Array.from({ length: ROUNDS }, () => ({ results: [false, true], entries: 1 })));
    });
  });
});

/** One throwaway erase, so that nothing a test measures depends on whether the process has loaded the text tokenizer yet. */
async function warmTokenizer(dir: string): Promise<void> {
  const store = await SqliteMemoryStore.open(join(dir, "warm.db"), { tenancy: "multi-tenant" });
  try {
    const record = await store.put({ scope: "user", orgId: "acme", ownerId: "ana", content: "warm up", tags: [], importance: 0.5 });
    await store.delete(record.id, { identity: ANA_ID });
  } finally {
    store.close();
  }
}
