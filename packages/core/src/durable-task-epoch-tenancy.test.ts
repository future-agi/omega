/**
 * Shared journals: `replayOmegaDurableTaskEpoch`, `planOmegaDurableTaskRecovery` and
 * `compensateOmegaDurableTaskEpoch` list every entry of a task and epoch, whichever tenant journaled it. At 01495d453
 * one tenant's replay returned another's steps and records, its plan counted another's failed step, and its
 * compensation undid another's writes (known issue). Now they refuse, fail-closed, with
 * `OmegaDurableTaskEpochTenancyError`, when the entries belong to more than one tenancy or an entry's tenancy cannot
 * be read; nothing is replayed, planned, compensated or saved. An entry's tenancy is its `memory_write` record's and
 * the epoch's `tenancy`, which the runner now records on each entry as `metadata.tenancy` (its own key). No new call or
 * option: the per-tenant filter is planned for after 10-28.
 *
 * For the durable undo: a rollback bundle a custom store kept since f49b64885 is `sha256-v2`, its orgIds outside
 * its fingerprint. The compensator restores it for the organization of the record its step wrote, so a same-org
 * compensation keeps working and a bundle naming another organization is refused.
 *
 * Each test below fails at 01495d453 (run there in a scratch tree), except the two marked "unchanged".
 */
import { describe, expect, it, vi } from "vitest";
import {
  InMemoryMemoryStore,
  InMemoryOmegaDurableTaskJournalStore,
  InMemoryOmegaDurableTaskMemoryRollbackBundleStore,
  MemorySnapshotOrgRehomeError,
  OMEGA_DURABLE_TASK_MEMORY_WRITE_PROTOCOL,
  OmegaDurableTaskEpochTenancyError,
  compensateOmegaDurableTaskEpoch,
  createOmegaDurableTaskMemoryWriteCompensator,
  createOmegaDurableTaskMemoryWriteStep,
  memorySnapshotBundleFingerprint,
  planOmegaDurableTaskRecovery,
  replayOmegaDurableTaskEpoch,
  runOmegaDurableTaskEpoch,
  type ContextLease,
  type JsonValue,
  type MemoryConnector,
  type MemoryRecord,
  type MemorySnapshotBundle,
  type OmegaDurableTaskMemoryRollbackBundleStore,
  type OmegaDurableTaskStepTenancy
} from "./index.js";

const AT = "2026-10-22T09:00:00.000Z";
const DIGEST = { taskId: "nightly-digest", epochId: "2026-10-22" } as const;

async function lease(memory: MemoryConnector): Promise<ContextLease> {
  const block = (await memory.listBlocks())[0] ?? await memory.createBlock({ label: "digest", content: "", scope: "agent", agentIds: ["digest-bot"] });
  return {
    id: "lease-digest", issuer: { id: "lead" }, holder: { id: "digest-bot", agentId: "digest-bot" },
    refs: [{ kind: "memory", id: block.id }], permissions: ["write_back"], createdAt: AT
  };
}

interface Shared {
  readonly memory: InMemoryMemoryStore;
  readonly journal: InMemoryOmegaDurableTaskJournalStore;
  readonly rollbackStore: OmegaDurableTaskMemoryRollbackBundleStore;
}
const shared = (rollbackStore: OmegaDurableTaskMemoryRollbackBundleStore = new InMemoryOmegaDurableTaskMemoryRollbackBundleStore()): Shared =>
  ({ memory: new InMemoryMemoryStore({ embedder: null }), journal: new InMemoryOmegaDurableTaskJournalStore(), rollbackStore });

/** One tenant's digest: remember a note (its record names `record`'s ids), then mail. */
async function digest(on: Shared, record: Partial<MemoryRecord>, options: { readonly tenancy?: OmegaDurableTaskStepTenancy; readonly epochId?: string; readonly mailFails?: boolean } = {}) {
  return await runOmegaDurableTaskEpoch({
    taskId: DIGEST.taskId, epochId: options.epochId ?? DIGEST.epochId, journal: on.journal, at: AT,
    ...(options.tenancy !== undefined ? { tenancy: options.tenancy } : {}),
    steps: [
      createOmegaDurableTaskMemoryWriteStep({ stepId: "remember", memory: on.memory, rollbackStore: on.rollbackStore, lease: await lease(on.memory),
        actorAgentId: "digest-bot", record: { scope: "agent", agentId: "digest-bot", kind: "semantic", content: `note for ${JSON.stringify(record)}`, tags: [], importance: 0.8, ...record } }),
      { stepId: "mail", stepKind: "activity", handler: () => {
        if (options.mailFails === true) throw new Error("mail server down");
        return { result: { mailed: true } };
      } }
    ]
  });
}

const compensator = (on: Shared) => createOmegaDurableTaskMemoryWriteCompensator({ memory: on.memory, rollbackStore: on.rollbackStore, actorAgentId: "lead" });
/** The three epoch-level calls on `on`'s journal, each settled. */
async function epochCalls(on: Shared, compensated: string[] = []) {
  const settle = (promise: Promise<unknown>) => promise.then(() => "ok" as const, (error: unknown) => error);
  return {
    replay: await settle(replayOmegaDurableTaskEpoch({ ...DIGEST, journal: on.journal, at: AT })),
    plan: await settle(planOmegaDurableTaskRecovery({ ...DIGEST, journal: on.journal, at: AT })),
    compensate: await settle(compensateOmegaDurableTaskEpoch({ ...DIGEST, journal: on.journal, at: AT, compensate: async (record) => {
      compensated.push(record.stepId);
      return await compensator(on)(record);
    } }))
  };
}
const statuses = async (on: Shared) => (await on.journal.list(DIGEST)).map((entry) => `${entry.stepId}:${entry.status}`).sort();
const orgs = async (on: Shared) => (await on.memory.list()).map((record) => record.orgId ?? "(none)").sort();

describe("replay, recovery planning and compensation refuse an epoch of more than one tenancy", () => {
  it("two organizations on one task and epoch: each call throws OmegaDurableTaskEpochTenancyError, and nothing is compensated or saved", async () => {
    const on = shared();
    await digest(on, { orgId: "acme" }, { tenancy: { orgId: "acme" } });
    await digest(on, { orgId: "globex" }, { tenancy: { orgId: "globex" }, mailFails: true });
    const [journalBefore, recordsBefore] = [await on.journal.list(DIGEST), await on.memory.list()];
    const compensated: string[] = [];
    const calls = await epochCalls(on, compensated);
    for (const [operation, error] of Object.entries(calls)) {
      expect(error, operation).toBeInstanceOf(OmegaDurableTaskEpochTenancyError);
      expect(error, operation).toMatchObject({ code: "DURABLE_TASK_EPOCH_TENANCY", operation, ...DIGEST, reason: "mixed", undetermined: [] });
      expect((error as OmegaDurableTaskEpochTenancyError).tenancies.map((group) => [group.orgId, group.idempotencyKeys.length]), operation)
        .toEqual([["acme", 2], ["globex", 2]]);
    }
    expect((calls.compensate as Error).message).toMatch(/^Refusing to compensate durable task nightly-digest epoch 2026-10-22: its journal entries belong to more than one tenancy \(2 tenancies, of 2 journal entries, 2 journal entries\)/); // counts, not the organizations (KI829-R4)
    expect(compensated).toEqual([]);
    expect([await on.journal.list(DIGEST), await on.memory.list()]).toEqual([journalBefore, recordsBefore]);
  });

  it("an epoch run without tenancy whose memory_write names an organization is refused: its activity entry names none", async () => {
    const without = shared();
    await digest(without, { orgId: "acme" });
    const calls = await epochCalls(without);
    expect(calls.replay).toMatchObject({ reason: "mixed" });
    expect((calls.replay as OmegaDurableTaskEpochTenancyError).tenancies.map((group) => group.orgId).sort()).toEqual(["acme", null]);
    expect([calls.plan, calls.compensate].map((error) => (error as OmegaDurableTaskEpochTenancyError).reason)).toEqual(["mixed", "mixed"]);
    // With the epoch's tenancy set, the same epoch is one tenancy: all three work, and the undo removes acme's record.
    const withTenancy = shared();
    await digest(withTenancy, { orgId: "acme" }, { tenancy: { orgId: "acme" } });
    const replay = await replayOmegaDurableTaskEpoch({ ...DIGEST, journal: withTenancy.journal, at: AT });
    expect(replay.steps.map((step) => `${step.stepId}:${step.status}`).sort()).toEqual(["mail:succeeded", "remember:succeeded"]);
    expect((await planOmegaDurableTaskRecovery({ ...DIGEST, journal: withTenancy.journal, at: AT })).counts.totalRecords).toBe(2);
    expect((await compensateOmegaDurableTaskEpoch({ ...DIGEST, journal: withTenancy.journal, at: AT, compensate: compensator(withTenancy) })).compensated).toBe(1);
    expect(await orgs(withTenancy)).toEqual([]);
  });

  it("two owners, or two workspaces, in one organization (or none) are two tenancies; an entry naming neither joins either", async () => {
    for (const [label, first, second] of [
      ["owners", { scope: "user", ownerId: "alice" }, { scope: "user", ownerId: "bob" }],
      ["workspaces", { scope: "workspace", orgId: "acme", workspaceId: "billing" }, { scope: "workspace", orgId: "acme", workspaceId: "support" }]
    ] as const) {
      const on = shared();
      const tenancy = first.scope === "workspace" ? { tenancy: { orgId: "acme" } } : {}; // the epoch names the organization only
      await digest(on, first, tenancy);
      expect((await planOmegaDurableTaskRecovery({ ...DIGEST, journal: on.journal, at: AT })).counts.totalRecords, label).toBe(2);
      await digest(on, second, tenancy);
      await expect(replayOmegaDurableTaskEpoch({ ...DIGEST, journal: on.journal, at: AT }), label).rejects.toMatchObject({ reason: "mixed" });
    }
  });

  it("an entry whose tenancy cannot be read is refused as undetermined", async () => {
    const base = { ...DIGEST, createdAt: AT, updatedAt: AT, status: "succeeded" as const, result: {} };
    for (const [label, entry, reason] of [
      ["metadata.tenancy that is not an object", { stepId: "mail", idempotencyKey: "k-mail", stepKind: "activity" as const, metadata: { tenancy: "acme" } }, "its metadata.tenancy is not an object"],
      ["metadata.tenancy with an orgId that is not a string", { stepId: "mail", idempotencyKey: "k-mail", stepKind: "activity" as const, metadata: { tenancy: { orgId: 7 } } }, "its metadata.tenancy: orgId is not a string"],
      ["a record whose orgId is not a string", { stepId: "remember", idempotencyKey: "k-remember", stepKind: "memory_write" as const, input: { protocol: OMEGA_DURABLE_TASK_MEMORY_WRITE_PROTOCOL, record: { scope: "org", orgId: ["acme"] } } }, "its input's record: orgId is not a string"]
    ] as const) {
      const on = shared();
      await on.journal.save({ ...base, ...entry } as unknown as Parameters<typeof on.journal.save>[0]);
      const error = await replayOmegaDurableTaskEpoch({ ...DIGEST, journal: on.journal, at: AT }).catch((caught: unknown) => caught);
      expect(error, label).toMatchObject({ reason: "undetermined", tenancies: [], undetermined: [{ stepId: entry.stepId, idempotencyKey: entry.idempotencyKey, reason }] });
    }
  });

  // Fail closed. At 9eb3f4374 a memory_write entry holding no record
  // read as "no organization", so two organizations' such entries passed the check. Both tests below fail there.
  const NO_RECORD = "a memory_write entry with no journaled record and no metadata.tenancy";

  it("a memory_write entry with no journaled record and no recorded tenancy is undetermined: all three calls refuse", async () => {
    // Each tenant's step is given its own input, so its journaled input holds no record, and its lease review fails
    // (no write_back permission), so its result holds no memoryRecord. The epoch runs without tenancy.
    const run = async (on: Shared, orgId: string, tenancy?: OmegaDurableTaskStepTenancy) => await runOmegaDurableTaskEpoch({
      ...DIGEST, journal: on.journal, at: AT, ...(tenancy !== undefined ? { tenancy } : {}),
      steps: [createOmegaDurableTaskMemoryWriteStep({ stepId: "remember", memory: on.memory, lease: { ...(await lease(on.memory)), permissions: [] },
        actorAgentId: "digest-bot", input: { note: "nightly" },
        record: { scope: "agent", agentId: "digest-bot", orgId, kind: "semantic", content: `${orgId} note`, tags: [], importance: 0.5 } })]
    });
    const two = shared();
    expect([(await run(two, "acme")).status, (await run(two, "globex")).status]).toEqual(["failed", "failed"]);
    const entries = await two.journal.list(DIGEST);
    expect(entries.map((entry) => [entry.stepKind, entry.status, entry.input, (entry.result as { memoryRecord?: unknown } | undefined)?.memoryRecord]))
      .toEqual([["memory_write", "failed", { note: "nightly" }, undefined], ["memory_write", "failed", { note: "nightly" }, undefined]]);
    const compensated: string[] = [];
    const calls = await epochCalls(two, compensated);
    for (const [operation, error] of Object.entries(calls)) {
      expect(error, operation).toBeInstanceOf(OmegaDurableTaskEpochTenancyError);
      expect(error, operation).toMatchObject({ operation, reason: "undetermined", tenancies: [] });
      expect((error as OmegaDurableTaskEpochTenancyError).undetermined.map((entry) => [entry.stepId, entry.reason]), operation)
        .toEqual([["remember", NO_RECORD], ["remember", NO_RECORD]]);
    }
    expect(compensated).toEqual([]);
    expect(await two.journal.list(DIGEST)).toEqual(entries);
    // One tenant's such entry alone is refused too: nothing says whose it is.
    const one = shared();
    await run(one, "acme");
    await expect(replayOmegaDurableTaskEpoch({ ...DIGEST, journal: one.journal, at: AT })).rejects.toMatchObject({ reason: "undetermined" });
    // With the epoch's tenancy, the entry records it as metadata.tenancy, and all three calls read it from there.
    const named = shared();
    await run(named, "acme", { orgId: "acme" });
    expect(await epochCalls(named)).toEqual({ replay: "ok", plan: "ok", compensate: "ok" });
  });

  it("so is a memory_write step with a handler of your own whose input and result hold no record, until its epoch names a tenancy", async () => {
    const run = async (on: Shared, tenancy?: OmegaDurableTaskStepTenancy) => await runOmegaDurableTaskEpoch({
      ...DIGEST, journal: on.journal, at: AT, ...(tenancy !== undefined ? { tenancy } : {}),
      steps: [{ stepId: "write-a", stepKind: "memory_write", handler: () => ({
        result: { memoryRecordId: "mem-a" },
        rollbackRefs: { rollbackBundleId: "bundle-a", rollbackSnapshotId: "snapshot-a", memoryRecordIds: ["mem-a"] }
      }) }]
    });
    const without = shared();
    await run(without);
    const compensated: string[] = [];
    const calls = await epochCalls(without, compensated);
    for (const [operation, error] of Object.entries(calls)) {
      expect(error, operation).toMatchObject({ operation, reason: "undetermined", undetermined: [{ stepId: "write-a", reason: NO_RECORD }] });
    }
    expect([compensated, await statuses(without)]).toEqual([[], ["write-a:succeeded"]]);
    const named = shared();
    await run(named, { agentId: "digest-bot" }); // any named id: this entry then names no organization, and is read
    const compensation = await compensateOmegaDurableTaskEpoch({ ...DIGEST, journal: named.journal, at: AT, compensate: () => ({ undone: true }) });
    expect([compensation.compensated, await statuses(named)]).toEqual([1, ["write-a:compensated"]]);
  });

  // S8b r39 (the S4b/S8b polish check's MEDIUM 1, ruling 38.5 fail-closed). A step given its own `input` journals it in
  // place of the default journal input, so a `record` key there is not the step's record. At 3625f59f0 the reader took
  // any object there as the record, so the check's probe P2 (the first part below) passed all three calls, and its P4
  // (the third part) was refused as mixed with itself. This test fails there.
  it("a step given its own input is never read from that input, even one with a record key: only its result names its record", async () => {
    const run = async (on: Shared, orgId: string, permissions: ContextLease["permissions"], input: JsonValue = { record: { invoice: `${orgId}-7` } }) => await runOmegaDurableTaskEpoch({
      ...DIGEST, journal: on.journal, at: AT,
      steps: [createOmegaDurableTaskMemoryWriteStep({ stepId: "remember", memory: on.memory, rollbackStore: on.rollbackStore,
        lease: { ...(await lease(on.memory)), permissions }, actorAgentId: "digest-bot", input,
        record: { scope: "agent", agentId: "digest-bot", orgId, kind: "semantic", content: `${orgId} note`, tags: [], importance: 0.5 } })]
    });
    // P2: two organizations' steps fail their lease review (no write_back), on one journal, and the epochs name no tenancy.
    const two = shared();
    expect([(await run(two, "acme", [])).status, (await run(two, "globex", [])).status]).toEqual(["failed", "failed"]);
    const entries = await two.journal.list(DIGEST);
    expect(entries.map((entry) => `${entry.status} ${JSON.stringify(entry.input)}`).sort())
      .toEqual(['failed {"record":{"invoice":"acme-7"}}', 'failed {"record":{"invoice":"globex-7"}}']);
    const compensated: string[] = [];
    const calls = await epochCalls(two, compensated);
    for (const [operation, error] of Object.entries(calls)) {
      expect(error, operation).toBeInstanceOf(OmegaDurableTaskEpochTenancyError);
      expect(error, operation).toMatchObject({ operation, reason: "undetermined", tenancies: [] });
      expect((error as OmegaDurableTaskEpochTenancyError).undetermined.map((entry) => [entry.stepId, entry.reason]), operation)
        .toEqual([["remember", NO_RECORD], ["remember", NO_RECORD]]);
    }
    expect(compensated).toEqual([]);
    expect(await two.journal.list(DIGEST)).toEqual(entries);
    // A step whose write throws is left `started`, as an interrupted one is: refused alone, too.
    const crashed = shared();
    vi.spyOn(crashed.memory, "put").mockRejectedValueOnce(new Error("disk full"));
    await expect(run(crashed, "acme", ["write_back"])).rejects.toThrow("disk full");
    expect(await statuses(crashed)).toEqual(["remember:started"]);
    await expect(replayOmegaDurableTaskEpoch({ ...DIGEST, journal: crashed.journal, at: AT }))
      .rejects.toMatchObject({ reason: "undetermined", undetermined: [{ stepId: "remember", reason: NO_RECORD }] });
    // P4: one tenant's step that succeeded is read from its result's memoryRecord alone (acme), so all three calls work.
    const one = shared();
    await run(one, "acme", ["write_back"]);
    expect(await statuses(one)).toEqual(["remember:succeeded"]);
    expect(await epochCalls(one)).toEqual({ replay: "ok", plan: "ok", compensate: "ok" });
    expect([await statuses(one), await orgs(one)]).toEqual([["remember:compensated"], []]);
    // Nor is an input whose `record` looks like a memory record (here naming globex, for acme's step) read: an input is
    // read only if it carries the memory-write protocol, as the default journal input does.
    const lookalike = shared();
    await run(lookalike, "acme", [], { record: { scope: "org", orgId: "globex" } });
    await expect(replayOmegaDurableTaskEpoch({ ...DIGEST, journal: lookalike.journal, at: AT }))
      .rejects.toMatchObject({ reason: "undetermined", undetermined: [{ stepId: "remember", reason: NO_RECORD }] });
  });

  // S8b r40 (the r39 check's HIGH 1, its probe H6). A step given its own input that writes through consolidation, and
  // whose apply is held (requireEvalEvidence with no eval evidence, so the apply is blocked), fails but journals its
  // record in its result. Its entry is read from there, not refused. A pin of the reader's result source: it passes
  // with 3625f59f0's module too.
  it("a step given its own input whose consolidation apply is held is read from its failed result: one organization works, two are mixed", async () => {
    const run = async (on: Shared, orgId: string) => await runOmegaDurableTaskEpoch({
      ...DIGEST, journal: on.journal, at: AT,
      steps: [createOmegaDurableTaskMemoryWriteStep({ stepId: "remember", memory: on.memory, rollbackStore: on.rollbackStore,
        lease: await lease(on.memory), actorAgentId: "digest-bot", input: { note: orgId },
        consolidation: { reviewerId: "lead", requireEvalEvidence: true },
        record: { scope: "agent", agentId: "digest-bot", orgId, kind: "semantic", content: `${orgId} note`, tags: [], importance: 0.5 } })]
    });
    const memoryRecordOrg = (entry: { readonly result?: JsonValue }) => (entry.result as { memoryRecord?: { orgId?: string } } | undefined)?.memoryRecord?.orgId;
    // One organization: the step fails (nothing written), its entry holds its own input and its result names acme.
    const one = shared();
    expect((await run(one, "acme")).status).toBe("failed");
    const [entry] = await one.journal.list(DIGEST);
    expect([entry?.status, entry?.input, entry?.error, entry?.metadata?.tenancy, entry === undefined ? undefined : memoryRecordOrg(entry)])
      .toEqual(["failed", { note: "acme" }, "Durable memory_write consolidation apply did not persist remember; status=blocked.", undefined, "acme"]);
    expect(await orgs(one)).toEqual([]);
    const compensated: string[] = [];
    expect(await epochCalls(one, compensated)).toEqual({ replay: "ok", plan: "ok", compensate: "ok" });
    expect((await replayOmegaDurableTaskEpoch({ ...DIGEST, journal: one.journal, at: AT })).steps.map((step) => `${step.stepId}:${step.status}`))
      .toEqual(["remember:failed"]);
    expect(compensated).toEqual([]); // a failed step has nothing to undo
    // Two organizations on one journal, no tenancy: each entry is read from its result, so the epoch is mixed.
    const two = shared();
    expect([(await run(two, "acme")).status, (await run(two, "globex")).status]).toEqual(["failed", "failed"]);
    const entries = await two.journal.list(DIGEST);
    expect(entries.map(memoryRecordOrg).sort()).toEqual(["acme", "globex"]);
    const calls = await epochCalls(two, compensated);
    for (const [operation, error] of Object.entries(calls)) {
      expect(error, operation).toBeInstanceOf(OmegaDurableTaskEpochTenancyError);
      expect(error, operation).toMatchObject({ operation, reason: "mixed", undetermined: [] });
      expect((error as OmegaDurableTaskEpochTenancyError).tenancies.map((group) => [group.orgId, group.idempotencyKeys.length]).sort(), operation)
        .toEqual([["acme", 1], ["globex", 1]]);
    }
    expect(compensated).toEqual([]);
    expect(await two.journal.list(DIGEST)).toEqual(entries);
  });

  it("unchanged: an epoch that names no organization, owner or workspace anywhere is one tenancy", async () => {
    const on = shared();
    await digest(on, {}, { mailFails: true });
    const calls = await epochCalls(on);
    expect([calls.replay, calls.plan, calls.compensate]).toEqual(["ok", "ok", "ok"]);
    expect(await statuses(on)).toEqual(["mail:failed", "remember:compensated"]);
  });

  it("unchanged: an epochId per tenant keeps each tenant's replay, plan and compensation to its own steps", async () => {
    const journal = new InMemoryOmegaDurableTaskJournalStore();
    const acme = { ...shared(), journal };
    const globex = { ...shared(), journal };
    await digest(acme, { orgId: "acme" }, { tenancy: { orgId: "acme" }, epochId: "2026-10-22/acme", mailFails: true });
    await digest(globex, { orgId: "globex" }, { tenancy: { orgId: "globex" }, epochId: "2026-10-22/globex" });
    const acmeEpoch = { taskId: DIGEST.taskId, epochId: "2026-10-22/acme" };
    expect((await compensateOmegaDurableTaskEpoch({ ...acmeEpoch, journal, at: AT, compensate: compensator(acme) })).compensated).toBe(1);
    expect([await orgs(acme), await orgs(globex)]).toEqual([[], ["globex"]]);
  });

  it("the runner records the epoch's tenancy as metadata.tenancy on each entry, and drops one a step or its handler sets", async () => {
    const run = async (tenancy: OmegaDurableTaskStepTenancy | undefined) => {
      const journal = new InMemoryOmegaDurableTaskJournalStore();
      await runOmegaDurableTaskEpoch({ ...DIGEST, journal, at: AT, ...(tenancy !== undefined ? { tenancy } : {}), steps: [
        { stepId: "mail", stepKind: "activity", metadata: { tenancy: { orgId: "globex" }, note: "kept" }, handler: () => ({ result: 1, metadata: { tenancy: { orgId: "globex" } } }) },
        { stepId: "sum", stepKind: "compute", handler: () => ({ result: 2 }) }
      ] });
      return (await journal.list(DIGEST)).map((entry) => entry.metadata);
    };
    expect(await run({ orgId: "acme", ownerId: undefined } as unknown as OmegaDurableTaskStepTenancy)).toEqual([
      { sequence: 1, note: "kept", tenancy: { orgId: "acme" } },
      { sequence: 2, tenancy: { orgId: "acme" } }
    ]);
    expect(await run(undefined)).toEqual([{ sequence: 1, note: "kept" }, { sequence: 2 }]);
  });
});

describe("the durable undo restores a sha256-v2 rollback bundle for its step's organization only", () => {
  /** A rollback store that keeps each bundle as f49b64885 created it: sha256-v2, its orgIds outside its fingerprint. */
  function v2RollbackStore(): OmegaDurableTaskMemoryRollbackBundleStore & { readonly kept: Map<string, MemorySnapshotBundle> } {
    const kept = new Map<string, MemorySnapshotBundle>();
    return {
      kept,
      async save(bundle) {
        const fingerprint = memorySnapshotBundleFingerprint({ ...bundle, fingerprintVersion: "sha256-v2" });
        kept.set(bundle.id, { ...bundle, fingerprintVersion: "sha256-v2", fingerprint, id: `memb_${fingerprint}` });
        return bundle;
      },
      async get(bundleId) { return kept.get(bundleId); }
    };
  }

  it("a same-org compensation keeps working, and its snapshot.restore entry re-seals the bundle as sha256-v3", async () => {
    const on = shared(v2RollbackStore());
    await on.memory.put({ scope: "org", orgId: "acme", content: "acme closes on the 25th", tags: [], importance: 0.5 });
    await digest(on, { orgId: "acme" }, { tenancy: { orgId: "acme" }, mailFails: true });
    const v2 = [...(on.rollbackStore as ReturnType<typeof v2RollbackStore>).kept.values()][0]!;
    expect(v2.fingerprintVersion).toBe("sha256-v2");
    expect((await compensateOmegaDurableTaskEpoch({ ...DIGEST, journal: on.journal, at: AT, compensate: compensator(on) })).compensated).toBe(1);
    expect((await on.memory.list()).map((record) => [record.orgId, record.content])).toEqual([["acme", "acme closes on the 25th"]]);
    const entry = (await on.memory.listOperations({ kind: "snapshot.restore" })).at(-1)!;
    expect((entry.after as unknown as MemorySnapshotBundle).fingerprintVersion).toBe("sha256-v3");
  });

  it("a v2 rollback bundle naming another organization is refused: the compensation throws, and nothing changes", async () => {
    const on = shared(v2RollbackStore());
    await on.memory.put({ scope: "org", orgId: "globex", content: "globex closes on the 3rd", tags: [], importance: 0.5 });
    await digest(on, { orgId: "acme" }, { tenancy: { orgId: "acme" }, mailFails: true });
    const before = [await statuses(on), await on.memory.list()];
    const error = await compensateOmegaDurableTaskEpoch({ ...DIGEST, journal: on.journal, at: AT, compensate: compensator(on) }).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(MemorySnapshotOrgRehomeError);
    expect(error).toMatchObject({ reason: "not-allowed", moves: [], restoringOrgId: "acme", unsealed: [{ orgId: "globex", count: 1 }] });
    expect([await statuses(on), await on.memory.list()]).toEqual(before);
  });
});
