import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { buildContextPack } from "@omega/memory/stores";
import {
  FileContextRepairPolicyStore,
  FileContextVersionRegistry,
  FileContextVersionRepairPolicyApplicationStore,
  applyContextVersionRepairPolicy,
  bindContextRepairPolicy,
  compareContextVersionRepair,
  createContextVersionRecord,
  createContextVersionRepairOptimizationPlan,
  optInContextRepairPolicyAcrossUsers,
  rehearseContextVersionRepairOptimizationPlan,
  type ContextRepairPolicyCreateInput,
  type ContextVersionRecord,
  type ContextVersionRecordCreateInput
} from "./contexts.js";
import { RecentContextVersionRegistry } from "./default-context-versions.js";
import type { AgentSpec } from "./types.js";

const agent: AgentSpec = {
  id: "context-store-race",
  name: "Context store race",
  instructions: "Test context persistence.",
  model: "echo"
};
const generatedAt = "2030-01-01T00:00:00.000Z";

function captureInput(label: string): ContextVersionRecordCreateInput {
  return { pack: buildContextPack([], { query: label }), agent, source: "manual", label };
}

function application(label: string, preferred?: ContextVersionRecord) {
  const after = preferred ?? createContextVersionRecord(captureInput(`${label}-after`), { capturedAt: generatedAt });
  const before = createContextVersionRecord(captureInput(`${label}-before`), { capturedAt: after.capturedAt });
  const comparison = compareContextVersionRepair(before, after, { generatedAt });
  const plan = createContextVersionRepairOptimizationPlan(comparison, { generatedAt, minScoreToPromote: 0.5 });
  const rehearsal = rehearseContextVersionRepairOptimizationPlan(plan, {
    generatedAt,
    reviewedActionIds: plan.actions.filter((action) => action.status === "review_required").map((action) => action.id),
    completedActionIds: plan.actions.filter((action) => action.kind === "rehearse_repair").map((action) => action.id),
    rehearsalEvidenceRefs: [`rehearsal-${label}`]
  });
  return applyContextVersionRepairPolicy(rehearsal, {
    generatedAt, policyId: `policy-${label}`, actorId: "reviewer", applicationEvidenceRefs: [`review-${label}`]
  });
}

function policyInput(label: string, preferred?: ContextVersionRecord): ContextRepairPolicyCreateInput {
  return { application: application(label, preferred), policyId: `policy-${label}`, status: "promoted", reviewerId: "reviewer" };
}

type RecordId = { readonly id: string };
interface Writer {
  write(label: string): Promise<RecordId>;
  list(): Promise<RecordId[]>;
}
const cases: ReadonlyArray<{ readonly name: string; readonly open: (file: string) => Writer }> = [
  {
    name: "FileContextVersionRegistry.capture",
    open(file) {
      const store = new FileContextVersionRegistry(file);
      return { write: (label) => store.capture(captureInput(label)), list: () => store.list() };
    }
  },
  {
    name: "FileContextVersionRegistry.save",
    open(file) {
      const store = new FileContextVersionRegistry(file);
      return { write: (label) => store.save(createContextVersionRecord(captureInput(label))), list: () => store.list() };
    }
  },
  {
    name: "FileContextVersionRepairPolicyApplicationStore.save",
    open(file) {
      const store = new FileContextVersionRepairPolicyApplicationStore(file);
      return { write: (label) => store.save(application(label)), list: () => store.list() };
    }
  },
  {
    name: "FileContextRepairPolicyStore.save",
    open(file) {
      const store = new FileContextRepairPolicyStore(file);
      return { write: (label) => store.save(policyInput(label)), list: () => store.list() };
    }
  }
];

async function withFile(run: (file: string) => Promise<void>): Promise<void> {
  const directory = await mkdtemp(join(tmpdir(), "omega-context-stores-race-"));
  try {
    await run(join(directory, "records.json"));
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

for (const scenario of cases) {
  describe(scenario.name, () => {
    it("keeps both acknowledged overlapping writes from separate instances", async () => {
      await withFile(async (file) => {
        const a = scenario.open(file);
        const b = scenario.open(file);
        // At RC1 both loads complete before either write continuation: A replaces B's record.
        const pendingB = b.write("b");
        const savedA = await a.write("a");
        const savedB = await pendingB;
        expect((await scenario.open(file).list()).map((record) => record.id).sort())
          .toEqual([savedA.id, savedB.id].sort());
      });
    }, 30_000);

    for (const instances of [1, 2]) {
      it(`keeps 30 acknowledged concurrent writes using ${instances} instance(s)`, async () => {
        await withFile(async (file) => {
          const a = scenario.open(file);
          const b = instances === 1 ? a : scenario.open(file);
          const saved = await Promise.all(Array.from({ length: 30 }, (_, index) =>
            (index % 2 === 0 ? a : b).write(`record-${index}`)));
          expect(new Set(saved.map((record) => record.id)).size).toBe(30);
          expect((await scenario.open(file).list()).map((record) => record.id).sort())
            .toEqual(saved.map((record) => record.id).sort());
        });
      }, 30_000);
    }
  });
}

describe("FileContextRepairPolicyStore pending-write retention", () => {
  for (const operation of ["promote", "save"] as const) {
    it(`protects the preferred context while ${operation} waits for its file lock`, async () => {
      await withFile(async (file) => {
        const policies = new FileContextRepairPolicyStore(file);
        const versions = new RecentContextVersionRegistry(undefined, policies);
        const oldest = await versions.capture(captureInput("preferred-oldest"));
        for (let index = 1; index < versions.maxRecords; index++) {
          await versions.capture(captureInput(`history-${index}`));
        }
        expect(versions.size).toBe(versions.maxRecords);
        const input = policyInput("prefer-oldest", oldest);
        expect(input.application.applied).toBe(true);
        expect(input.application.policyPatch.preferredContextRecordId).toBe(oldest.id);
        const candidate = await policies.save({ ...input, status: "candidate" });
        await policies.list(); // A stable candidate-only snapshot must not mask the missing pending pin.

        // The lock's asynchronous mkdir yields while capture can finish its lock-free policy scan.
        const pending = operation === "promote" ? policies.promote(candidate.id) : policies.save(input);
        const [captured, promoted] = await Promise.all([
          versions.capture(captureInput("over-bound")), pending
        ]);
        expect(promoted.status).toBe("promoted");
        expect(promoted.policyPatch.preferredContextRecordId).toBe(oldest.id);
        expect(await versions.get(oldest.id)).toEqual(oldest);
        expect(await versions.get(captured.id)).toEqual(captured);
        expect((await new FileContextRepairPolicyStore(file).get(promoted.id))?.status).toBe("promoted");

        // Finished writes must release conservative pins so unpreferred history can be evicted again.
        await policies.retire(promoted.id);
        await versions.capture(captureInput("after-retirement"));
        expect(await versions.get(oldest.id)).toBeUndefined();
        expect(versions.size).toBe(versions.maxRecords);
      });
    }, 30_000);
  }

  for (const maxRecords of [1, undefined]) {
    for (const operation of ["promote", "save"] as const) {
      it(`shares pending ${operation} pins across instances at the ${maxRecords ?? "default"} bound`, async () => {
        await withFile(async (file) => {
          const reader = new FileContextRepairPolicyStore(file);
          const writer = new FileContextRepairPolicyStore(relative(process.cwd(), file));
          const versions = new RecentContextVersionRegistry(maxRecords, reader);
          const oldest = await versions.capture(captureInput("shared-preferred"));
          for (let index = 1; index < versions.maxRecords; index++) {
            await versions.capture(captureInput(`shared-history-${index}`));
          }
          const input = { ...policyInput("shared-preference", oldest), binding: bindContextRepairPolicy(oldest) };
          expect(input.application.applied).toBe(true);
          expect(input.application.policyPatch.preferredContextRecordId).toBe(oldest.id);
          const candidate = await writer.save({ ...input, status: "candidate" });
          expect((await reader.list()).map((record) => record.status)).toEqual(["candidate"]);

          // A stable reader snapshot must still see another instance's pending write before
          // the writer acquires its asynchronous directory lock. Both paths resolve identically.
          const pending = operation === "promote" ? writer.promote(candidate.id) : writer.save(input);
          const [captured, promoted] = await Promise.all([
            versions.capture(captureInput("shared-over-bound")), pending
          ]);
          expect(promoted.status).toBe("promoted");
          expect(promoted.policyPatch.preferredContextRecordId).toBe(oldest.id);
          expect(await versions.get(oldest.id)).toEqual(oldest);
          expect(await versions.get(captured.id)).toEqual(captured);
          expect((await new FileContextRepairPolicyStore(file).get(promoted.id))?.status).toBe("promoted");

          await writer.retire(promoted.id);
          await versions.capture(captureInput("shared-after-retirement"));
          expect(await versions.get(oldest.id)).toBeUndefined();
          expect(versions.size).toBe(versions.maxRecords);
        });
      }, 30_000);
    }
  }

  it("releases shared pending pins after another instance's review fails", async () => {
    await withFile(async (file) => {
      const reader = new FileContextRepairPolicyStore(file);
      const writer = new FileContextRepairPolicyStore(file);
      const versions = new RecentContextVersionRegistry(1, reader);
      const oldest = await versions.capture(captureInput("shared-before-failure"));
      await expect(writer.promote("missing-policy")).rejects.toThrow("Context repair policy not found");
      const newest = await versions.capture(captureInput("shared-after-failure"));
      expect(await versions.get(oldest.id)).toBeUndefined();
      expect((await versions.list()).map((record) => record.id)).toEqual([newest.id]);
    });
  }, 30_000);

  it("does not share pending pins between different policy files", async () => {
    await withFile(async (file) => {
      const reader = new FileContextRepairPolicyStore(file);
      const writer = new FileContextRepairPolicyStore(`${file}.other`);
      const versions = new RecentContextVersionRegistry(1, reader);
      const oldest = await versions.capture(captureInput("different-file-oldest"));
      const [newest] = await Promise.all([
        versions.capture(captureInput("different-file-newest")), writer.save(policyInput("unrelated", oldest))
      ]);
      expect(await versions.get(oldest.id)).toBeUndefined();
      expect((await versions.list()).map((record) => record.id)).toEqual([newest.id]);
    });
  }, 30_000);

  it("releases pending pins when a queued review fails", async () => {
    await withFile(async (file) => {
      const policies = new FileContextRepairPolicyStore(file);
      const versions = new RecentContextVersionRegistry(1, policies);
      const oldest = await versions.capture(captureInput("before-failed-review"));
      await expect(policies.promote("missing-policy")).rejects.toThrow("Context repair policy not found");
      const newest = await versions.capture(captureInput("after-failed-review"));
      expect(await versions.get(oldest.id)).toBeUndefined();
      expect((await versions.list()).map((record) => record.id)).toEqual([newest.id]);
    });
  }, 30_000);
});

describe("FileContextRepairPolicyStore reviews", () => {
  for (const allow of [true, false]) {
    it(`preserves retirement when a concurrent cross-user ${allow ? "opt-in" : "revoke"} reads the old status`, async () => {
      await withFile(async (file) => {
        const a = new FileContextRepairPolicyStore(file);
        const b = new FileContextRepairPolicyStore(file);
        const preferred = createContextVersionRecord({
          ...captureInput("user-bound"),
          context: { runId: "capture", traceId: "capture", agent, orgId: "org-a", userId: "user-a" }
        }, { capturedAt: generatedAt });
        const policy = await a.save({
          ...policyInput("opt-in-retire", preferred), binding: bindContextRepairPolicy(preferred)
        });
        const approval = {
          policyRecordId: policy.id, actorId: "admin-a", actorRole: "org_admin", orgId: "org-a", approved: true
        };
        if (!allow) await optInContextRepairPolicyAcrossUsers(a, approval);
        expect((await b.get(policy.id))?.status).toBe("promoted");

        // Retirement queues first but yields to asynchronous lock acquisition. The opt-in's
        // unlocked get sees promoted; its review must decide again after retirement commits.
        const pendingRetire = a.retire(policy.id, { reviewerId: "reviewer", reviewNotes: "Withdraw policy" });
        const pendingOptIn = optInContextRepairPolicyAcrossUsers(b, { ...approval, allow });
        const [retired, optedIn] = await Promise.all([pendingRetire, pendingOptIn]);
        expect(retired.status).toBe("retired");
        const persisted = await new FileContextRepairPolicyStore(file).get(policy.id);
        expect(persisted?.status).toBe("retired");
        expect(optedIn.record.status).toBe("retired");
        expect(persisted?.reviewNotes).toBe("Withdraw policy");
        expect(persisted?.crossUserOptIn).toEqual(optedIn.receipt);
        expect(optedIn.receipt).toMatchObject({ allow, policyRecordId: policy.id, orgId: "org-a", userId: "user-a" });
      });
    }, 30_000);
  }

  for (const allow of [true, false]) {
    it(`preserves retirement when cross-user ${allow ? "opt-in" : "revoke"} uses an independently loaded file store`, async () => {
      vi.resetModules();
      const copyB = await import("./contexts.js");
      expect(copyB.FileContextRepairPolicyStore).not.toBe(FileContextRepairPolicyStore);
      await withFile(async (file) => {
        const a = new copyB.FileContextRepairPolicyStore(file);
        const b = new copyB.FileContextRepairPolicyStore(file);
        const preferred = createContextVersionRecord({
          ...captureInput("cross-copy-user-bound"),
          context: { runId: "capture", traceId: "capture", agent, orgId: "org-a", userId: "user-a" }
        }, { capturedAt: generatedAt });
        const policy = await a.save({
          ...policyInput("cross-copy-retire", preferred), binding: bindContextRepairPolicy(preferred)
        });
        const approval = {
          policyRecordId: policy.id, actorId: "admin-a", actorRole: "org_admin", orgId: "org-a", approved: true
        };
        if (!allow) await optInContextRepairPolicyAcrossUsers(a, approval);
        expect((await b.get(policy.id))?.status).toBe("promoted");

        // Copy B's stores share a writer queue. Copy A's helper sees the pre-retirement
        // snapshot, but must discover B's locked review without constructor identity.
        const pendingRetire = a.retire(policy.id, { reviewerId: "reviewer", reviewNotes: "Withdraw across copies" });
        const pendingOptIn = optInContextRepairPolicyAcrossUsers(b, { ...approval, allow });
        const [retired, optedIn] = await Promise.all([pendingRetire, pendingOptIn]);
        expect(retired.status).toBe("retired");
        const persisted = await new copyB.FileContextRepairPolicyStore(file).get(policy.id);
        expect(persisted?.status).toBe("retired");
        expect(optedIn.record.status).toBe("retired");
        expect(persisted?.reviewNotes).toBe("Withdraw across copies");
        expect(persisted?.crossUserOptIn).toEqual(optedIn.receipt);
        expect(optedIn.receipt).toMatchObject({ allow, policyRecordId: policy.id, orgId: "org-a", userId: "user-a" });
      });
    }, 30_000);
  }

  it("keeps get/review-only adapters compatible with opt-in and revoke", async () => {
    await withFile(async (file) => {
      const policies = new FileContextRepairPolicyStore(file);
      const preferred = createContextVersionRecord({
        ...captureInput("legacy-user-bound"),
        context: { runId: "capture", traceId: "capture", agent, orgId: "org-a", userId: "user-a" }
      }, { capturedAt: generatedAt });
      const policy = await policies.save({
        ...policyInput("legacy-opt-in", preferred), binding: bindContextRepairPolicy(preferred)
      });
      const legacy = { get: policies.get.bind(policies), review: policies.review.bind(policies) };
      for (const allow of [true, false]) {
        const result = await optInContextRepairPolicyAcrossUsers(legacy, {
          policyRecordId: policy.id, actorId: "admin-a", actorRole: "org_admin", orgId: "org-a", approved: true, allow
        });
        expect(result.record.status).toBe("promoted");
        expect(result.receipt.allow).toBe(allow);
        expect((await new FileContextRepairPolicyStore(file).get(policy.id))?.crossUserOptIn).toEqual(result.receipt);
      }
    });
  }, 30_000);

  it("does not overwrite an acknowledged retirement when another record is promoted", async () => {
    await withFile(async (file) => {
      const a = new FileContextRepairPolicyStore(file);
      const b = new FileContextRepairPolicyStore(file);
      const retired = await a.save(policyInput("retire-me"));
      const candidate = await a.save({ ...policyInput("promote-me"), status: "candidate" });
      // Different policy ids: promotion must not change the retired record at all.
      const pendingRetire = b.retire(retired.id, { reviewerId: "reviewer" });
      const promoted = await a.promote(candidate.id, { reviewerId: "reviewer" });
      expect((await pendingRetire).status).toBe("retired");
      const fresh = new FileContextRepairPolicyStore(file);
      expect((await fresh.get(retired.id))?.status).toBe("retired");
      expect((await fresh.get(promoted.id))?.status).toBe("promoted");
      expect((await fresh.list()).map((record) => record.id).sort()).toEqual([retired.id, promoted.id].sort());
    });
  }, 30_000);

  it("allocates consecutive versions and retains supersession for concurrent promotions", async () => {
    await withFile(async (file) => {
      const a = new FileContextRepairPolicyStore(file);
      const b = new FileContextRepairPolicyStore(file);
      const saved = await Promise.all(Array.from({ length: 30 }, (_, index) =>
        (index % 2 === 0 ? a : b).save({ ...policyInput(`version-${index}`), policyId: "shared-policy" })));
      expect(saved.map((record) => record.version).sort((a, b) => a - b))
        .toEqual(Array.from({ length: 30 }, (_, index) => index + 1));
      const records = await new FileContextRepairPolicyStore(file).list();
      expect(records.map((record) => record.id).sort()).toEqual(saved.map((record) => record.id).sort());
      expect(records.filter((record) => record.status === "promoted").map((record) => record.version)).toEqual([30]);
      expect(records.filter((record) => record.status === "superseded")).toHaveLength(29);
    });
  }, 30_000);
});
