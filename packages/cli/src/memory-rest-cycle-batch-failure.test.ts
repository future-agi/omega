import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import * as core from "@omega/core";
import {
  FileMemoryStore,
  applyConsolidation,
  rollbackConsolidation,
  type ConsolidationApplyPort,
  type MemoryConsolidationAction,
  type MemoryConsolidationPlan,
  type MemoryConsolidationProposedMutation,
  type MemoryRecord
} from "@omega/core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { fileMemoryStoreConsolidationPort, restCyclePlanMismatches } from "./memory-rest-cycle-apply.js";
import { ownField } from "./own-fields.js";

const NOW = "2026-11-01T00:00:00.000Z";
let tmp: string;
let storePath: string;

beforeEach(async () => {
  tmp = await mkdtemp(path.join(tmpdir(), "omega-rest-cycle-batch-failure-"));
  storePath = path.join(tmp, "memory.json");
});
afterEach(async () => {
  vi.restoreAllMocks();
  await rm(tmp, { recursive: true, force: true });
});

function note(content: string): Omit<MemoryRecord, "id" | "createdAt" | "updatedAt"> {
  return { content, scope: "workspace", workspaceId: "mem20b", kind: "working", importance: 0.3, tags: ["test"] };
}
function action(id: string, mutation?: MemoryConsolidationProposedMutation): MemoryConsolidationAction {
  return {
    id, kind: "archive_working_memory", phase: "mutate", priority: "high", label: id, detail: "",
    dependsOnActionIds: [], recordIds: [], blockIds: [], linkIds: [], evidenceRefs: [], suggestedArtifactKinds: [],
    ...(mutation !== undefined ? { proposedMutation: mutation } : {})
  };
}
function archive(id: string): MemoryConsolidationProposedMutation {
  return { kind: "archive_record", recordId: id, fromKind: "working", targetKind: "episodic", preserveProvenance: true };
}
function plan(actions: readonly MemoryConsolidationAction[]): MemoryConsolidationPlan {
  return {
    id: "plan_mem20b_failure", fingerprint: "plan_fp_mem20b_failure", generatedAt: NOW,
    sourceBundleId: "bundle_src_mem20b", sourceSnapshotId: "snapshot_src_mem20b", status: "ready",
    summary: { description: "atomic failure controls" }, actions, gates: [],
    rollback: { bundleId: "bundle_rollback_mem20b", snapshotId: "snapshot_rollback_mem20b" }
  };
}
function apply(proposed: MemoryConsolidationPlan, store: ConsolidationApplyPort, signal?: AbortSignal) {
  return applyConsolidation({ plan: proposed, store, apply: true, now: NOW,
    idFactory: (prefix) => `${prefix}_mem20b_failure`, ...(signal !== undefined ? { signal } : {}) });
}
async function diskRecords() {
  return new FileMemoryStore(storePath).list();
}
async function requiredRecord(id: string) {
  const record = (await diskRecords()).find((item) => item.id === id);
  if (record === undefined) throw new Error(`Missing fixture record ${id}`);
  return record;
}

// Both seams already exist at BASE. Every injection delegates to the REAL store/flush; no fake
// applyBatch is substituted. The private seam exposes deterministic pre/post-publication boundaries.
interface StoreSeams {
  recordOperation(kind: string, input: unknown): void;
  flush(apply: () => void, options?: { readonly signal?: AbortSignal }): Promise<void>;
}
function seams(store: FileMemoryStore): StoreSeams {
  return store as unknown as StoreSeams;
}

async function racedFixture() {
  const store = new FileMemoryStore(storePath);
  const target = await store.put(note("Archive this target."));
  const removed = await store.put(note("Unrelated record deleted by the concurrent writer."));
  const port = fileMemoryStoreConsolidationPort(store);
  const restore = vi.spyOn(port, "restoreFromBundle");
  const snapshot = vi.spyOn(port, "takePriorBundle");
  const list = port.listRecords.bind(port);
  const state = { raced: false, bytes: "", addedId: "" };
  port.listRecords = async (scope) => {
    const observed = await list(scope);
    if (!state.raced) {
      state.raced = true;
      const other = new FileMemoryStore(storePath);
      expect(await other.delete(removed.id)).toBe(true);
      state.addedId = (await other.put(note("Concurrent new record must survive."))).id;
      state.bytes = await readFile(storePath, "utf8");
    }
    return observed;
  };
  return { store, target, removed, port, restore, snapshot, state };
}
async function expectConcurrentState(fixture: Awaited<ReturnType<typeof racedFixture>>) {
  expect(fixture.state.raced).toBe(true);
  expect(fixture.state.addedId).not.toBe("");
  expect(await readFile(storePath, "utf8")).toBe(fixture.state.bytes);
  expect(await requiredRecord(fixture.target.id)).toEqual(fixture.target);
  expect(await requiredRecord(fixture.state.addedId)).toBeDefined();
  expect((await diskRecords()).some((item) => item.id === fixture.removed.id)).toBe(false);
  expect(fixture.restore).not.toHaveBeenCalled();
}

// Written only. BASE expectations are documented in WRITER-SUMMARY.json, not asserted as green here.
describe("atomic rest-cycle failure and cancellation controls", () => {
  it("propagates a staged mutation failure without restoring over concurrent add/delete", async () => {
    const f = await racedFixture();
    const internal = seams(f.store);
    const recordOperation = internal.recordOperation.bind(f.store);
    const failure = new Error("injected before publication");
    let staged = false;
    vi.spyOn(internal, "recordOperation").mockImplementation((kind, input) => {
      recordOperation(kind, input);
      if (kind === "record.consolidate") {
        staged = true;
        throw failure;
      }
    });

    await expect(apply(plan([action("archive", archive(f.target.id))]), f.port)).rejects.toBe(failure);

    expect(staged).toBe(true); // The real locked mutation callback ran, not a bypassing stub.
    expect(f.snapshot).not.toHaveBeenCalled();
    await expectConcurrentState(f);
  });

  it("forwards the actual signal to flush and aborts before publication without restoring", async () => {
    const f = await racedFixture();
    const controller = new AbortController();
    const internal = seams(f.store);
    const recordOperation = internal.recordOperation.bind(f.store);
    const flush = internal.flush.bind(f.store);
    const signals: Array<AbortSignal | undefined> = [];
    let staged = false;
    vi.spyOn(internal, "flush").mockImplementation(async (mutate, options) => {
      signals.push(options === undefined ? undefined : ownField(options, "signal"));
      await flush(mutate, options);
    });
    vi.spyOn(internal, "recordOperation").mockImplementation((kind, input) => {
      recordOperation(kind, input);
      if (kind === "record.consolidate") {
        staged = true;
        controller.abort(new Error("stop before rename"));
      }
    });

    await expect(apply(plan([action("archive", archive(f.target.id))]), f.port, controller.signal))
      .rejects.toMatchObject({ code: "MEMORY_WRITE_ABORTED" });

    expect(staged).toBe(true);
    expect(signals).toEqual([controller.signal]);
    expect(f.snapshot).not.toHaveBeenCalled();
    await expectConcurrentState(f);
  });

  it("does not enter dispatch, list or snapshot for an already aborted atomic apply", async () => {
    const store = new FileMemoryStore(storePath);
    const target = await store.put(note("Keep this unchanged."));
    const port = fileMemoryStoreConsolidationPort(store);
    const list = vi.spyOn(port, "listRecords");
    const snapshot = vi.spyOn(port, "takePriorBundle");
    const restore = vi.spyOn(port, "restoreFromBundle");
    const flush = vi.spyOn(seams(store), "flush");
    const controller = new AbortController();
    controller.abort(new Error("already cancelled"));
    const before = await readFile(storePath, "utf8");

    await expect(apply(plan([action("archive", archive(target.id))]), port, controller.signal)).rejects.toThrow("already cancelled");

    expect(list).not.toHaveBeenCalled();
    expect(snapshot).not.toHaveBeenCalled();
    expect(flush).not.toHaveBeenCalled();
    expect(restore).not.toHaveBeenCalled();
    expect(await readFile(storePath, "utf8")).toBe(before);
  });

  it("reports applied after a successful publication even when the signal aborts before return", async () => {
    const f = await racedFixture();
    const controller = new AbortController();
    const internal = seams(f.store);
    const recordOperation = internal.recordOperation.bind(f.store);
    const flush = internal.flush.bind(f.store);
    let mutationStaged = false;
    let abortedAfterCommit = false;
    vi.spyOn(internal, "recordOperation").mockImplementation((kind, input) => {
      recordOperation(kind, input);
      if (kind === "record.consolidate") mutationStaged = true;
    });
    vi.spyOn(internal, "flush").mockImplementation(async (mutate, options) => {
      await flush(mutate, options);
      if (mutationStaged && !abortedAfterCommit) {
        abortedAfterCommit = true;
        controller.abort(new Error("after successful publication"));
      }
    });

    const receipt = await apply(plan([action("archive", archive(f.target.id))]), f.port, controller.signal);

    expect(abortedAfterCommit).toBe(true);
    expect(controller.signal.aborted).toBe(true);
    expect(receipt.outcome).toBe("applied");
    expect(receipt.appliedActions.map((item) => item.id)).toEqual(["archive"]);
    expect(ownField(await requiredRecord(f.target.id), "kind")).toBe("episodic");
    expect(await requiredRecord(f.state.addedId)).toBeDefined();
    expect((await diskRecords()).some((item) => item.id === f.removed.id)).toBe(false);
    expect(ownField(receipt, "rollbackBundle")).toBeDefined();
    expect(f.restore).not.toHaveBeenCalled();
    expect(f.snapshot).not.toHaveBeenCalled();
  });

  it("propagates a post-publication error without pretending the committed mutation was rolled back", async () => {
    const f = await racedFixture();
    const internal = seams(f.store);
    const recordOperation = internal.recordOperation.bind(f.store);
    const flush = internal.flush.bind(f.store);
    const failure = new Error("injected after real flush publication");
    let mutationStaged = false;
    let failedAfterCommit = false;
    vi.spyOn(internal, "recordOperation").mockImplementation((kind, input) => {
      recordOperation(kind, input);
      if (kind === "record.consolidate") mutationStaged = true;
    });
    vi.spyOn(internal, "flush").mockImplementation(async (mutate, options) => {
      await flush(mutate, options);
      if (mutationStaged && !failedAfterCommit) {
        failedAfterCommit = true;
        throw failure;
      }
    });

    await expect(apply(plan([action("archive", archive(f.target.id))]), f.port)).rejects.toBe(failure);

    expect(failedAfterCommit).toBe(true);
    expect(ownField(await requiredRecord(f.target.id), "kind")).toBe("episodic");
    expect(await requiredRecord(f.state.addedId)).toBeDefined();
    expect((await diskRecords()).some((item) => item.id === f.removed.id)).toBe(false);
    expect(f.restore).not.toHaveBeenCalled();
  });

  it("explicit rollback uses the same-lock state, keeping the raced add/delete and a cloned prior artifact", async () => {
    const f = await racedFixture();
    const receipt = await apply(plan([action("archive", archive(f.target.id))]), f.port);
    const rollback = ownField(receipt, "rollbackBundle");
    if (rollback === undefined) throw new Error("Successful apply must expose its rollback artifact");
    const prior = rollback.priorBundle;
    const captured = JSON.stringify(prior);

    expect(f.state.raced).toBe(true);
    expect(receipt.outcome).toBe("applied");
    expect(prior.records.find((item) => item.id === f.target.id)).toEqual(f.target);
    expect(prior.records.some((item) => item.id === f.state.addedId)).toBe(true);
    expect(prior.records.some((item) => item.id === f.removed.id)).toBe(false);
    expect(prior.operations.filter((item) => item.kind === "snapshot.create")).toHaveLength(1);
    expect(ownField(prior.snapshot, "label")).toBe(`pre-apply:${receipt.planId}:${receipt.id}`);
    expect(prior.operations.some((item) => item.kind === "record.consolidate")).toBe(false);
    // Changing a returned current record's nested data must not mutate the prior bundle.
    const current = (await f.store.list()).find((item) => item.id === f.target.id);
    if (current === undefined) throw new Error("Missing applied target");
    const metadata = ownField(current, "metadata");
    if (metadata === undefined) throw new Error("Archive must preserve provenance");
    metadata["laterChange"] = true;
    expect(JSON.stringify(prior)).toBe(captured);
    // list() hands back the held record's metadata object, so the probe above changed the store's copy; the rollback
    // refuses a record changed after the batch, so the probe is undone before it.
    delete metadata["laterChange"];
    const rollbackBatch = vi.spyOn(f.port as Required<Pick<ConsolidationApplyPort, "rollbackBatch">>, "rollbackBatch");
    expect((await rollbackConsolidation(receipt, f.port)).restored).toBe(true);
    expect(rollbackBatch).toHaveBeenCalledTimes(1); // the batch's checked before-images, which restore through the store's restoreSnapshot
    expect(await requiredRecord(f.target.id)).toEqual(f.target);
    expect(await requiredRecord(f.state.addedId)).toBeDefined();
    expect((await diskRecords()).some((item) => item.id === f.removed.id)).toBe(false);
    expect(f.restore).not.toHaveBeenCalled(); // a batch receipt rolls back through rollbackBatch, not restoreFromBundle
    expect(f.snapshot).not.toHaveBeenCalled();
  });

  it("cannot redirect a captured guard by mutating the caller's plan in the list-to-lock gap", async () => {
    const store = new FileMemoryStore(storePath);
    const target = await store.put(note("The originally planned target will be deleted."));
    const survivor = await store.put(note("Do not redirect the guard to me."));
    const mutation = { kind: "archive_record" as const, recordId: target.id, fromKind: "working" as const,
      targetKind: "episodic" as const, preserveProvenance: true };
    const proposed = plan([action("archive", mutation)]);
    const port = fileMemoryStoreConsolidationPort(store);
    const restore = vi.spyOn(port, "restoreFromBundle");
    const list = port.listRecords.bind(port);
    let raced = false;
    let afterConcurrentWrite = "";
    port.listRecords = async (scope) => {
      const observed = await list(scope);
      if (!raced) {
        raced = true;
        expect(await new FileMemoryStore(storePath).delete(target.id)).toBe(true);
        mutation.recordId = survivor.id;
        afterConcurrentWrite = await readFile(storePath, "utf8");
      }
      return observed;
    };

    const receipt = await apply(proposed, port);

    expect(raced).toBe(true);
    expect(receipt.outcome).toBe("blocked");
    expect(receipt.checks).toContainEqual(expect.objectContaining({ name: "plan_matches_store", status: "failed",
      message: `${target.id} is not in the store; nothing was written.` }));
    expect(ownField(receipt, "rollbackBundle")).toBeUndefined();
    expect(restore).not.toHaveBeenCalled();
    expect(await readFile(storePath, "utf8")).toBe(afterConcurrentWrite);
    expect(await requiredRecord(survivor.id)).toEqual(survivor);
  });

  it("keeps legacy non-batch automatic rollback on a failing write", async () => {
    const store = new FileMemoryStore(storePath);
    const target = await store.put(note("Legacy rollback positive control."));
    const original = fileMemoryStoreConsolidationPort(store);
    const port: ConsolidationApplyPort = {
      takePriorBundle: vi.fn(original.takePriorBundle),
      restoreFromBundle: vi.fn(original.restoreFromBundle),
      putRecord: vi.fn(async () => { throw new Error("legacy write failure"); }),
      deleteRecord: original.deleteRecord, listRecords: original.listRecords
    };

    const receipt = await apply(plan([action("archive", archive(target.id))]), port);

    expect(receipt.outcome).toBe("rolled_back");
    expect(port.takePriorBundle).toHaveBeenCalledTimes(1);
    expect(port.restoreFromBundle).toHaveBeenCalledTimes(1);
    expect(port.putRecord).toHaveBeenCalledTimes(1);
    expect(await requiredRecord(target.id)).toEqual(target);
  });
});

// Namespace access keeps this file compilable on BASE, where the shared export does not yet exist.
function sharedGuard(proposed: MemoryConsolidationPlan, records: readonly MemoryRecord[]): string[] {
  const check = ownField(core, "consolidationPlanMismatches");
  if (typeof check !== "function") throw new Error("Shared consolidationPlanMismatches capability missing");
  const byId = new Map(records.map((record) => [record.id, record]));
  return (check as (plan: MemoryConsolidationPlan, lookup: (id: string) => MemoryRecord | undefined) => string[])
    (proposed, (id) => byId.get(id));
}
function withPrototypeField(key: string, value: unknown, inspect: () => void) {
  const before = Object.getOwnPropertyDescriptor(Object.prototype, key);
  Object.defineProperty(Object.prototype, key, { value, configurable: true, writable: true });
  try { inspect(); } finally {
    if (before === undefined) Reflect.deleteProperty(Object.prototype, key);
    else Object.defineProperty(Object.prototype, key, before);
  }
}

describe("shared CLI plan guard optional-field controls", () => {
  it("ignores an Object.prototype proposedMutation instead of inventing a target", () => {
    const proposed = plan([action("no-descriptor")]);
    let cli: string[] = [];
    let shared: string[] = [];
    withPrototypeField("proposedMutation", archive("missing-inherited-target"), () => {
      cli = restCyclePlanMismatches(proposed, []);
      shared = sharedGuard(proposed, []);
    });
    expect(cli).toEqual([]);
    expect(shared).toEqual(cli);
  });

  it("defaults a missing record kind to working despite an Object.prototype kind", () => {
    const { kind: _kind, ...kindless } = { ...note("No own kind."), id: "kindless", createdAt: NOW, updatedAt: NOW };
    const proposed = plan([action("archive", archive(kindless.id))]);
    let cli: string[] = [];
    let shared: string[] = [];
    withPrototypeField("kind", "semantic", () => {
      cli = restCyclePlanMismatches(proposed, [kindless]);
      shared = sharedGuard(proposed, [kindless]);
    });
    expect(cli).toEqual([]);
    expect(shared).toEqual(cli);
  });

  it("still checks caller-declared inherited fields below Object.prototype and own stale kinds", () => {
    const target: MemoryRecord = { ...note("Own semantic kind must fail."), id: "target", kind: "semantic", createdAt: NOW, updatedAt: NOW };
    const inherited = Object.assign(Object.create({ proposedMutation: archive(target.id) }) as MemoryConsolidationAction,
      action("caller-inherited"));
    const proposed = plan([inherited]);
    const expected = ["target is semantic now, not working"];
    expect(restCyclePlanMismatches(proposed, [target])).toEqual(expected);
    expect(sharedGuard(proposed, [target])).toEqual(expected);
    // An intentional per-record prototype kind remains visible through the same ownField law.
    const { kind: _kind, ...fields } = target;
    const declared = Object.assign(Object.create({ kind: "semantic" }) as MemoryRecord, fields);
    expect(restCyclePlanMismatches(proposed, [declared])).toEqual(expected);
    expect(sharedGuard(proposed, [declared])).toEqual(expected);
  });
});
