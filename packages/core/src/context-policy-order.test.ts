import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  FileContextRepairPolicyStore,
  InMemoryContextRepairPolicyStore,
  createContextRepairPolicyRecord,
  createContextRepairPolicyStoreAdapter,
  filterContextRepairPolicyRecords,
  type ContextRepairPolicyCreateInput,
  type ContextRepairPolicyRecord,
  type ContextRepairPolicyStore,
  type ContextVersionRepairPolicyApplication
} from "./contexts.js";
import { SqliteContextRepairPolicyStore } from "./sqlite.js";
import type { JsonObject } from "./types.js";

const INSTANT = "2026-09-10T12:00:00.000Z";
const POLICY = "equal-time-policy";
const cleanups: Array<() => void | Promise<void>> = [];

afterEach(async () => {
  try {
    while (cleanups.length > 0) await cleanups.pop()?.();
  } finally {
    vi.useRealTimers();
  }
});

function input(suffix: string): ContextRepairPolicyCreateInput {
  const application: ContextVersionRepairPolicyApplication = {
    id: `application-${suffix}`,
    rehearsalId: `rehearsal-${suffix}`,
    planId: "plan",
    comparisonId: "comparison",
    before: "context-before",
    after: "context-after",
    generatedAt: INSTANT,
    policyId: POLICY,
    status: "applied",
    decision: "promote_candidate",
    applied: true,
    dryRun: false,
    applyReady: true,
    candidateContextRecordId: "context-after",
    rollbackContextRecordId: "context-before",
    evidenceRefs: [`evidence-${suffix}`],
    policyPatch: { preferredContextRecordId: "context-after" },
    checks: [],
    summary: "Deterministic ordering fixture"
  };
  return { application, status: "accepted", ownerId: "owner" };
}

function reverseHashInputs(): [ContextRepairPolicyCreateInput, ContextRepairPolicyCreateInput] {
  // Exercise real content-derived IDs while explicitly making ID order oppose version order.
  for (let i = 0; i < 256; i += 1) {
    const firstInput = input(`first-${i}`);
    const secondInput = input(`second-${i}`);
    const first = createContextRepairPolicyRecord(firstInput);
    const second = createContextRepairPolicyRecord(secondInput, [first]);
    if (first.id.localeCompare(second.id) > 0) return [firstInput, secondInput];
  }
  throw new Error("Could not construct reverse-ordered policy IDs.");
}

async function stores(kind: string): Promise<{
  store: ContextRepairPolicyStore;
  reopen: () => Promise<ContextRepairPolicyStore>;
  filePath?: string;
}> {
  if (kind === "memory") {
    const store = new InMemoryContextRepairPolicyStore();
    return { store, reopen: async () => store };
  }
  if (kind === "adapter") {
    const records = new Map<string, JsonObject>();
    const open = () => createContextRepairPolicyStoreAdapter({
      kind: "equal-time-test",
      getRecord: ({ id }) => records.get(id),
      listRecords: () => [...records.values()].reverse(),
      upsertRecord: ({ indexes, payload }) => { records.set(indexes.id, payload as unknown as JsonObject); }
    });
    return { store: open(), reopen: async () => open() };
  }
  const root = await mkdtemp(path.join(tmpdir(), "omega-context-policy-order-"));
  cleanups.push(() => rm(root, { recursive: true, force: true }));
  if (kind === "file") {
    const filePath = path.join(root, "policies.json");
    return { store: new FileContextRepairPolicyStore(filePath),
      reopen: async () => new FileContextRepairPolicyStore(filePath), filePath };
  }
  const databasePath = path.join(root, "policies.sqlite");
  let store = await SqliteContextRepairPolicyStore.open(databasePath);
  cleanups.push(() => store.close());
  return { store, reopen: async () => {
    store.close();
    store = await SqliteContextRepairPolicyStore.open(databasePath);
    return store;
  } };
}

describe("equal-time context repair policy ordering", () => {
  it.each(["memory", "file", "adapter", "sqlite"])("returns the newest version through %s persistence and filters", async (kind) => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date(INSTANT));
    const [firstInput, secondInput] = reverseHashInputs();
    const fixture = await stores(kind);
    const first = await fixture.store.save(firstInput);
    const second = await fixture.store.save(secondInput);
    expect(first.createdAt).toBe(second.createdAt);
    expect(first.id.localeCompare(second.id)).toBeGreaterThan(0);
    expect(second).toMatchObject({ version: 2, previousVersionId: first.id });
    expect((await fixture.store.latest(POLICY))?.id).toBe(second.id);
    expect((await fixture.store.list({ policyId: POLICY, limit: 1 })).map((record) => record.id)).toEqual([second.id]);
    if (fixture.filePath !== undefined) {
      const persisted = JSON.parse(await readFile(fixture.filePath, "utf8")) as { contextRepairPolicies: ContextRepairPolicyRecord[] };
      expect(persisted.contextRepairPolicies.map((record) => record.id)).toEqual([first.id, second.id]);
    }
    const reopened = await fixture.reopen();
    expect((await reopened.latest({ policyId: POLICY, status: "accepted" }))?.id).toBe(second.id);
    expect((await reopened.list({ policyId: POLICY, ownerId: "owner" })).map((record) => record.id)).toEqual([first.id, second.id]);
    expect(await reopened.latest({ policyId: "absent" })).toBeUndefined();
    const third = await reopened.save(input("third"));
    expect(third).toMatchObject({ version: 3, previousVersionId: second.id });
    expect((await reopened.latest(POLICY))?.id).toBe(third.id);
    const duplicate = await reopened.save(input("third"));
    expect(duplicate.id).toBe(third.id);
    expect((await reopened.list({ policyId: POLICY, limit: 2 })).map((record) => record.version)).toEqual([2, 3]);
  });

  it("defines a total tie order across policies for every input permutation", () => {
    const base = createContextRepairPolicyRecord(input("order"));
    const records = [
      { ...base, id: "z-old", policyId: "a", version: 1, createdAt: INSTANT },
      { ...base, id: "a-new", policyId: "a", version: 2, createdAt: INSTANT },
      { ...base, id: "m-other", policyId: "b", version: 1, createdAt: INSTANT },
      { ...base, id: "b-same-version", policyId: "a", version: 2, createdAt: INSTANT }
    ];
    for (const permutation of permutations(records)) {
      const sorted = filterContextRepairPolicyRecords(permutation);
      expect(sorted.map((record) => record.id)).toEqual(["z-old", "a-new", "b-same-version", "m-other"]);
      expect(filterContextRepairPolicyRecords(permutation, { policyId: "a", limit: 2 }).map((record) => record.id))
        .toEqual(["a-new", "b-same-version"]);
    }
  });

  it("keeps creation time primary across unequal timestamps and leaves input records unchanged", () => {
    const base = createContextRepairPolicyRecord(input("chronology"));
    const earlier = { ...base, id: "z-earlier", policyId: "z", version: 9, createdAt: "2026-09-10T11:59:59.999Z" };
    const later = { ...base, id: "a-later", policyId: "a", version: 1, createdAt: INSTANT };
    const incoming = [later, earlier];
    expect(filterContextRepairPolicyRecords(incoming).map((record) => record.id)).toEqual([earlier.id, later.id]);
    expect(incoming).toEqual([later, earlier]);
  });
});

function permutations<T>(values: readonly T[]): T[][] {
  if (values.length === 0) return [[]];
  return values.flatMap((value, i) => permutations(values.filter((_, index) => index !== i)).map((rest) => [value, ...rest]));
}
