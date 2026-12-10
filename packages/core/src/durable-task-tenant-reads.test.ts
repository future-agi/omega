/**
 * KI-829: a journal two tenants share keeps their steps apart by key alone when a step names an explicit
 * `idempotencyKey`, and replay, plan and compensate list every tenant's entries of a task and epoch.
 *
 * RED tests (R1-R5 and the added rows) fail at BASE by assertion: they expect a step to refuse another tenant's
 * entry with `OmegaDurableTaskEpochTenancyError` (`operation: "run"`), and replay, plan and compensate given `tenancy`
 * to read one tenant's entries. Controls (C1-C10) pass at BASE and after the change.
 *
 * `tenancy` is passed to replay, plan and compensate through a spread, so the file typechecks before their inputs name it.
 */
import { describe, expect, it, vi } from "vitest";
import {
  InMemoryMemoryConsolidationReceiptStore,
  InMemoryMemoryStore,
  InMemoryOmegaDurableTaskJournalStore,
  InMemoryOmegaDurableTaskMemoryRollbackBundleStore,
  OMEGA_DURABLE_TASK_MEMORY_WRITE_PROTOCOL,
  OmegaDurableTaskEpochTenancyError,
  applyOmegaDurableTaskMemoryWriteStep,
  compensateOmegaDurableTaskEpoch,
  createOmegaDurableTaskMemoryWriteStep,
  planOmegaDurableTaskRecovery,
  replayOmegaDurableTaskEpoch,
  runOmegaDurableTaskEpoch,
  type ContextLease,
  type MemoryConnector,
  type MemoryRecord,
  type OmegaDurableTaskJournalRecord,
  type OmegaDurableTaskStepDefinition,
  type OmegaDurableTaskStepTenancy
} from "./index.js";

const AT = "2026-11-24T09:00:00.000Z";
const IDS = { taskId: "nightly-close", epochId: "2026-11-24" } as const;
const ACME: OmegaDurableTaskStepTenancy = { orgId: "acme" };
const GLOBEX: OmegaDurableTaskStepTenancy = { orgId: "globex" };
const REFS = (name: string) => ({ rollbackBundleId: `bundle-${name}`, rollbackSnapshotId: `snapshot-${name}`, memoryRecordIds: [`mem-${name}`] });

type Journal = InMemoryOmegaDurableTaskJournalStore;
const newJournal = (): Journal => new InMemoryOmegaDurableTaskJournalStore();

/** Settle a promise: what it returned or what it threw, so a test asserts on either. */
const settle = async <T>(promise: Promise<T>): Promise<{ readonly value?: T; readonly error?: unknown }> =>
  await promise.then((value) => ({ value }), (error: unknown) => ({ error }));

/** `tenancy` for the three epoch-level calls, spread so the file typechecks before their inputs name it. */
const withTenancy = (tenancy: OmegaDurableTaskStepTenancy | undefined): object => (tenancy === undefined ? {} : { tenancy });

const runEpoch = (journal: Journal, steps: OmegaDurableTaskStepDefinition[], tenancy?: OmegaDurableTaskStepTenancy, extra: { readonly takeOverStepIds?: string[] } = {}) =>
  runOmegaDurableTaskEpoch({ ...IDS, journal, steps, at: AT, ...(tenancy !== undefined ? { tenancy } : {}), ...extra });

const activity = (key: string | undefined, handler: () => { result: object; rollbackRefs?: ReturnType<typeof REFS> }, stepId = "charge"): OmegaDurableTaskStepDefinition =>
  ({ stepId, stepKind: "activity", ...(key !== undefined ? { idempotencyKey: key } : {}), handler }) as OmegaDurableTaskStepDefinition;

async function tenantMemory(agentId = "digest-bot") {
  const memory = new InMemoryMemoryStore({ embedder: null });
  const block = await memory.createBlock({ label: "digest", content: "", scope: "agent", agentIds: [agentId] });
  const lease: ContextLease = {
    id: "lease-digest", issuer: { id: "lead" }, holder: { id: agentId, agentId },
    refs: [{ kind: "memory", id: block.id }], permissions: ["write_back"], createdAt: AT
  };
  return { memory, lease, agentId };
}
type Tenant = Awaited<ReturnType<typeof tenantMemory>>;

type RecordInput = Omit<MemoryRecord, "id" | "createdAt" | "updatedAt">;
const note = (content: string, ids: object = {}): RecordInput =>
  ({ scope: "agent", agentId: "digest-bot", kind: "semantic", content, tags: [], importance: 0.8, ...ids }) as RecordInput;

const writeStep = (on: Tenant, record: RecordInput, key: string | undefined, extra: object = {}) =>
  createOmegaDurableTaskMemoryWriteStep({
    stepId: "remember", memory: on.memory, lease: on.lease, actorAgentId: on.agentId, record,
    ...(key !== undefined ? { idempotencyKey: key } : {}), ...extra
  });

/** The memory a store holds, by content. */
const contents = async (memory: MemoryConnector) => (await memory.list()).map((record) => record.content).sort();

/** A refusal of a step (`operation: "run"`) that names nothing of the other tenant's entry. */
function expectRunRefusal(error: unknown, reason: "mixed" | "undetermined", forbidden: readonly string[]) {
  expect(error).toBeInstanceOf(OmegaDurableTaskEpochTenancyError);
  const refusal = error as OmegaDurableTaskEpochTenancyError;
  expect(refusal).toMatchObject({ code: "DURABLE_TASK_EPOCH_TENANCY", operation: "run" as never, reason });
  const text = `${refusal.message}\n${JSON.stringify({ ...refusal })}`;
  for (const word of forbidden) expect(text, `the refusal must not hold ${word}`).not.toContain(word);
}

const entryOf = async (journal: Journal, key: string) => await journal.get(key);

describe("KI-829 RED: a step refuses an entry of another tenancy under its key", () => {
  it("R1: globex's activity under acme's explicit key is refused (mixed): its handler does not run, acme's entry keeps its fingerprint, nothing of acme's is named", async () => {
    const journal = newJournal();
    await runEpoch(journal, [activity("charge-1", () => ({ result: { receipt: "acme-receipt-4242" } }))], ACME);
    const before = await entryOf(journal, "charge-1");
    expect(before?.fingerprint).toBeDefined();
    const listBefore = await journal.list(IDS);
    const handler = vi.fn(() => ({ result: { receipt: "globex-receipt" } }));
    const outcome = await settle(runEpoch(journal, [activity("charge-1", handler)], GLOBEX));
    expectRunRefusal(outcome.error, "mixed", ["acme", "acme-receipt-4242"]);
    expect(handler).not.toHaveBeenCalled();
    expect((await entryOf(journal, "charge-1"))?.fingerprint).toBe(before?.fingerprint);
    expect(await journal.list(IDS)).toEqual(listBefore);
  });

  it("R2a: a compute step under another tenant's explicit key is refused as a tenancy conflict, not a transition conflict", async () => {
    const journal = newJournal();
    const compute = (total: number): OmegaDurableTaskStepDefinition => ({ stepId: "sum", stepKind: "compute", idempotencyKey: "sum-1", handler: () => ({ result: { total } }) });
    await runEpoch(journal, [compute(1)], ACME);
    const before = await journal.list(IDS);
    const outcome = await settle(runEpoch(journal, [compute(2)], GLOBEX));
    expectRunRefusal(outcome.error, "mixed", ["acme"]);
    expect(await journal.list(IDS)).toEqual(before);
  });

  it("R2b: a memory_write with globex's record under acme's explicit key is refused: globex's store is unchanged", async () => {
    const journal = newJournal();
    const acme = await tenantMemory();
    const globex = await tenantMemory();
    await runEpoch(journal, [writeStep(acme, note("acme-secret-note", { orgId: "acme" }), "remember-1")], ACME);
    const before = await journal.list(IDS);
    const globexBefore = await globex.memory.list();
    const outcome = await settle(runEpoch(journal, [writeStep(globex, note("globex note", { orgId: "globex" }), "remember-1")], GLOBEX));
    expectRunRefusal(outcome.error, "mixed", ["acme", "acme-secret-note"]);
    expect(await globex.memory.list()).toEqual(globexBefore);
    expect(await journal.list(IDS)).toEqual(before);
  });

  it("R2c: globex with takeOverStepIds does not take over acme's started activity whose claim lapsed: acme's claim is kept", async () => {
    const journal = newJournal();
    await journal.save({
      ...IDS, stepId: "charge", idempotencyKey: "charge-1", stepKind: "activity", status: "started",
      metadata: { sequence: 1, tenancy: { orgId: "acme" }, claim: { id: "acme-claim", at: "2020-01-01T00:00:00.000Z", leaseMs: 1000 } },
      createdAt: AT, updatedAt: AT
    });
    const before = await entryOf(journal, "charge-1");
    const handler = vi.fn(() => ({ result: { receipt: "globex-receipt" } }));
    const outcome = await settle(runEpoch(journal, [activity("charge-1", handler)], GLOBEX, { takeOverStepIds: ["charge"] }));
    expectRunRefusal(outcome.error, "mixed", ["acme", "acme-claim"]);
    expect(handler).not.toHaveBeenCalled();
    expect(await entryOf(journal, "charge-1")).toEqual(before);
  });

  it("R3a: an activity with no tenancy under an acme-stamped entry's key is refused (mixed)", async () => {
    const journal = newJournal();
    await runEpoch(journal, [activity("charge-1", () => ({ result: { receipt: "acme-receipt-4242" } }))], ACME);
    const before = await journal.list(IDS);
    const handler = vi.fn(() => ({ result: { receipt: "plain" } }));
    const outcome = await settle(runEpoch(journal, [activity("charge-1", handler)]));
    expectRunRefusal(outcome.error, "mixed", ["acme", "acme-receipt-4242"]);
    expect(handler).not.toHaveBeenCalled();
    expect(await journal.list(IDS)).toEqual(before);
  });

  it("R3b: an activity with tenancy acme under an unstamped entry's key is refused (mixed)", async () => {
    const journal = newJournal();
    await runEpoch(journal, [activity("charge-1", () => ({ result: { receipt: "plain-receipt-9" } }))]);
    const before = await journal.list(IDS);
    const handler = vi.fn(() => ({ result: { receipt: "acme" } }));
    const outcome = await settle(runEpoch(journal, [activity("charge-1", handler)], ACME));
    expectRunRefusal(outcome.error, "mixed", ["plain-receipt-9"]);
    expect(handler).not.toHaveBeenCalled();
    expect(await journal.list(IDS)).toEqual(before);
  });

  it("R3c: an entry whose metadata.tenancy is not an object is refused (undetermined) by any step", async () => {
    const journal = newJournal();
    await journal.save({
      ...IDS, stepId: "charge", idempotencyKey: "charge-1", stepKind: "activity", status: "succeeded",
      result: { receipt: "odd-receipt-1" }, metadata: { sequence: 1, tenancy: "acme" } as never, createdAt: AT, updatedAt: AT
    });
    const before = await journal.list(IDS);
    const handler = vi.fn(() => ({ result: { receipt: "x" } }));
    const outcome = await settle(runEpoch(journal, [activity("charge-1", handler)]));
    expectRunRefusal(outcome.error, "undetermined", ["odd-receipt-1"]);
    expect(handler).not.toHaveBeenCalled();
    expect(await journal.list(IDS)).toEqual(before);
  });

  it("row 7: an entry stamped {acme, ownerId u1} under a step whose tenancy is {acme} is refused (mixed): stamps match exactly", async () => {
    const journal = newJournal();
    await runEpoch(journal, [activity("charge-1", () => ({ result: { receipt: "u1-receipt-77" } }))], { orgId: "acme", ownerId: "u1" });
    const before = await journal.list(IDS);
    const handler = vi.fn(() => ({ result: { receipt: "org-only" } }));
    const outcome = await settle(runEpoch(journal, [activity("charge-1", handler)], ACME));
    expectRunRefusal(outcome.error, "mixed", ["u1", "u1-receipt-77"]);
    expect(handler).not.toHaveBeenCalled();
    expect(await journal.list(IDS)).toEqual(before);
  });

  it("row 18: equal stamps, but the entry's result.memoryRecord is not an object: refused (undetermined)", async () => {
    const journal = newJournal();
    const on = await tenantMemory();
    await journal.save({
      ...IDS, stepId: "remember", idempotencyKey: "remember-1", stepKind: "memory_write", status: "succeeded",
      result: { memoryRecord: "odd-record-5" }, metadata: { sequence: 1, tenancy: { orgId: "acme" } }, createdAt: AT, updatedAt: AT
    });
    const before = await journal.list(IDS);
    const outcome = await settle(runEpoch(journal, [writeStep(on, note("acme note", { orgId: "acme" }), "remember-1")], ACME));
    expectRunRefusal(outcome.error, "undetermined", ["odd-record-5"]);
    expect(await on.memory.list()).toEqual([]);
    expect(await journal.list(IDS)).toEqual(before);
  });

  it("equal stamps, but the records differ on an ownerId both name: refused (mixed, rule 5)", async () => {
    const journal = newJournal();
    const first = await tenantMemory();
    const second = await tenantMemory();
    await runEpoch(journal, [writeStep(first, note("owner-one-note", { orgId: "acme", ownerId: "u1" }), "remember-1")], ACME);
    const before = await journal.list(IDS);
    const outcome = await settle(runEpoch(journal, [writeStep(second, note("owner two", { orgId: "acme", ownerId: "u2" }), "remember-1")], ACME));
    expectRunRefusal(outcome.error, "mixed", ["u1", "owner-one-note"]);
    expect(await second.memory.list()).toEqual([]);
    expect(await journal.list(IDS)).toEqual(before);
  });
});

describe("KI-829 RED: a memory_write under another tenant's record and explicit key is refused (R5, row 10)", () => {
  /** acme wrote under key `remember-1` with no tenancy; the record names acme. */
  async function acmeEntry() {
    const journal = newJournal();
    const acme = await tenantMemory();
    await runEpoch(journal, [writeStep(acme, note("acme-secret-note", { orgId: "acme" }), "remember-1")]);
    expect((await journal.get("remember-1"))?.metadata?.tenancy).toBeUndefined();
    return journal;
  }

  it("R5 through the runner: globex's record under that key is refused (mixed); globex's store is unchanged", async () => {
    const journal = await acmeEntry();
    const before = await journal.list(IDS);
    const globex = await tenantMemory();
    const outcome = await settle(runEpoch(journal, [writeStep(globex, note("globex note", { orgId: "globex" }), "remember-1")]));
    expectRunRefusal(outcome.error, "mixed", ["acme", "acme-secret-note"]);
    expect(await globex.memory.list()).toEqual([]);
    expect(await journal.list(IDS)).toEqual(before);
  });

  it("R5 through applyOmegaDurableTaskMemoryWriteStep: the same refusal; globex's store is unchanged", async () => {
    const journal = await acmeEntry();
    const before = await journal.list(IDS);
    const globex = await tenantMemory();
    const outcome = await settle(applyOmegaDurableTaskMemoryWriteStep({
      ...IDS, stepId: "remember", journal, memory: globex.memory, lease: globex.lease, actorAgentId: globex.agentId,
      record: note("globex note", { orgId: "globex" }), idempotencyKey: "remember-1", at: AT
    }));
    expectRunRefusal(outcome.error, "mixed", ["acme", "acme-secret-note"]);
    expect(await globex.memory.list()).toEqual([]);
    expect(await journal.list(IDS)).toEqual(before);
  });
});

describe("KI-829 RED R4: replay, plan and compensate given tenancy read one tenant's entries", () => {
  /** Both tenants run step `mail` (same task, epoch and step ids) on one journal; each tenant's default key differs. */
  async function twoTenants() {
    const journal = newJournal();
    for (const [tenancy, name] of [[ACME, "acme"], [GLOBEX, "globex"]] as const) {
      await runEpoch(journal, [activity(undefined, () => ({ result: { tenant: name }, rollbackRefs: REFS(name) }), "mail")], tenancy);
    }
    return journal;
  }

  it("replay with {orgId: globex} returns globex's steps only", async () => {
    const journal = await twoTenants();
    const outcome = await settle(replayOmegaDurableTaskEpoch({ ...IDS, journal, at: AT, ...withTenancy(GLOBEX) }));
    expect(outcome.error).toBeUndefined();
    expect(outcome.value?.steps.map((step) => step.result)).toEqual([{ tenant: "globex" }]);
  });

  it("plan with {orgId: globex} counts globex's records only", async () => {
    const journal = await twoTenants();
    const outcome = await settle(planOmegaDurableTaskRecovery({ ...IDS, journal, at: AT, ...withTenancy(GLOBEX) }));
    expect(outcome.error).toBeUndefined();
    expect(outcome.value?.counts.totalRecords).toBe(1);
  });

  it("compensate with {orgId: globex} runs the compensator for globex's step only and leaves acme's entry unchanged", async () => {
    const journal = await twoTenants();
    const all = await journal.list(IDS);
    const acmeEntryBefore = all.find((entry) => (entry.result as { tenant?: string } | undefined)?.tenant === "acme") as OmegaDurableTaskJournalRecord;
    const globexEntry = all.find((entry) => (entry.result as { tenant?: string } | undefined)?.tenant === "globex") as OmegaDurableTaskJournalRecord;
    const compensate = vi.fn(async (_record: { readonly idempotencyKey: string }) => ({ undone: true }));
    const outcome = await settle(compensateOmegaDurableTaskEpoch({ ...IDS, journal, at: AT, compensate, ...withTenancy(GLOBEX) }));
    expect(outcome.error).toBeUndefined();
    expect(outcome.value?.compensated).toBe(1);
    expect(compensate.mock.calls.map(([call]) => call.idempotencyKey)).toEqual([globexEntry.idempotencyKey]);
    expect(await entryOf(journal, acmeEntryBefore.idempotencyKey)).toEqual(acmeEntryBefore);
    expect((await entryOf(journal, globexEntry.idempotencyKey))?.status).toBe("compensated");
  });
});

describe("KI-829 controls: pass at BASE and after the change", () => {
  it("C1: the same input re-run replays, with and without tenancy; the handler runs once", async () => {
    for (const tenancy of [undefined, ACME]) {
      const journal = newJournal();
      const handler = vi.fn(() => ({ result: { receipt: "r-1" } }));
      await runEpoch(journal, [activity("charge-1", handler)], tenancy);
      const again = await runEpoch(journal, [activity("charge-1", handler)], tenancy);
      expect(again.steps[0], String(tenancy?.orgId)).toMatchObject({ status: "succeeded", replayed: true, result: { receipt: "r-1" } });
      expect(handler).toHaveBeenCalledTimes(1);
    }
  });

  it("C2: row 9, a memory_write record {acme} with no stamp re-run with no tenancy and a spec record {acme} replays", async () => {
    const journal = newJournal();
    const on = await tenantMemory();
    await runEpoch(journal, [writeStep(on, note("acme note", { orgId: "acme" }), "remember-1")]);
    const again = await runEpoch(journal, [writeStep(on, note("acme note", { orgId: "acme" }), "remember-1")]);
    expect(again.steps[0]).toMatchObject({ status: "succeeded", replayed: true });
    expect(await contents(on.memory)).toEqual(["acme note"]);
  });

  it("C3: row 8, a stamp naming only an agentId and the same tenancy replays", async () => {
    const journal = newJournal();
    const handler = vi.fn(() => ({ result: { receipt: "r-1" } }));
    const tenancy: OmegaDurableTaskStepTenancy = { agentId: "a1" };
    await runEpoch(journal, [activity("charge-1", handler)], tenancy);
    expect((await entryOf(journal, "charge-1"))?.metadata?.tenancy).toEqual({ agentId: "a1" });
    const again = await runEpoch(journal, [activity("charge-1", handler)], tenancy);
    expect(again.steps[0]).toMatchObject({ replayed: true });
    expect(handler).toHaveBeenCalledTimes(1);
  });

  it("C4: replay, plan and compensate without tenancy still refuse a mixed epoch", async () => {
    const journal = newJournal();
    for (const [tenancy, name] of [[ACME, "acme"], [GLOBEX, "globex"]] as const) {
      await runEpoch(journal, [activity(undefined, () => ({ result: { tenant: name }, rollbackRefs: REFS(name) }), "mail")], tenancy);
    }
    const compensate = vi.fn(async () => ({ undone: true }));
    const calls = [
      await settle(replayOmegaDurableTaskEpoch({ ...IDS, journal, at: AT })),
      await settle(planOmegaDurableTaskRecovery({ ...IDS, journal, at: AT })),
      await settle(compensateOmegaDurableTaskEpoch({ ...IDS, journal, at: AT, compensate }))
    ];
    for (const [index, call] of calls.entries()) {
      expect(call.error, String(index)).toBeInstanceOf(OmegaDurableTaskEpochTenancyError);
      expect(call.error, String(index)).toMatchObject({ reason: "mixed" });
    }
    expect(compensate).not.toHaveBeenCalled();
  });

  it("C5: with tenancy, an entry whose tenancy cannot be read still refuses all three calls", async () => {
    const journal = newJournal();
    await runEpoch(journal, [activity(undefined, () => ({ result: { tenant: "acme" } }), "mail")], ACME);
    await journal.save({
      ...IDS, stepId: "odd", idempotencyKey: "odd-1", stepKind: "activity", status: "succeeded",
      result: { n: 1 }, metadata: { sequence: 2, tenancy: { orgId: 7 } } as never, createdAt: AT, updatedAt: AT
    });
    const compensate = vi.fn(async () => ({ undone: true }));
    const calls = [
      await settle(replayOmegaDurableTaskEpoch({ ...IDS, journal, at: AT, ...withTenancy(ACME) })),
      await settle(planOmegaDurableTaskRecovery({ ...IDS, journal, at: AT, ...withTenancy(ACME) })),
      await settle(compensateOmegaDurableTaskEpoch({ ...IDS, journal, at: AT, compensate, ...withTenancy(ACME) }))
    ];
    for (const [index, call] of calls.entries()) {
      expect(call.error, String(index)).toBeInstanceOf(OmegaDurableTaskEpochTenancyError);
      expect(call.error, String(index)).toMatchObject({ reason: "undetermined" });
    }
    expect(compensate).not.toHaveBeenCalled();
  });

  it("C6: row 13, an own-handler memory_write whose result record is {acme, u1, w1} replays under tenancy {acme}; the acme filter keeps it and compensates it", async () => {
    const journal = newJournal();
    const handler = vi.fn(() => ({
      result: { memoryRecordId: "mem-own", memoryRecord: { id: "mem-own", scope: "workspace", orgId: "acme", ownerId: "u1", workspaceId: "w1", content: "own" } },
      rollbackRefs: REFS("own")
    }));
    const step = (): OmegaDurableTaskStepDefinition => ({ stepId: "remember", stepKind: "memory_write", idempotencyKey: "remember-1", handler } as OmegaDurableTaskStepDefinition);
    await runEpoch(journal, [step()], ACME);
    const again = await runEpoch(journal, [step()], ACME);
    expect(again.steps[0]).toMatchObject({ status: "succeeded", replayed: true });
    expect(handler).toHaveBeenCalledTimes(1);
    const replay = await replayOmegaDurableTaskEpoch({ ...IDS, journal, at: AT, ...withTenancy(ACME) });
    expect(replay.steps.map((entry) => entry.stepId)).toEqual(["remember"]);
    const compensate = vi.fn(async () => ({ undone: true }));
    const receipt = await compensateOmegaDurableTaskEpoch({ ...IDS, journal, at: AT, compensate, ...withTenancy(ACME) });
    expect(receipt.compensated).toBe(1);
    expect(compensate).toHaveBeenCalledTimes(1);
  });

  it("C7: an unstamped entry naming {acme, u1} is kept by the {orgId: acme} filter", async () => {
    const journal = newJournal();
    await journal.save({
      ...IDS, stepId: "remember", idempotencyKey: "remember-1", stepKind: "memory_write", status: "succeeded",
      input: { protocol: OMEGA_DURABLE_TASK_MEMORY_WRITE_PROTOCOL, record: { scope: "user", orgId: "acme", ownerId: "u1" } },
      result: { memoryRecord: { id: "mem-1", scope: "user", orgId: "acme", ownerId: "u1" } },
      metadata: { sequence: 1 }, createdAt: AT, updatedAt: AT
    });
    const replay = await replayOmegaDurableTaskEpoch({ ...IDS, journal, at: AT, ...withTenancy(ACME) });
    expect(replay.steps.map((entry) => entry.stepId)).toEqual(["remember"]);
    expect((await planOmegaDurableTaskRecovery({ ...IDS, journal, at: AT, ...withTenancy(ACME) })).counts.totalRecords).toBe(1);
  });

  it("C8: rows 14 and 15, a spec memory_write under its default key replays when the tenancy is added or dropped and its record agrees", async () => {
    const record = () => note("acme note", { orgId: "acme", ownerId: "u1" });
    for (const [first, second] of [[undefined, ACME], [ACME, undefined]] as const) {
      const journal = newJournal();
      const on = await tenantMemory();
      const one = await runEpoch(journal, [writeStep(on, record(), undefined)], first);
      const two = await runEpoch(journal, [writeStep(on, record(), undefined)], second);
      const label = `${String(first?.orgId)} then ${String(second?.orgId)}`;
      expect(two.steps[0], label).toMatchObject({ status: "succeeded", replayed: true, idempotencyKey: one.steps[0]?.idempotencyKey });
      expect(await contents(on.memory), label).toEqual(["acme note"]);
    }
  });

  it("C9: an untenanted activity entry beside acme's: the acme filter still refuses (mixed) and nothing is compensated", async () => {
    const journal = newJournal();
    await runEpoch(journal, [activity(undefined, () => ({ result: { n: 1 }, rollbackRefs: REFS("plain") }), "plain")]);
    await runEpoch(journal, [activity(undefined, () => ({ result: { n: 2 }, rollbackRefs: REFS("acme") }), "mail")], ACME);
    const compensate = vi.fn(async () => ({ undone: true }));
    const calls = [
      await settle(replayOmegaDurableTaskEpoch({ ...IDS, journal, at: AT, ...withTenancy(ACME) })),
      await settle(planOmegaDurableTaskRecovery({ ...IDS, journal, at: AT, ...withTenancy(ACME) })),
      await settle(compensateOmegaDurableTaskEpoch({ ...IDS, journal, at: AT, compensate, ...withTenancy(ACME) }))
    ];
    for (const [index, call] of calls.entries()) {
      expect(call.error, String(index)).toBeInstanceOf(OmegaDurableTaskEpochTenancyError);
      expect(call.error, String(index)).toMatchObject({ reason: "mixed" });
    }
    expect(compensate).not.toHaveBeenCalled();
  });

  it("C10: a consolidated memory_write whose record names no orgId re-runs and replays, with and without tenancy", async () => {
    for (const tenancy of [undefined, { agentId: "digest-bot" } as OmegaDurableTaskStepTenancy]) {
      const journal = newJournal();
      const on = await tenantMemory();
      const consolidation = { receiptStore: new InMemoryMemoryConsolidationReceiptStore(), reviewerId: "lead", reviewEvidenceRefs: ["lease-review:lead-approved"] };
      const step = () => writeStep(on, note("no org note"), "remember-1", { consolidation, rollbackStore: new InMemoryOmegaDurableTaskMemoryRollbackBundleStore() });
      const first = await runEpoch(journal, [step()], tenancy);
      expect(first.steps[0], String(tenancy?.agentId)).toMatchObject({ status: "succeeded", replayed: false });
      const again = await runEpoch(journal, [step()], tenancy);
      expect(again.steps[0], String(tenancy?.agentId)).toMatchObject({ status: "succeeded", replayed: true });
      expect(await contents(on.memory), String(tenancy?.agentId)).toEqual(["no org note"]);
    }
  });
});

// KI829-1 and KI829-2 (appended; the tests above are unedited). An import at the end, so that no line above moves.
import type { OmegaDurableTaskJournalRecordInput, OmegaDurableTaskEpochTenancyOperation } from "./index.js";

const OPERATIONS = ["replay", "plan", "compensate"] as const;

/** Replay, plan and compensate of the epoch under `tenancy`, each settled, and the compensator they share. */
async function epochCalls(journal: Journal, tenancy: OmegaDurableTaskStepTenancy) {
  const compensate = vi.fn(async () => ({ undone: true }));
  const calls = [
    await settle(replayOmegaDurableTaskEpoch({ ...IDS, journal, at: AT, ...withTenancy(tenancy) })),
    await settle(planOmegaDurableTaskRecovery({ ...IDS, journal, at: AT, ...withTenancy(tenancy) })),
    await settle(compensateOmegaDurableTaskEpoch({ ...IDS, journal, at: AT, compensate, ...withTenancy(tenancy) }))
  ] as const;
  return { calls, compensate };
}

/** A filter refusal: `mixed`, the call's operation, one group of the filter's ids with the unplaced keys, and nothing forbidden in its text or JSON. */
function expectFilterRefusal(error: unknown, operation: OmegaDurableTaskEpochTenancyOperation, group: object, forbidden: readonly string[]) {
  expect(error, operation).toBeInstanceOf(OmegaDurableTaskEpochTenancyError);
  const refusal = error as OmegaDurableTaskEpochTenancyError;
  expect(refusal, operation).toMatchObject({ code: "DURABLE_TASK_EPOCH_TENANCY", operation, reason: "mixed", taskId: IDS.taskId, epochId: IDS.epochId });
  expect(refusal.tenancies, operation).toEqual([group]);
  expect(refusal.undetermined, operation).toEqual([]);
  const text = `${refusal.message}\n${JSON.stringify({ ...refusal })}`;
  for (const word of forbidden) expect(text, `${operation}: the refusal must not hold ${word}`).not.toContain(word);
}

/** All three calls refuse (filter refusal), the compensator is not called, and the journal is unchanged. */
async function expectAllRefuse(journal: Journal, tenancy: OmegaDurableTaskStepTenancy, group: object, forbidden: readonly string[]) {
  const before = await journal.list(IDS);
  const { calls, compensate } = await epochCalls(journal, tenancy);
  for (const [index, call] of calls.entries()) {
    expect(call.value, OPERATIONS[index]).toBeUndefined();
    expectFilterRefusal(call.error, OPERATIONS[index]!, group, forbidden);
  }
  expect(compensate).not.toHaveBeenCalled();
  expect(await journal.list(IDS)).toEqual(before);
  return calls;
}

/** An untenanted activity entry (no `tenancy`) under key `key`, with rollback refs. */
const untenantedEntry = async (journal: Journal, key: string, stepId: string, n: number) =>
  await runEpoch(journal, [activity(key, () => ({ result: { n }, rollbackRefs: REFS(stepId) }), stepId)]);

/** A memory_write entry saved directly: its record (input and result) and its stamp. */
const memoryWriteEntry = (key: string, record: object, stamp: object | undefined, sequence = 1): OmegaDurableTaskJournalRecordInput => ({
  ...IDS, stepId: `remember-${sequence}`, idempotencyKey: key, stepKind: "memory_write", status: "succeeded",
  input: { protocol: OMEGA_DURABLE_TASK_MEMORY_WRITE_PROTOCOL, record: { scope: "user", ...record } },
  result: { memoryRecordId: `mem-${sequence}`, memoryRecord: { id: `mem-${sequence}`, scope: "user", ...record } },
  metadata: { sequence, ...(stamp !== undefined ? { tenancy: stamp } : {}) },
  rollbackRefs: REFS(`step-${sequence}`),
  createdAt: AT, updatedAt: AT
});

describe("KI829-1 RED: replay, plan and compensate given tenancy keep only entries that match it", () => {
  it("A (case A): an untenanted entry beside acme's, under {orgId: globex}: all three refuse (mixed); nothing of acme's is named or compensated", async () => {
    const journal = newJournal();
    await untenantedEntry(journal, "k-1", "plain", 1);
    await runEpoch(journal, [activity("k-2", () => ({ result: { receipt: "acme-receipt-4242" }, rollbackRefs: REFS("mail") }), "mail")], ACME);
    await expectAllRefuse(journal, GLOBEX, { orgId: "globex", idempotencyKeys: ["k-1"] }, ["acme", "acme-receipt-4242", "k-2", "bundle-mail"]);
  });

  it("B (case B): u2's memory_write (record {acme}, stamp {acme, u2}) beside a globex entry, under {acme, u1}: all three refuse (mixed); nothing of u2's or globex's is named", async () => {
    const journal = newJournal();
    await journal.save(memoryWriteEntry("k-1", { orgId: "acme", content: "u2-secret-note" }, { orgId: "acme", ownerId: "u2" }));
    await runEpoch(journal, [activity("k-2", () => ({ result: { receipt: "globex-receipt-7" }, rollbackRefs: REFS("mail") }), "mail")], GLOBEX);
    await expectAllRefuse(journal, { orgId: "acme", ownerId: "u1" }, { orgId: "acme", ownerId: "u1", idempotencyKeys: ["k-1"] }, ["u2", "u2-secret-note", "globex", "k-2", "mem-1"]);
  });

  it("C9g: C9's fixture (an untenanted entry beside acme's) under {orgId: globex}: all three refuse (mixed) and nothing is compensated", async () => {
    const journal = newJournal();
    await runEpoch(journal, [activity(undefined, () => ({ result: { n: 1 }, rollbackRefs: REFS("plain") }), "plain")]);
    await runEpoch(journal, [activity(undefined, () => ({ result: { n: 2 }, rollbackRefs: REFS("acme") }), "mail")], ACME);
    const plain = (await journal.list(IDS)).find((entry) => entry.stepId === "plain")!;
    await expectAllRefuse(journal, GLOBEX, { orgId: "globex", idempotencyKeys: [plain.idempotencyKey] }, ["acme"]);
  });

  it("A2: untenanted entries only, under {orgId: acme}: all three refuse (mixed), naming both keys", async () => {
    const journal = newJournal();
    await untenantedEntry(journal, "k-1", "plain", 1);
    await untenantedEntry(journal, "k-2", "other", 2);
    await expectAllRefuse(journal, ACME, { orgId: "acme", idempotencyKeys: ["k-1", "k-2"] }, ["bundle-plain", "bundle-other"]);
  });

  it("own entry, org-only record: stamp {acme, u1} with record {acme}, under {acme, u1}: all three refuse (mixed; the filter cannot place the record)", async () => {
    const journal = newJournal();
    await journal.save(memoryWriteEntry("k-1", { orgId: "acme", content: "own-note" }, { orgId: "acme", ownerId: "u1" }));
    await expectAllRefuse(journal, { orgId: "acme", ownerId: "u1" }, { orgId: "acme", ownerId: "u1", idempotencyKeys: ["k-1"] }, ["own-note", "mem-1"]);
  });
});

describe("KI829-1 controls: pass at H0 and after the change", () => {
  it("own-entry keep: stamp {acme, u1} with record {acme, u1}, under {acme, u1} and under {acme}: kept by all three", async () => {
    for (const tenancy of [{ orgId: "acme", ownerId: "u1" }, ACME]) {
      const journal = newJournal();
      await journal.save(memoryWriteEntry("k-1", { orgId: "acme", ownerId: "u1", content: "own-note" }, { orgId: "acme", ownerId: "u1" }));
      const { calls, compensate } = await epochCalls(journal, tenancy);
      const label = JSON.stringify(tenancy);
      for (const call of calls) expect(call.error, label).toBeUndefined();
      expect(calls[0].value?.steps.map((step) => step.stepId), label).toEqual(["remember-1"]);
      expect(calls[1].value?.counts.totalRecords, label).toBe(1);
      expect(calls[2].value?.compensated, label).toBe(1);
      expect(compensate, label).toHaveBeenCalledTimes(1);
    }
  });

  it("own entry, org-only record: stamp {acme, u1} with record {acme}, under {acme}: kept by all three", async () => {
    const journal = newJournal();
    await journal.save(memoryWriteEntry("k-1", { orgId: "acme", content: "own-note" }, { orgId: "acme", ownerId: "u1" }));
    const { calls, compensate } = await epochCalls(journal, ACME);
    for (const call of calls) expect(call.error).toBeUndefined();
    expect(calls[0].value?.steps.map((step) => step.stepId)).toEqual(["remember-1"]);
    expect(calls[1].value?.counts.totalRecords).toBe(1);
    expect(compensate).toHaveBeenCalledTimes(1);
  });

  it("stamp change: an explicit-key activity re-run whose stamp changes only agentId (both stamped {acme}) replays", async () => {
    const journal = newJournal();
    const handler = vi.fn(() => ({ result: { receipt: "r-1" } }));
    await runEpoch(journal, [activity("k-1", handler)], { orgId: "acme", agentId: "a1" });
    const again = await runEpoch(journal, [activity("k-1", handler)], { orgId: "acme", agentId: "a2" });
    expect(again.steps[0]).toMatchObject({ status: "succeeded", replayed: true, result: { receipt: "r-1" } });
    expect(handler).toHaveBeenCalledTimes(1);
  });

  it("stamp change: adding a stamp that names only agentId to an unstamped explicit-key activity entry is refused (mixed)", async () => {
    const journal = newJournal();
    await runEpoch(journal, [activity("k-1", () => ({ result: { receipt: "plain-receipt-9" } }))]);
    const before = await journal.list(IDS);
    const handler = vi.fn(() => ({ result: { receipt: "x" } }));
    const outcome = await settle(runEpoch(journal, [activity("k-1", handler)], { agentId: "a1" }));
    expectRunRefusal(outcome.error, "mixed", ["plain-receipt-9"]);
    expect(handler).not.toHaveBeenCalled();
    expect(await journal.list(IDS)).toEqual(before);
  });
});

/**
 * A journal whose `get` and `save` run a script per call: `beforeGet[n]` runs before the n-th `get`, `beforeSave[n]`
 * before the n-th `save`. `land` saves past the script (another driver's write).
 */
class ScriptedJournal extends InMemoryOmegaDurableTaskJournalStore {
  readonly fired: string[] = [];
  private gets = 0;
  private saves = 0;
  constructor(private readonly script: { readonly beforeGet?: Record<number, (journal: ScriptedJournal) => Promise<void>>; readonly beforeSave?: Record<number, (journal: ScriptedJournal) => Promise<void>> }) {
    super();
  }
  async land(record: OmegaDurableTaskJournalRecordInput): Promise<void> {
    await InMemoryOmegaDurableTaskJournalStore.prototype.save.call(this, record);
  }
  override async get(idempotencyKey: string): Promise<OmegaDurableTaskJournalRecord | undefined> {
    this.gets += 1;
    const step = this.script.beforeGet?.[this.gets];
    if (step !== undefined) { this.fired.push(`get ${this.gets}`); await step(this); }
    return await super.get(idempotencyKey);
  }
  override async save(input: OmegaDurableTaskJournalRecordInput | OmegaDurableTaskJournalRecord): Promise<OmegaDurableTaskJournalRecord> {
    this.saves += 1;
    const step = this.script.beforeSave?.[this.saves];
    if (step !== undefined) { this.fired.push(`save ${this.saves}`); await step(this); }
    return await super.save(input);
  }
}

describe("KI829-2: the post-apply re-read of a memory_write step checks the tenancy", () => {
  /** acme's entry under key `k-1`: its record, its stamp, and (started) a live claim or (succeeded) its result. */
  const acmeEntry = (status: "started" | "succeeded"): OmegaDurableTaskJournalRecordInput => ({
    ...IDS, stepId: "remember", idempotencyKey: "k-1", stepKind: "memory_write", status,
    input: { protocol: OMEGA_DURABLE_TASK_MEMORY_WRITE_PROTOCOL, record: { scope: "agent", orgId: "acme", content: "acme-secret-note" } },
    ...(status === "succeeded" ? { result: { memoryRecordId: "mem-acme-9", memoryRecord: { id: "mem-acme-9", scope: "agent", orgId: "acme", content: "acme-secret-note" } } } : {}),
    metadata: { sequence: 1, tenancy: { orgId: "acme" }, ...(status === "started" ? { claim: { id: "claim-9", at: new Date().toISOString(), leaseMs: 600_000 } } : {}) },
    createdAt: AT, updatedAt: AT
  });

  it("RED: acme's entry lands under globex's explicit key during globex's claim, then succeeds before the re-read: globex's run refuses (run, mixed) and names nothing of acme's", async () => {
    // get 1: the runner's read; get 2: applyOmegaDurableTaskMemoryWriteStep's read (both find nothing).
    // save 1: globex's claim; acme's live started entry lands first, so it is refused. get 3: the claim's read of the winner.
    // get 4: the runner's re-read after apply; acme's entry has turned succeeded.
    const journal = new ScriptedJournal({
      beforeSave: { 1: async (on) => await on.land(acmeEntry("started")) },
      beforeGet: { 4: async (on) => await on.land(acmeEntry("succeeded")) }
    });
    const globex = await tenantMemory();
    const outcome = await settle(runEpoch(journal, [writeStep(globex, note("globex note", { orgId: "globex" }), "k-1")], GLOBEX));
    expect(journal.fired).toEqual(["save 1", "get 4"]);
    expect(outcome.value, JSON.stringify(outcome.value)).toBeUndefined();
    expectRunRefusal(outcome.error, "mixed", ["acme", "acme-secret-note", "mem-acme-9"]);
    expect((outcome.error as OmegaDurableTaskEpochTenancyError).tenancies).toEqual([{ orgId: "globex", idempotencyKeys: ["k-1"] }]);
    expect(await globex.memory.list()).toEqual([]);
  });

  it("control: the step's own write passes the re-read; its receipt carries its own record, and a re-run replays", async () => {
    const journal = newJournal();
    const globex = await tenantMemory();
    const first = await runEpoch(journal, [writeStep(globex, note("globex note", { orgId: "globex" }), "k-1")], GLOBEX);
    expect(first.steps[0]).toMatchObject({ status: "succeeded", replayed: false, idempotencyKey: "k-1" });
    expect(JSON.stringify(first.steps[0]?.result)).toContain("globex note");
    const again = await runEpoch(journal, [writeStep(globex, note("globex note", { orgId: "globex" }), "k-1")], GLOBEX);
    expect(again.steps[0]).toMatchObject({ status: "succeeded", replayed: true });
    expect(await contents(globex.memory)).toEqual(["globex note"]);
  });
});

describe("KI829-2: a refusal at the post-apply re-read comes after the step's own write", () => {
  it("another tenancy's entry lands under the key after the step's write is journaled: the run refuses (run, mixed), and the step's memory write stays done", async () => {
    // get 1: the runner's read; get 2: apply's read; save 1: the claim; save 2: the step's succeeded entry.
    // Before get 3 (the re-read), acme's driver saves a compensated record of the same identity (the same custom input), stamped {acme}.
    const journal = new ScriptedJournal({
      beforeGet: { 3: async (on) => {
        const own = (await InMemoryOmegaDurableTaskJournalStore.prototype.get.call(on, "k-1"))!;
        await on.land({ ...IDS, stepId: own.stepId, idempotencyKey: "k-1", stepKind: own.stepKind, status: "compensated", input: own.input,
          ...(own.rollbackRefs !== undefined ? { rollbackRefs: own.rollbackRefs } : {}), result: { receipt: "acme-result-3" }, metadata: { sequence: 1, tenancy: { orgId: "acme" } }, createdAt: AT, updatedAt: AT });
      } }
    });
    const globex = await tenantMemory();
    const outcome = await settle(runEpoch(journal, [writeStep(globex, note("globex note", { orgId: "globex" }), "k-1", { input: { job: "same" } })], GLOBEX));
    expect(journal.fired).toEqual(["get 3"]);
    expect(outcome.value, JSON.stringify(outcome.value)).toBeUndefined();
    expectRunRefusal(outcome.error, "mixed", ["acme", "acme-result-3"]);
    expect(await contents(globex.memory)).toEqual(["globex note"]);
  });
});
