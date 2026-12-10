/**
 * KI-829 R1, R2 and R4: a partial tenancy narrows the replay, plan and compensate filter; it does not disable it.
 *
 * RED tests (R1-*, R2-*, R4-*) fail at 9ae47b50 by assertion: a `tenancy` that names no organization, owner or
 * workspace (only `agentId`, `sessionId` or `scope`, or an `orgId` of `null`) read every tenant's entries there, the
 * run check let a record that names no organization match one that names an organization, and the refusals named
 * other tenancies' keys, step ids and owner ids. Controls (C-*) pass at 9ae47b50 and after the change.
 *
 * `tenancy` is passed to replay, plan and compensate through a spread, as in durable-task-tenant-reads.test.ts.
 */
import { describe, expect, it, vi } from "vitest";
import {
  InMemoryMemoryStore,
  InMemoryOmegaDurableTaskJournalStore,
  OMEGA_DURABLE_TASK_MEMORY_WRITE_PROTOCOL,
  OmegaDurableTaskEpochTenancyError,
  compensateOmegaDurableTaskEpoch,
  createOmegaDurableTaskMemoryWriteStep,
  planOmegaDurableTaskRecovery,
  replayOmegaDurableTaskEpoch,
  runOmegaDurableTaskEpoch,
  type ContextLease,
  type MemoryRecord,
  type OmegaDurableTaskJournalRecord,
  type OmegaDurableTaskJournalRecordInput,
  type OmegaDurableTaskStepDefinition,
  type OmegaDurableTaskStepTenancy
} from "./index.js";

const AT = "2026-11-25T06:00:00.000Z";
const IDS = { taskId: "nightly-close", epochId: "2026-11-25" } as const;
const ACME: OmegaDurableTaskStepTenancy = { orgId: "acme" };
const REFS = (name: string) => ({ rollbackBundleId: `bundle-${name}`, rollbackSnapshotId: `snapshot-${name}`, memoryRecordIds: [`mem-${name}`] });

type Journal = InMemoryOmegaDurableTaskJournalStore;
const newJournal = (): Journal => new InMemoryOmegaDurableTaskJournalStore();

const settle = async <T>(promise: Promise<T>): Promise<{ readonly value?: T; readonly error?: unknown }> =>
  await promise.then((value) => ({ value }), (error: unknown) => ({ error }));

const runEpoch = (journal: Journal, steps: OmegaDurableTaskStepDefinition[], tenancy?: OmegaDurableTaskStepTenancy) =>
  runOmegaDurableTaskEpoch({ ...IDS, journal, steps, at: AT, ...(tenancy !== undefined ? { tenancy } : {}) });

const activity = (key: string | undefined, handler: () => { result: object; rollbackRefs?: ReturnType<typeof REFS> }, stepId = "charge"): OmegaDurableTaskStepDefinition =>
  ({ stepId, stepKind: "activity", ...(key !== undefined ? { idempotencyKey: key } : {}), handler }) as OmegaDurableTaskStepDefinition;

/** A memory_write entry saved directly: its record (input and result) and its stamp. */
const memoryWriteEntry = (key: string, record: object, stamp: object | undefined, sequence = 1, stepId = `remember-${sequence}`): OmegaDurableTaskJournalRecordInput => ({
  ...IDS, stepId, idempotencyKey: key, stepKind: "memory_write", status: "succeeded",
  input: { protocol: OMEGA_DURABLE_TASK_MEMORY_WRITE_PROTOCOL, record: { scope: "user", ...record } },
  result: { memoryRecordId: `mem-${sequence}`, memoryRecord: { id: `mem-${sequence}`, scope: "user", ...record } },
  metadata: { sequence, ...(stamp !== undefined ? { tenancy: stamp } : {}) },
  rollbackRefs: REFS(`step-${sequence}`),
  createdAt: AT, updatedAt: AT
});

/** Replay, plan and compensate of the epoch under `tenancy`, each settled, and the compensator they share. */
async function epochCalls(journal: Journal, tenancy: object) {
  const compensate = vi.fn(async (_record: OmegaDurableTaskJournalRecord) => ({ undone: true }));
  const calls = [
    await settle(replayOmegaDurableTaskEpoch({ ...IDS, journal, at: AT, ...{ tenancy } })),
    await settle(planOmegaDurableTaskRecovery({ ...IDS, journal, at: AT, ...{ tenancy } })),
    await settle(compensateOmegaDurableTaskEpoch({ ...IDS, journal, at: AT, compensate, ...{ tenancy } }))
  ] as const;
  return { calls, compensate };
}

/**
 * An all-acme epoch: an activity run with `tenancy: {orgId: acme}` (receipt and rollback refs of acme's), and a
 * memory_write entry whose record and stamp name acme.
 */
async function acmeEpoch(): Promise<{ journal: Journal; acmeKeys: string[] }> {
  const journal = newJournal();
  await runEpoch(journal, [activity("k-acme-charge", () => ({ result: { receipt: "acme-receipt-4242" }, rollbackRefs: REFS("acme-charge") }), "acme-charge")], ACME);
  await journal.save(memoryWriteEntry("k-acme-note", { orgId: "acme", content: "acme-secret-note" }, { orgId: "acme" }, 2));
  return { journal, acmeKeys: ["k-acme-charge", "k-acme-note"] };
}

/**
 * Under `tenancy`, no call hands out anything of acme's: replay and plan are refused or read none of acme's entries,
 * compensate is refused or calls the compensator for none of them, and no acme entry is saved compensated.
 */
async function expectNothingOfAcme(tenancy: object) {
  const { journal, acmeKeys } = await acmeEpoch();
  const before = await journal.list(IDS);
  const { calls, compensate } = await epochCalls(journal, tenancy);
  const [replay, plan, compensation] = calls;
  const label = JSON.stringify(tenancy);
  const replayText = JSON.stringify(replay.value ?? {});
  for (const word of ["acme-receipt-4242", "acme-secret-note", "bundle-acme-charge", "bundle-step-2", ...acmeKeys]) {
    expect(replayText, `${label} replay: must not return ${word}`).not.toContain(word);
  }
  expect(replay.value?.steps ?? [], `${label} replay steps`).toEqual([]);
  expect(plan.value?.counts.totalRecords ?? 0, `${label} plan counts`).toBe(0);
  expect(JSON.stringify(plan.value ?? {}), `${label} plan`).not.toContain("acme-charge");
  const handed = compensate.mock.calls.map(([record]) => JSON.stringify(record));
  expect(handed, `${label} compensate: no acme entry handed to the compensator`).toEqual([]);
  expect(compensation.value?.compensated ?? 0, `${label} compensated`).toBe(0);
  const after = await journal.list(IDS);
  expect(after.filter((entry) => entry.status === "compensated").map((entry) => entry.idempotencyKey), `${label} saved compensated`).toEqual([]);
  expect(after, `${label} journal unchanged`).toEqual(before);
}

describe("KI829-R1 RED: a tenancy that names no organization, owner or workspace reads none of acme's entries", () => {
  it("R1-agentId: tenancy {agentId} over an all-acme epoch: replay, plan and compensate hand out nothing of acme's, and no acme entry is saved compensated", async () => {
    await expectNothingOfAcme({ agentId: "digest-bot" });
  });

  it("R1-sessionId: tenancy {sessionId} over an all-acme epoch: replay, plan and compensate hand out nothing of acme's", async () => {
    await expectNothingOfAcme({ sessionId: "session-7" });
  });

  it("R1-scope: tenancy {scope} over an all-acme epoch: replay, plan and compensate hand out nothing of acme's", async () => {
    await expectNothingOfAcme({ scope: "user" });
  });

  it("R1-nullOrg: tenancy {orgId: null} over an all-acme epoch: replay, plan and compensate hand out nothing of acme's", async () => {
    await expectNothingOfAcme({ orgId: null });
  });
});

async function tenantMemory(agentId = "digest-bot") {
  const memory = new InMemoryMemoryStore({ embedder: null });
  const block = await memory.createBlock({ label: "digest", content: "", scope: "agent", agentIds: [agentId] });
  const lease: ContextLease = {
    id: "lease-digest", issuer: { id: "lead" }, holder: { id: agentId, agentId },
    refs: [{ kind: "memory", id: block.id }], permissions: ["write_back"], createdAt: AT
  };
  return { memory, lease, agentId };
}

type RecordInput = Omit<MemoryRecord, "id" | "createdAt" | "updatedAt">;
const note = (content: string, ids: object = {}): RecordInput =>
  ({ scope: "agent", agentId: "digest-bot", kind: "semantic", content, tags: [], importance: 0.8, ...ids }) as RecordInput;

/** A memory_write step under explicit key `key`, run without `tenancy` (its entry carries no stamp). */
async function writeUnder(key: string, record: RecordInput, journal: Journal) {
  const on = await tenantMemory();
  const step = createOmegaDurableTaskMemoryWriteStep({ stepId: "remember", memory: on.memory, lease: on.lease, actorAgentId: on.agentId, record, idempotencyKey: key });
  return { outcome: await settle(runEpoch(journal, [step])), memory: on.memory };
}

describe("KI829-R2 RED: with neither side stamped, a record that names no organization does not match one that names an organization", () => {
  it("R2-a: an unstamped entry whose record names acme, under a step whose record names no organization: refused (run, mixed); nothing written", async () => {
    const journal = newJournal();
    await journal.save(memoryWriteEntry("k-shared", { orgId: "acme", content: "acme-secret-note" }, undefined));
    const before = await journal.list(IDS);
    const { outcome, memory } = await writeUnder("k-shared", note("plain-note"), journal);
    expect(outcome.value, "the step must not replay acme's entry").toBeUndefined();
    expect(outcome.error).toBeInstanceOf(OmegaDurableTaskEpochTenancyError);
    expect(outcome.error).toMatchObject({ operation: "run", reason: "mixed" });
    expect(`${(outcome.error as Error).message}\n${JSON.stringify({ ...(outcome.error as object) })}`).not.toContain("acme");
    expect(await memory.list()).toEqual([]);
    expect(await journal.list(IDS)).toEqual(before);
  });

  it("R2-b: an unstamped entry whose record names no organization, under a step whose record names acme: refused (run, mixed); nothing written", async () => {
    const journal = newJournal();
    await journal.save(memoryWriteEntry("k-shared", { content: "plain-secret-note" }, undefined));
    const before = await journal.list(IDS);
    const { outcome, memory } = await writeUnder("k-shared", note("acme-note", { orgId: "acme" }), journal);
    expect(outcome.value, "the step must not replay the untenanted entry").toBeUndefined();
    expect(outcome.error).toBeInstanceOf(OmegaDurableTaskEpochTenancyError);
    expect(outcome.error).toMatchObject({ operation: "run", reason: "mixed" });
    expect(await memory.list()).toEqual([]);
    expect(await journal.list(IDS)).toEqual(before);
  });
});

/** The message of the refusal each call throws under `tenancy` (each must refuse). */
async function refusalMessages(journal: Journal, tenancy: object): Promise<string[]> {
  const { calls, compensate } = await epochCalls(journal, tenancy);
  expect(compensate).not.toHaveBeenCalled();
  return calls.map((call, index) => {
    expect(call.error, `call ${index}`).toBeInstanceOf(OmegaDurableTaskEpochTenancyError);
    return (call.error as Error).message;
  });
}

describe("KI829-R4 RED: a replay, plan or compensate refusal message names no other tenancy's key, step id or owner id", () => {
  it("R4-filter: the filter {orgId: acme} cannot place two untenanted entries: the message gives a count, not their keys", async () => {
    const journal = newJournal();
    await runEpoch(journal, [activity("k-plain-secret-1", () => ({ result: { n: 1 } }), "plain-step-1")]);
    await runEpoch(journal, [activity("k-plain-secret-2", () => ({ result: { n: 2 } }), "plain-step-2")]);
    for (const message of await refusalMessages(journal, ACME)) {
      for (const word of ["k-plain-secret-1", "k-plain-secret-2", "plain-step-1", "plain-step-2"]) expect(message, word).not.toContain(word);
      expect(message).toContain("2 journal entries");
    }
  });

  it("R4-owners: acme's entries of owners u-ada-secret and u-bob-secret, under {orgId: acme}: the message names neither owner, nor a key", async () => {
    const journal = newJournal();
    await journal.save(memoryWriteEntry("k-ada", { orgId: "acme", ownerId: "u-ada-secret", content: "ada" }, { orgId: "acme" }, 1, "ada-step"));
    await journal.save(memoryWriteEntry("k-bob", { orgId: "acme", ownerId: "u-bob-secret", content: "bob" }, { orgId: "acme" }, 2, "bob-step"));
    for (const message of await refusalMessages(journal, ACME)) {
      for (const word of ["u-ada-secret", "u-bob-secret", "k-ada", "k-bob", "ada-step", "bob-step"]) expect(message, word).not.toContain(word);
    }
  });

  it("R4-undetermined: an entry whose metadata.tenancy is not an object, under {orgId: acme}: the message gives a count, not its step id or key", async () => {
    const journal = newJournal();
    await journal.save({ ...memoryWriteEntry("k-odd-secret", { orgId: "acme", content: "odd" }, undefined, 1, "odd-step-secret"), metadata: { tenancy: "acme" } });
    for (const message of await refusalMessages(journal, ACME)) {
      for (const word of ["k-odd-secret", "odd-step-secret"]) expect(message, word).not.toContain(word);
      expect(message).toContain("1 journal entry");
    }
  });
});

describe("KI829-R1 controls: pass at 9ae47b50 and after the change", () => {
  it("C-agentId-own: tenancy {agentId} over its own untenanted entries: replay, plan and compensate read them", async () => {
    const journal = newJournal();
    await runEpoch(journal, [activity(undefined, () => ({ result: { receipt: "own-1" }, rollbackRefs: REFS("own") }), "own")], { agentId: "digest-bot" });
    await runEpoch(journal, [activity(undefined, () => ({ result: { receipt: "plain-2" }, rollbackRefs: REFS("plain") }), "plain")]);
    const { calls, compensate } = await epochCalls(journal, { agentId: "digest-bot" });
    for (const call of calls) expect(call.error).toBeUndefined();
    expect(calls[0].value?.steps.map((step) => step.result)).toEqual([{ receipt: "own-1" }, { receipt: "plain-2" }]);
    expect(calls[1].value?.counts.totalRecords).toBe(2);
    expect(calls[2].value?.compensated).toBe(2);
    expect(compensate).toHaveBeenCalledTimes(2);
  });

  it("C-acme-full: tenancy {orgId: acme} over the all-acme epoch: replay, plan and compensate read both of acme's entries", async () => {
    const { journal, acmeKeys } = await acmeEpoch();
    const { calls, compensate } = await epochCalls(journal, ACME);
    for (const call of calls) expect(call.error).toBeUndefined();
    expect(calls[0].value?.steps.map((step) => step.idempotencyKey).sort()).toEqual(acmeKeys);
    expect(calls[1].value?.counts.totalRecords).toBe(2);
    expect(calls[2].value?.compensated).toBe(2);
    expect(compensate.mock.calls.map(([record]) => record.idempotencyKey).sort()).toEqual(acmeKeys);
  });

  it("C-run-stamps: an explicit-key activity stamped {acme}, re-run with {orgId: globex}: refused (run, mixed) with the same message; the handler does not run", async () => {
    const journal = newJournal();
    await runEpoch(journal, [activity("k-1", () => ({ result: { receipt: "acme-receipt-1" } }))], ACME);
    const before = await journal.list(IDS);
    const handler = vi.fn(() => ({ result: { receipt: "x" } }));
    const outcome = await settle(runEpoch(journal, [activity("k-1", handler)], { orgId: "globex" }));
    expect(outcome.error).toBeInstanceOf(OmegaDurableTaskEpochTenancyError);
    expect(outcome.error).toMatchObject({ operation: "run", reason: "mixed", tenancies: [{ orgId: "globex", idempotencyKeys: ["k-1"] }], undetermined: [] });
    expect((outcome.error as Error).message).toBe(
      "Refusing to run a step of durable task nightly-close epoch 2026-11-25: the entry under key k-1 belongs to another tenancy than this step's (organization globex), so nothing was run, claimed or saved. " +
      "Give each tenant its own journal, or its own idempotency keys, and name the same tenancy on every run of a step."
    );
    expect(handler).not.toHaveBeenCalled();
    expect(await journal.list(IDS)).toEqual(before);
  });
});

describe("KI829-R2 RED: the run check's record rule is the filter's positive match", () => {
  it("R2-c: an unstamped entry whose record names only acme, under a step of {acme, u1} whose record names u1: refused (run, mixed); nothing of the entry's is handed out", async () => {
    const journal = newJournal();
    await journal.save(memoryWriteEntry("k-shared", { orgId: "acme", content: "u2-secret-note" }, undefined));
    const before = await journal.list(IDS);
    const on = await tenantMemory();
    const step = createOmegaDurableTaskMemoryWriteStep({ stepId: "remember", memory: on.memory, lease: on.lease, actorAgentId: on.agentId, record: note("u1-note", { orgId: "acme", ownerId: "u1" }), idempotencyKey: "k-shared" });
    const outcome = await settle(runEpoch(journal, [step], { orgId: "acme", ownerId: "u1" }));
    expect(outcome.value, "the step must not replay the entry").toBeUndefined();
    expect(outcome.error).toBeInstanceOf(OmegaDurableTaskEpochTenancyError);
    expect(outcome.error).toMatchObject({ operation: "run", reason: "mixed" });
    expect(`${(outcome.error as Error).message}\n${JSON.stringify({ ...(outcome.error as object) })}`).not.toContain("u2-secret-note");
    expect(await on.memory.list()).toEqual([]);
    expect(await journal.list(IDS)).toEqual(before);
  });
});

describe("KI829-R2 RED (refute pass): the run check reads what the entry names when its records say nothing or disagree", () => {
  it("R2-d: an unstamped activity entry (names no organization) under a step whose record names acme: refused (run, mixed); its result is not handed out", async () => {
    const journal = newJournal();
    await runEpoch(journal, [activity("k-shared", () => ({ result: { secret: "untenanted-card-4242" } }), "other")]);
    const before = await journal.list(IDS);
    const { outcome, memory } = await writeUnder("k-shared", note("acme-note", { orgId: "acme" }), journal);
    expect(outcome.value, "the step must not replay the activity entry").toBeUndefined();
    expect(outcome.error).toBeInstanceOf(OmegaDurableTaskEpochTenancyError);
    expect(outcome.error).toMatchObject({ operation: "run", reason: "mixed" });
    expect(`${(outcome.error as Error).message}\n${JSON.stringify({ ...(outcome.error as object) })}`).not.toContain("untenanted-card-4242");
    expect(await memory.list()).toEqual([]);
    expect(await journal.list(IDS)).toEqual(before);
  });

  it("R2-e: an entry stamped {acme} whose memory_write record names globex, under an acme activity step with the same stamp: refused (run, mixed)", async () => {
    const journal = newJournal();
    await journal.save(memoryWriteEntry("k-shared", { orgId: "globex", content: "globex-secret-note" }, { orgId: "acme" }));
    const before = await journal.list(IDS);
    const handler = vi.fn(() => ({ result: { receipt: "x" } }));
    const outcome = await settle(runEpoch(journal, [activity("k-shared", handler)], ACME));
    expect(outcome.value, "the step must not replay the entry").toBeUndefined();
    expect(outcome.error).toBeInstanceOf(OmegaDurableTaskEpochTenancyError);
    expect(outcome.error).toMatchObject({ operation: "run", reason: "mixed" });
    expect(`${(outcome.error as Error).message}\n${JSON.stringify({ ...(outcome.error as object) })}`).not.toContain("globex");
    expect(handler).not.toHaveBeenCalled();
    expect(await journal.list(IDS)).toEqual(before);
  });
});

describe("KI829-R1 (refute pass): the filter reads the tenancy's ids by rule R, as the step key does", () => {
  it("R1-proxy RED: a tenancy Proxy that answers orgId only through its get trap is refused (TypeError) by replay, plan and compensate; nothing is compensated", async () => {
    const { journal } = await acmeEpoch();
    const before = await journal.list(IDS);
    const trapOnly = new Proxy({}, { get: (_target, key) => (key === "orgId" ? "acme" : undefined) });
    const { calls, compensate } = await epochCalls(journal, trapOnly);
    for (const call of calls) {
      expect(call.value).toBeUndefined();
      expect(call.error).toBeInstanceOf(TypeError);
    }
    expect(compensate).not.toHaveBeenCalled();
    expect(await journal.list(IDS)).toEqual(before);
  });

  it("C-class-tenancy: a tenancy whose orgId is a class getter reads acme's entries, as {orgId: acme} does", async () => {
    class AcmeTenancy { get orgId() { return "acme"; } }
    const { journal, acmeKeys } = await acmeEpoch();
    const { calls } = await epochCalls(journal, new AcmeTenancy());
    for (const call of calls) expect(call.error).toBeUndefined();
    expect(calls[0].value?.steps.map((step) => step.idempotencyKey).sort()).toEqual(acmeKeys);
    expect(calls[2].value?.compensated).toBe(2);
  });
});

/**
 * KI829-R1b: the run's stamp (`metadata.tenancy`) reads the epoch tenancy's ids by rule R, as the filter and the step key
 * do. RED (R1b-*) fail at c8315c93 by assertion: the stamp read own enumerable fields only (`Object.entries`), so a run
 * whose tenancy holds an id as a getter or on a prototype was journaled without it, and an `{agentId}` replay, plan or
 * compensate kept those entries. Controls (C-R1b-*) pass at c8315c93 and after the change.
 */
const AGENT_FILTER = { agentId: "digest-bot" } as const;

/** One activity run under `tenancy`: receipt `receipt` and rollback refs `bundle-${name}` (key `k-${name}`). */
async function runOne(journal: Journal, name: string, receipt: string, tenancy: object) {
  const outcome = await settle(runEpoch(journal, [activity(`k-${name}`, () => ({ result: { receipt }, rollbackRefs: REFS(name) }), name)], tenancy as OmegaDurableTaskStepTenancy));
  expect(outcome.error, `the ${name} run`).toBeUndefined();
}

/** Under `filter`, no call hands out `receipt`, the `bundle-${name}` rollback ref or key `k-${name}`, and no entry is saved compensated. */
async function expectNothingOf(journal: Journal, name: string, receipt: string, filter: object = AGENT_FILTER) {
  const before = await journal.list(IDS);
  const { calls, compensate } = await epochCalls(journal, filter);
  const [replay, plan, compensation] = calls;
  const replayText = JSON.stringify(replay.value ?? {});
  for (const word of [receipt, `bundle-${name}`, `k-${name}`]) expect(replayText, `replay must not return ${word}`).not.toContain(word);
  expect(JSON.stringify(plan.value ?? {}), "plan").not.toContain(`k-${name}`);
  expect(JSON.stringify(plan.value ?? {}), "plan").not.toContain(`bundle-${name}`);
  expect(compensate.mock.calls.map(([record]) => record.idempotencyKey), "compensate: nothing handed to the compensator").not.toContain(`k-${name}`);
  expect(JSON.stringify(compensation.value ?? {}), "compensate result").not.toContain(`bundle-${name}`);
  const after = await journal.list(IDS);
  expect(after.filter((entry) => entry.status === "compensated").map((entry) => entry.idempotencyKey), "saved compensated").not.toContain(`k-${name}`);
  expect(after, "journal unchanged").toEqual(before);
}

describe("KI829-R1b RED: the run's stamp reads the tenancy's ids by rule R, as the filter does", () => {
  it("R1b-org-getter: a run whose class-instance tenancy holds orgId as a getter (acme), then an {agentId} replay, plan and compensate: nothing of acme's", async () => {
    class AcmeTenancy { get orgId() { return "acme"; } }
    const journal = newJournal();
    await runOne(journal, "acme-charge", "acme-receipt-4242", new AcmeTenancy());
    await expectNothingOf(journal, "acme-charge", "acme-receipt-4242");
    expect((await journal.get("k-acme-charge"))?.metadata?.tenancy, "the stamp names acme").toEqual({ orgId: "acme" });
  });

  it("R1b-org-prototype: a run whose tenancy holds orgId on its prototype (Object.create), then an {agentId} replay, plan and compensate: nothing of acme's", async () => {
    const journal = newJournal();
    await runOne(journal, "acme-charge", "acme-receipt-4242", Object.create({ orgId: "acme" }) as object);
    await expectNothingOf(journal, "acme-charge", "acme-receipt-4242");
    expect((await journal.get("k-acme-charge"))?.metadata?.tenancy, "the stamp names acme").toEqual({ orgId: "acme" });
  });

  it("R1b-owner-getter: a run of owner u-ada (a getter) beside a run of owner u-bob, then an {agentId} replay, plan and compensate: nothing of u-ada's", async () => {
    class AdaTenancy { get ownerId() { return "u-ada"; } }
    const journal = newJournal();
    await runOne(journal, "ada-charge", "ada-receipt-1", new AdaTenancy());
    await runOne(journal, "bob-charge", "bob-receipt-2", { ownerId: "u-bob" });
    await expectNothingOf(journal, "ada-charge", "ada-receipt-1");
    expect((await journal.get("k-ada-charge"))?.metadata?.tenancy, "the stamp names u-ada").toEqual({ ownerId: "u-ada" });
  });

  it("R1b-workspace-getter: a run of workspace ws-ada (a getter) beside a run of workspace ws-bob, then an {agentId} replay, plan and compensate: nothing of ws-ada's", async () => {
    class AdaTenancy { get workspaceId() { return "ws-ada"; } }
    const journal = newJournal();
    await runOne(journal, "ada-charge", "ada-receipt-1", new AdaTenancy());
    await runOne(journal, "bob-charge", "bob-receipt-2", { workspaceId: "ws-bob" });
    await expectNothingOf(journal, "ada-charge", "ada-receipt-1");
    expect((await journal.get("k-ada-charge"))?.metadata?.tenancy, "the stamp names ws-ada").toEqual({ workspaceId: "ws-ada" });
  });

  it("R1b-F3: an entry whose metadata holds tenancy {acme} on its prototype (as a store may hand it back): an {agentId} replay, plan and compensate read it as the run check does, and get nothing of acme's", async () => {
    // The in-memory store hands back what it holds; this one hands back each entry's metadata with its tenancy on a prototype.
    class ProtoStampJournal extends InMemoryOmegaDurableTaskJournalStore {
      private readonly wrap = (entry: OmegaDurableTaskJournalRecord): OmegaDurableTaskJournalRecord => {
        const { tenancy, ...rest } = entry.metadata ?? {};
        return tenancy === undefined ? entry : { ...entry, metadata: Object.assign(Object.create({ tenancy }) as object, rest) as OmegaDurableTaskJournalRecord["metadata"] };
      };
      override async get(key: string) { const entry = await super.get(key); return entry === undefined ? undefined : this.wrap(entry); }
      override async list(filter?: Parameters<InMemoryOmegaDurableTaskJournalStore["list"]>[0]) { return (await super.list(filter)).map(this.wrap); }
    }
    const journal = new ProtoStampJournal();
    await runOne(journal, "acme-charge", "acme-receipt-4242", ACME);
    await expectNothingOf(journal, "acme-charge", "acme-receipt-4242");
    const rerun = await settle(runEpoch(journal, [activity("k-acme-charge", vi.fn(() => ({ result: { receipt: "x" } })), "acme-charge")], { orgId: "globex" }));
    expect(rerun.error, "the run check reads the same stamp").toMatchObject({ operation: "run", reason: "mixed" });
  });
});

describe("KI829-R1b controls: pass at c8315c93 and after the change", () => {
  it("C-R1b-plain-acme: a run whose plain-object tenancy names acme: the stamp names acme, {agentId} gets nothing of acme's and {orgId: acme} reads it", async () => {
    const journal = newJournal();
    await runOne(journal, "acme-charge", "acme-receipt-4242", { orgId: "acme" });
    expect((await journal.get("k-acme-charge"))?.metadata?.tenancy).toEqual({ orgId: "acme" });
    await expectNothingOf(journal, "acme-charge", "acme-receipt-4242");
    const { calls, compensate } = await epochCalls(journal, ACME);
    for (const call of calls) expect(call.error).toBeUndefined();
    expect(calls[0].value?.steps.map((step) => step.result)).toEqual([{ receipt: "acme-receipt-4242" }]);
    expect(calls[2].value?.compensated).toBe(1);
    expect(compensate).toHaveBeenCalledTimes(1);
  });

  it("C-R1b-agentId-own: a plain {agentId} run over its own entries: replay, plan and compensate read them", async () => {
    const journal = newJournal();
    await runOne(journal, "own", "own-1", AGENT_FILTER);
    expect((await journal.get("k-own"))?.metadata?.tenancy).toEqual(AGENT_FILTER);
    const { calls, compensate } = await epochCalls(journal, AGENT_FILTER);
    for (const call of calls) expect(call.error).toBeUndefined();
    expect(calls[0].value?.steps.map((step) => step.result)).toEqual([{ receipt: "own-1" }]);
    expect(calls[1].value?.counts.totalRecords).toBe(1);
    expect(calls[2].value?.compensated).toBe(1);
    expect(compensate).toHaveBeenCalledTimes(1);
  });
});

/**
 * KI829-R1b (adversarial pass): a memory_write record's tenancy ids. The step key and the run check read them by rule R;
 * the memory write and the journaled record copy the record's own enumerable fields. RED (R1b-record-*) fail at
 * c8315c93 by assertion: a record whose orgId is non-enumerable or held by an `Object.create` base was written to
 * memory and journaled naming no organization, and an `{agentId}` replay handed it out. The step refuses such a record
 * (`TypeError`) before anything is written. R1b-proxy-explicit-key pins the stamp's rule R read on an explicit-key step.
 */
async function recordRun(record: RecordInput) {
  const journal = newJournal();
  const on = await tenantMemory();
  const step = createOmegaDurableTaskMemoryWriteStep({ stepId: "remember", memory: on.memory, lease: on.lease, actorAgentId: on.agentId, record });
  const outcome = await settle(runEpoch(journal, [step], AGENT_FILTER));
  const replay = await settle(replayOmegaDurableTaskEpoch({ ...IDS, journal, at: AT, ...{ tenancy: AGENT_FILTER } }));
  return { outcome, replay, journal, memory: on.memory };
}

describe("KI829-R1b RED (adversarial pass): a memory_write record's ids are written as the key and the check read them", () => {
  it("R1b-record-prototype: a record whose orgId (acme) is held by an Object.create base: refused (TypeError) before the write; nothing in memory or the journal, nothing replayed", async () => {
    const record = Object.assign(Object.create({ orgId: "acme" }) as object, note("acme-secret-note")) as RecordInput;
    const { outcome, replay, journal, memory } = await recordRun(record);
    expect(JSON.stringify(replay.value ?? {}), "an {agentId} replay hands out nothing of acme's").not.toContain("acme-secret-note");
    expect((await memory.list()).map((one) => one.content), "nothing written to memory").toEqual([]);
    expect(await journal.list(IDS), "nothing journaled").toEqual([]);
    expect(outcome.error).toBeInstanceOf(TypeError);
  });

  it("R1b-record-non-enumerable: a record whose orgId (acme) is a non-enumerable own property: refused (TypeError) before the write; nothing in memory or the journal, nothing replayed", async () => {
    const record = note("acme-secret-note") as RecordInput & { orgId?: string };
    Object.defineProperty(record, "orgId", { value: "acme", enumerable: false });
    const { outcome, replay, journal, memory } = await recordRun(record);
    expect(JSON.stringify(replay.value ?? {}), "an {agentId} replay hands out nothing of acme's").not.toContain("acme-secret-note");
    expect((await memory.list()).map((one) => one.content), "nothing written to memory").toEqual([]);
    expect(await journal.list(IDS), "nothing journaled").toEqual([]);
    expect(outcome.error).toBeInstanceOf(TypeError);
  });

  it("C-R1b-record-plain: a plain record that names acme, under an {orgId: acme} epoch: written, journaled and replayed under {orgId: acme}", async () => {
    const journal = newJournal();
    const on = await tenantMemory();
    const step = createOmegaDurableTaskMemoryWriteStep({ stepId: "remember", memory: on.memory, lease: on.lease, actorAgentId: on.agentId, record: note("acme-note", { orgId: "acme" }) });
    const outcome = await settle(runEpoch(journal, [step], ACME));
    expect(outcome.error).toBeUndefined();
    expect((await on.memory.list()).map((one) => one.content)).toEqual(["acme-note"]);
    const replay = await settle(replayOmegaDurableTaskEpoch({ ...IDS, journal, at: AT, ...{ tenancy: ACME } }));
    expect(replay.error).toBeUndefined();
    expect(replay.value?.steps).toHaveLength(1);
  });

  it("R1b-proxy-explicit-key: an explicit-key activity under a tenancy Proxy that answers orgId only through its get trap: refused (TypeError), as the default key refuses it; the handler does not run", async () => {
    const journal = newJournal();
    const handler = vi.fn(() => ({ result: { receipt: "x" } }));
    const trapOnly = new Proxy({}, { get: (_target, key) => (key === "orgId" ? "acme" : undefined) });
    const outcome = await settle(runEpoch(journal, [activity("k-1", handler)], trapOnly as OmegaDurableTaskStepTenancy));
    expect(handler).not.toHaveBeenCalled();
    expect(await journal.list(IDS)).toEqual([]);
    expect(outcome.error).toBeInstanceOf(TypeError);
  });
});
