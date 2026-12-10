/**
 * S8b (round 0d, follow-up F3 of S8): a journal two tenants share no longer replays one tenant's `memory_write` step,
 * or its record, to the other, nor an `activity` or `compute` step when the epoch names its `tenancy`. Without one,
 * those steps still share an entry (known issue, pinned in examples/docs/help/known-issues/durable-runs.test.ts); replay,
 * recovery planning and compensation refuse an epoch of more than one tenancy (durable-task-epoch-tenancy.test.ts).
 *
 * A durable task's journal finds a step by its idempotency key. At f49b64885 the default key was `dtsk-` plus a hash
 * of the task, epoch and step ids only. Two tenants that ran a step under the same names with one journal shared that
 * entry: the second tenant's `memory_write` step was replayed, wrote nothing, and returned the first tenant's record;
 * an `activity` step returned the first tenant's result without running. Each test below that says so fails there.
 *
 * Now a `memory_write` step's default key also covers its record's tenancy (scope, organization, owner, workspace,
 * agent and session), and an epoch given `tenancy` covers it in each `activity` and `compute` step's key. Without a
 * tenancy the key is what it was (the literal below was printed by f49b64885). A step f49b64885 journaled under the
 * old key keeps that key when the record it journaled has the same tenancy, so it replays as before; under another
 * tenancy the old entry is never used. The record id a consolidated step mints is the one f49b64885 minted.
 *
 * Also: `applyOmegaDurableTaskMemoryWriteStep` reads the store before it journals the step as `started`, so a store
 * that refuses the read (a multi-tenant store refuses a list that names no tenant) leaves no `started` entry behind.
 */
import { describe, expect, it } from "vitest";
import {
  InMemoryMemoryConsolidationReceiptStore,
  InMemoryMemoryStore,
  InMemoryOmegaDurableTaskJournalStore,
  InMemoryOmegaDurableTaskMemoryRollbackBundleStore,
  applyOmegaDurableTaskMemoryWriteStep,
  createOmegaDurableTaskMemoryWriteStep,
  omegaDurableTaskStepIdempotencyKey,
  runOmegaDurableTaskEpoch,
  type ContextLease,
  type MemoryConnector,
  type MemoryRecord,
  type OmegaDurableTaskStepDefinition
} from "./index.js";

const AT = "2026-10-21T00:00:00.000Z";
const TASK = { taskId: "nightly-digest", epochId: "2026-10-21", stepId: "remember" } as const;
/** f49b64885's default key for TASK (printed there). */
const LEGACY_KEY = "dtsk-210ab549c962b40e53cd6222";
const KEY = /^dtsk-[0-9a-f]{24}$/;

type RecordInput = Omit<MemoryRecord, "id" | "createdAt" | "updatedAt">;
const note = (content: string, tenancy: object = {}): RecordInput =>
  ({ scope: "agent", agentId: "agent-a", kind: "semantic", content, tags: ["digest"], importance: 0.9, ...tenancy }) as RecordInput;

async function lease(memory: MemoryConnector): Promise<ContextLease> {
  const blocks = await memory.listBlocks();
  const block = blocks[0] ?? await memory.createBlock({ label: "agent scratch", content: "", scope: "agent", agentIds: ["agent-a"] });
  return {
    id: "lease-digest", issuer: { id: "lead" }, holder: { id: "agent-a", agentId: "agent-a" },
    refs: [{ kind: "memory", id: block.id }], permissions: ["write_back"], createdAt: AT
  };
}

/** One tenant's run of TASK's memory_write step on `memory`, journaled to `journal` (consolidated unless `direct`). */
async function remember(
  memory: MemoryConnector,
  journal: InMemoryOmegaDurableTaskJournalStore,
  record: RecordInput,
  options: { readonly idempotencyKey?: string; readonly direct?: boolean } = {}
) {
  const steps = [createOmegaDurableTaskMemoryWriteStep({
    stepId: TASK.stepId, memory, rollbackStore: new InMemoryOmegaDurableTaskMemoryRollbackBundleStore(), lease: await lease(memory), actorAgentId: "agent-a",
    ...(options.direct === true ? {} : {
      consolidation: { receiptStore: new InMemoryMemoryConsolidationReceiptStore(), reviewerId: "lead", reviewEvidenceRefs: ["lease-review:lead-approved"] }
    }),
    ...(options.idempotencyKey !== undefined ? { idempotencyKey: options.idempotencyKey } : {}),
    record
  })];
  const epoch = await runOmegaDurableTaskEpoch({ taskId: TASK.taskId, epochId: TASK.epochId, journal, steps, at: AT });
  const step = epoch.steps[0]!;
  const result = step.result as { readonly memoryRecordId?: string; readonly memoryRecord?: MemoryRecord } | undefined;
  return { status: step.status, replayed: step.replayed, key: step.idempotencyKey, recordId: result?.memoryRecordId ?? "", returned: result?.memoryRecord };
}

const TENANCY_PAIRS: ReadonlyArray<readonly [string, object, object]> = [
  ["two organizations", { orgId: "acme" }, { orgId: "globex" }],
  ["an organization and a record with none", {}, { orgId: "acme" }],
  ["two workspaces of one organization", { orgId: "acme", workspaceId: "billing" }, { orgId: "acme", workspaceId: "support" }],
  ["two users of one organization", { orgId: "acme", ownerId: "u-ana" }, { orgId: "acme", ownerId: "u-ben" }],
  ["two sessions of one organization", { orgId: "acme", sessionId: "s-1" }, { orgId: "acme", sessionId: "s-2" }],
  ["two agents", { agentId: "agent-a" }, { agentId: "agent-b" }],
  ["two scopes", { workspaceId: "billing" }, { scope: "workspace", workspaceId: "billing" }]
];

describe("one journal shared by two tenants: a memory_write step", () => {
  for (const consolidated of [true, false]) {
    for (const [name, first, second] of TENANCY_PAIRS) {
      it(`${consolidated ? "consolidated" : "direct"}, ${name}: each tenant's step runs and writes its own record; neither is replayed`, async () => {
        const memory = new InMemoryMemoryStore();
        const journal = new InMemoryOmegaDurableTaskJournalStore();
        const direct = !consolidated;
        const one = await remember(memory, journal, note("The first tenant's invoices close on the 25th.", first), { direct });
        const two = await remember(memory, journal, note("The second tenant's invoices close on the 3rd.", second), { direct });
        // At f49b64885 the second step was replayed from the first one's entry and returned the first tenant's record.
        expect([one.status, one.replayed, two.status, two.replayed]).toEqual(["succeeded", false, "succeeded", false]);
        expect(two.key).not.toBe(one.key);
        expect(two.recordId).not.toBe(one.recordId);
        expect(two.returned).toMatchObject({ ...second, content: "The second tenant's invoices close on the 3rd." });
        expect((await memory.list()).map((record) => record.content).sort())
          .toEqual(["The first tenant's invoices close on the 25th.", "The second tenant's invoices close on the 3rd."]);
      });
    }
  }

  it("the twin: the same tenant running the step again with that journal is replayed, and writes nothing", async () => {
    const memory = new InMemoryMemoryStore();
    const journal = new InMemoryOmegaDurableTaskJournalStore();
    const first = await remember(memory, journal, note("Acme invoices close on the 25th.", { orgId: "acme" }));
    const again = await remember(memory, journal, note("Acme invoices close on the 25th.", { orgId: "acme" }));
    expect(again).toMatchObject({ status: "succeeded", replayed: true, key: first.key, recordId: first.recordId });
    expect((await memory.list()).length).toBe(1);
  });

  it("an absent organization is one tenancy however it is spelled: absent, undefined or null give one key", async () => {
    const keys: string[] = [];
    for (const tenancy of [{}, { orgId: undefined }, { orgId: null }]) {
      keys.push((await remember(new InMemoryMemoryStore(), new InMemoryOmegaDurableTaskJournalStore(), note("x", tenancy))).key);
    }
    expect(new Set(keys).size).toBe(1);
  });

  it("the record a consolidated step mints is the id f49b64885 minted: the same as under that version's key", async () => {
    for (const tenancy of [{ orgId: "acme", workspaceId: "billing" }, {}]) {
      const now = await remember(new InMemoryMemoryStore(), new InMemoryOmegaDurableTaskJournalStore(), note("Invoices close on the 25th.", tenancy));
      const then = await remember(new InMemoryMemoryStore(), new InMemoryOmegaDurableTaskJournalStore(), note("Invoices close on the 25th.", tenancy), { idempotencyKey: LEGACY_KEY });
      expect(now.key).not.toBe(LEGACY_KEY);
      expect(now.recordId).toBe(then.recordId);
    }
  });

  it("applyOmegaDurableTaskMemoryWriteStep on its own takes the key the epoch gives the same step", async () => {
    const memory = new InMemoryMemoryStore();
    const journal = new InMemoryOmegaDurableTaskJournalStore();
    const receipt = await applyOmegaDurableTaskMemoryWriteStep({ ...TASK, memory, journal, lease: await lease(memory), actorAgentId: "agent-a", record: note("x", { orgId: "acme" }), at: AT });
    const epoch = await remember(new InMemoryMemoryStore(), new InMemoryOmegaDurableTaskJournalStore(), note("x", { orgId: "acme" }), { direct: true });
    expect(receipt.idempotencyKey).toBe(epoch.key);
  });
});

describe("a journal f49b64885 wrote: a step journaled under the key without the tenancy", () => {
  /** The journal and store as f49b64885 leaves them after acme ran the step: its entry under LEGACY_KEY. */
  async function journalOfTheOldVersion(direct: boolean) {
    const memory = new InMemoryMemoryStore();
    const journal = new InMemoryOmegaDurableTaskJournalStore();
    const acme = await remember(memory, journal, note("Acme invoices close on the 25th.", { orgId: "acme" }), { idempotencyKey: LEGACY_KEY, direct });
    expect((await journal.list()).map((entry) => entry.idempotencyKey)).toEqual([LEGACY_KEY]);
    return { memory, journal, acme };
  }

  for (const direct of [false, true]) {
    it(`${direct ? "direct" : "consolidated"}: the same tenant re-running it replays that entry under the old key, as before`, async () => {
      const { memory, journal, acme } = await journalOfTheOldVersion(direct);
      const again = await remember(memory, journal, note("Acme invoices close on the 25th.", { orgId: "acme" }), { direct });
      expect(again).toMatchObject({ status: "succeeded", replayed: true, key: LEGACY_KEY, recordId: acme.recordId });
      expect((await memory.list()).length).toBe(1);
      expect((await journal.list()).length).toBe(1);
    });

    it(`${direct ? "direct" : "consolidated"}: another tenant never gets that entry: its step runs under its own key and writes its own record`, async () => {
      const { memory, journal, acme } = await journalOfTheOldVersion(direct);
      const globex = await remember(memory, journal, note("Globex invoices close on the 3rd.", { orgId: "globex" }), { direct });
      // At f49b64885 globex was replayed from acme's entry and returned acme's record.
      expect(globex).toMatchObject({ status: "succeeded", replayed: false, key: expect.stringMatching(KEY) });
      expect(globex.key).not.toBe(LEGACY_KEY);
      expect(globex.recordId).not.toBe(acme.recordId);
      expect(globex.returned).toMatchObject({ orgId: "globex" });
      expect((await memory.list()).map((record) => record.orgId).sort()).toEqual(["acme", "globex"]);
    });
  }
});

describe("the default key", () => {
  it("without a tenancy, or with every id absent, is the key f49b64885 computed", () => {
    expect(omegaDurableTaskStepIdempotencyKey(TASK)).toBe(LEGACY_KEY);
    expect(omegaDurableTaskStepIdempotencyKey({ ...TASK, tenancy: {} })).toBe(LEGACY_KEY);
  });

  it("with a tenancy, covers it: each field changes the key", () => {
    const keys = [
      omegaDurableTaskStepIdempotencyKey({ ...TASK, tenancy: { orgId: "acme" } }),
      omegaDurableTaskStepIdempotencyKey({ ...TASK, tenancy: { orgId: "globex" } }),
      omegaDurableTaskStepIdempotencyKey({ ...TASK, tenancy: { orgId: "acme", workspaceId: "billing" } }),
      omegaDurableTaskStepIdempotencyKey({ ...TASK, tenancy: { orgId: "acme", ownerId: "u-ana" } }),
      omegaDurableTaskStepIdempotencyKey({ ...TASK, tenancy: { orgId: "acme", agentId: "agent-a" } }),
      omegaDurableTaskStepIdempotencyKey({ ...TASK, tenancy: { orgId: "acme", sessionId: "s-1" } }),
      omegaDurableTaskStepIdempotencyKey({ ...TASK, tenancy: { scope: "org", orgId: "acme" } })
    ];
    expect(new Set([...keys, LEGACY_KEY]).size).toBe(keys.length + 1);
    for (const key of keys) expect(key).toMatch(KEY);
  });
});

describe("one journal shared by two tenants: activity and compute steps", () => {
  const CHARGE = { taskId: "nightly-charge", epochId: "2026-10-21" } as const;
  /** One tenant's run of a charge activity and a compute step; `calls` collects the activity's tenants. */
  async function charge(journal: InMemoryOmegaDurableTaskJournalStore, orgId: string, calls: string[], tenancy?: { readonly orgId: string }, compute = true) {
    const steps: OmegaDurableTaskStepDefinition[] = [
      { stepId: "charge", stepKind: "activity", input: { orgId }, handler: () => { calls.push(orgId); return { result: { chargedFor: orgId } }; } },
      ...(compute ? [{ stepId: "total", stepKind: "compute" as const, handler: () => ({ result: { totalFor: orgId } }) }] : [])
    ];
    return await runOmegaDurableTaskEpoch({ ...CHARGE, journal, steps, at: AT, ...(tenancy !== undefined ? { tenancy } : {}) });
  }

  it("with the epoch's tenancy, each tenant's activity runs and returns its own result, and its compute step is its own", async () => {
    const journal = new InMemoryOmegaDurableTaskJournalStore();
    const calls: string[] = [];
    const acme = await charge(journal, "acme", calls, { orgId: "acme" });
    const globex = await charge(journal, "globex", calls, { orgId: "globex" });
    expect(calls).toEqual(["acme", "globex"]);
    expect(globex.steps.map((step) => [step.status, step.replayed, step.result])).toEqual([
      ["succeeded", false, { chargedFor: "globex" }], ["succeeded", false, { totalFor: "globex" }]
    ]);
    expect(globex.steps[0]!.idempotencyKey).not.toBe(acme.steps[0]!.idempotencyKey);
    // The same tenant again: replayed, not charged twice.
    const again = await charge(journal, "acme", calls, { orgId: "acme" });
    expect([calls, again.steps[0]!.replayed, again.steps[0]!.result]).toEqual([["acme", "globex"], true, { chargedFor: "acme" }]);
  });

  it("without a tenancy the keys are f49b64885's: the runner knows no tenant, so the second run is the first one's step (documented)", async () => {
    const journal = new InMemoryOmegaDurableTaskJournalStore();
    const calls: string[] = [];
    const acme = await charge(journal, "acme", calls, undefined, false);
    expect(acme.steps[0]!.idempotencyKey).toBe("dtsk-e3ce1bfdff7bb15d7c2ea53b");
    const globex = await charge(journal, "globex", calls, undefined, false);
    expect([calls, globex.steps[0]!.replayed, globex.steps[0]!.result]).toEqual([["acme"], true, { chargedFor: "acme" }]);
    // A compute step that returns another result for the second tenant is refused as a changed result.
    const shared = new InMemoryOmegaDurableTaskJournalStore();
    await charge(shared, "acme", calls);
    await expect(charge(shared, "globex", calls)).rejects.toThrow(/journal transition conflict for dtsk-[0-9a-f]{24}: cannot replace succeeded with succeeded/);
  });
});

describe("applyOmegaDurableTaskMemoryWriteStep reads the store before it journals the step", () => {
  it("a store that refuses the read leaves no started entry in the journal", async () => {
    const memory = new InMemoryMemoryStore();
    const leaseForStep = await lease(memory);
    const refusing = new Proxy(memory, {
      get(target, property, receiver) {
        if (property === "list") return async () => { throw new Error("refused: a list that names no tenant"); };
        const value = Reflect.get(target, property, receiver) as unknown;
        return typeof value === "function" ? (value as (...args: unknown[]) => unknown).bind(target) : value;
      }
    }) as InMemoryMemoryStore;
    const journal = new InMemoryOmegaDurableTaskJournalStore();
    await expect(applyOmegaDurableTaskMemoryWriteStep({ ...TASK, memory: refusing, journal, lease: leaseForStep, record: note("x", { orgId: "acme" }), at: AT }))
      .rejects.toThrow(/names no tenant/);
    // At f49b64885 the step was journaled "started" first, and replay then reported it interrupted.
    expect(await journal.list()).toEqual([]);
  });
});
