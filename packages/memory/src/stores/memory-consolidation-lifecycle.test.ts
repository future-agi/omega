/**
 * The consolidation lifecycle on a store that lives on DISK: plan from a snapshot bundle, receipt under
 * each review decision, rehearsal, drift-guarded apply, undo rehearsal, rollback, and the receipt /
 * rollback stores with their filters. The scenario has duplicates, expired, stale-working and
 * promotable records, so each action kind is checked by what it does to the store, not by a count.
 */
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  FileMemoryConsolidationReceiptStore,
  FileMemoryConsolidationRollbackApplyStore,
  FileMemoryStore,
  InMemoryMemoryConsolidationReceiptStore,
  InMemoryMemoryConsolidationRollbackApplyStore,
  applyMemoryConsolidationReceipt,
  applyMemoryConsolidationRollback,
  createMemoryConsolidationCycleDueState,
  createMemoryConsolidationPlanForRecordWrite,
  createMemoryConsolidationPlanFromBundle,
  createMemoryConsolidationReceipt,
  createMemoryConsolidationRollbackApplyProofReceipt,
  createMemoryRestCyclePressureFromBundle,
  filterMemoryConsolidationReceipts,
  filterMemoryConsolidationRollbackApplyResults,
  memoryConsolidationApplyRehearsalToJson,
  memoryConsolidationCycleResultToJson,
  memoryConsolidationPlanToJson,
  memoryConsolidationReceiptToJson,
  memoryRestCyclePressureToJson,
  rehearseMemoryConsolidationApply,
  rehearseMemoryConsolidationUndo,
  runMemoryConsolidationCycle,
  summarizeMemoryConsolidationApplyRehearsal,
  summarizeMemoryConsolidationApplyResult,
  summarizeMemoryConsolidationRollbackApplyResult,
  summarizeMemoryConsolidationUndoRehearsal,
  memoryConsolidationApplyResultToJson,
  memoryConsolidationUndoRehearsalToJson,
  summarizeMemoryConsolidationCycleResult,
  summarizeMemoryConsolidationReceipt,
  summarizeMemoryRestCyclePressure
} from "./memory.js";

const dirs: string[] = [];
afterEach(async () => {
  while (dirs.length > 0) await rm(dirs.pop()!, { recursive: true, force: true });
});
async function tmp(): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), "omega-consolidation-life-"));
  dirs.push(dir);
  return dir;
}

const W = "ws_life";
const NOW = "2030-01-01T00:00:00.000Z";

async function seed(file: string) {
  const store = new FileMemoryStore(file, { embedder: null, encryption: false });
  const stale = await store.put({ scope: "workspace", kind: "working", workspaceId: W, agentId: "a1", content: "drill scratch notes", tags: [], importance: 0.5 });
  const procedure = await store.put({ scope: "workspace", kind: "episodic", workspaceId: W, agentId: "a1", content: "Before launch verify workflow proof and rollback proof.", tags: ["procedure"], importance: 0.92 });
  const expired = await store.put({ scope: "workspace", kind: "semantic", workspaceId: W, agentId: "a1", content: "temporary bridge url", tags: [], importance: 0.3, metadata: { expiresAt: "2020-01-01T00:00:00.000Z" } });
  const keeper = await store.put({ scope: "workspace", kind: "semantic", workspaceId: W, agentId: "a1", content: "Release   notes are  due FRIDAY", tags: [], importance: 0.9 });
  const dupe = await store.put({ scope: "workspace", kind: "semantic", workspaceId: W, agentId: "a1", content: "release notes are due friday", tags: [], importance: 0.4 });
  return { store, stale, procedure, expired, keeper, dupe };
}

describe("memory consolidation on a file store", () => {
  it("plans every action kind, gates it by review, applies only when current, and rolls back exactly", async () => {
    const dir = await tmp();
    const file = path.join(dir, "memory.json");
    const { store, stale, procedure, expired, keeper, dupe } = await seed(file);
    const bundle = await store.exportSnapshot({ label: "life-source", includeOperations: true });

    const plan = createMemoryConsolidationPlanFromBundle(bundle, { now: NOW, reviewerId: "op" });
    const kinds = plan.actions.map((a) => a.kind);
    expect(kinds).toEqual(expect.arrayContaining(["archive_working_memory", "prune_memory", "refresh_retrieval_index"]));
    const pruned = plan.actions.filter((a) => a.kind === "prune_memory").flatMap((a) => a.targetIds ?? a.recordIds ?? []);
    expect(JSON.stringify(plan.actions.filter((a) => a.kind === "prune_memory"))).toContain(expired.id);
    expect(JSON.stringify(plan.actions.filter((a) => a.kind === "prune_memory"))).toContain(dupe.id);
    expect(JSON.stringify(plan.actions.filter((a) => a.kind === "prune_memory"))).not.toContain(keeper.id);
    void pruned;
    expect(memoryConsolidationPlanToJson(plan)).toMatchObject({ id: plan.id, status: plan.status });
    // nothing was touched by planning
    expect((await new FileMemoryStore(file, { embedder: null, encryption: false }).list()).map((r) => r.id).sort()).toEqual([stale.id, procedure.id, expired.id, keeper.id, dupe.id].sort());

    // A pending review holds; a rejected review blocks; only an approved one is apply-ready.
    const held = createMemoryConsolidationReceipt(plan, { now: NOW });
    expect(held).toMatchObject({ status: "held", applyDecision: "hold" });
    const rejected = createMemoryConsolidationReceipt(plan, { now: NOW, reviewStatus: "rejected", reviewerId: "op" });
    expect(rejected).toMatchObject({ status: "blocked", applyDecision: "blocked" });
    const receipt = createMemoryConsolidationReceipt(plan, {
      now: NOW, actorId: "a1", reviewerId: "op", reviewStatus: "approved",
      reviewEvidenceRefs: ["review:ok"], evalEvidenceRefs: ["eval:ok"], requireEvalEvidence: true
    });
    expect(receipt).toMatchObject({ status: "ready", applyDecision: "apply" });
    expect(summarizeMemoryConsolidationReceipt(receipt)).toMatchObject({ status: "ready" });
    expect(memoryConsolidationReceiptToJson(receipt)).toMatchObject({ id: receipt.id, status: "ready" });

    const rehearsal = rehearseMemoryConsolidationApply(receipt, { now: NOW, actorId: "a1", reviewerId: "op", rehearsalEvidenceRefs: ["rehearsal:ok"], rehearsedActionIds: receipt.actions.map((a) => a.id) });
    expect(rehearsal.status).toBe("ready");
    expect(summarizeMemoryConsolidationApplyRehearsal(rehearsal)).toMatchObject({ status: "ready" });
    expect(memoryConsolidationApplyRehearsalToJson(rehearsal)).toMatchObject({ id: rehearsal.id });

    // Held receipt / missing rehearsal can never apply.
    const heldApply = await applyMemoryConsolidationReceipt({ memory: store, sourceBundle: bundle, receipt: held, mode: "apply", now: NOW });
    expect(heldApply).toMatchObject({ status: "blocked", applied: false });
    const noRehearsal = await applyMemoryConsolidationReceipt({ memory: store, sourceBundle: bundle, receipt, mode: "apply", now: NOW });
    expect(noRehearsal).toMatchObject({ status: "blocked", applied: false });
    expect((await store.list()).length).toBe(5);

    // Drift: a record arrives after the export. Blocked by default; allowed only when asked, and kept.
    const late = await store.put({ scope: "workspace", kind: "working", workspaceId: W, agentId: "a1", content: "arrived after export", tags: [], importance: 0.6 });
    const drifted = await applyMemoryConsolidationReceipt({ memory: store, sourceBundle: bundle, receipt, rehearsal, mode: "apply", now: NOW });
    expect(drifted).toMatchObject({ status: "blocked", applied: false });
    expect(drifted.checks).toEqual(expect.arrayContaining([expect.objectContaining({ name: "source_snapshot_current", status: "failed" })]));
    await store.delete(late.id);

    const dry = await applyMemoryConsolidationReceipt({ memory: store, sourceBundle: bundle, receipt, rehearsal, now: NOW, includeCandidateBundle: true });
    expect(dry).toMatchObject({ status: "ready", applied: false });
    expect(dry.prunedRecordIds).toEqual(expect.arrayContaining([expired.id, dupe.id]));
    expect((await store.list()).length).toBe(5);

    const applied = await applyMemoryConsolidationReceipt({ memory: store, sourceBundle: bundle, receipt, rehearsal, mode: "apply", now: NOW, actorId: "a1", reviewerId: "op", includeCandidateBundle: true });
    expect(applied).toMatchObject({ status: "applied", applied: true });
    const after = await new FileMemoryStore(file, { embedder: null, encryption: false }).list();
    const byId = new Map(after.map((r) => [r.id, r]));
    expect(byId.has(expired.id)).toBe(false);
    expect(byId.has(dupe.id)).toBe(false);
    expect(byId.has(keeper.id)).toBe(true);
    expect(byId.get(stale.id)?.kind).toBe("episodic");
    expect(byId.get(procedure.id)?.kind).toBe("procedural");

    const undo = rehearseMemoryConsolidationUndo(receipt, {
      now: NOW, actorId: "a1", reviewerId: "op", releaseId: "rel", applyResult: applied,
      releaseEvidenceRefs: ["rel:ok"], rehearsalEvidenceRefs: ["undo:ok"],
      requireAppliedResult: true, requireReleaseEvidence: true, requireRehearsalEvidence: true
    });
    expect(undo).toMatchObject({ status: "ready", restorable: true });
    expect(memoryConsolidationApplyResultToJson(applied)).toMatchObject({ id: applied.id, status: "applied", applied: true });
    expect(summarizeMemoryConsolidationApplyResult(applied)).toMatchObject({ status: "applied", applied: true });
    expect(memoryConsolidationUndoRehearsalToJson(undo)).toMatchObject({ id: undo.id, status: "ready" });
    expect(summarizeMemoryConsolidationUndoRehearsal(undo)).toMatchObject({ status: "ready", restorable: true });

    const rollbackArgs = { memory: store, rollbackBundle: bundle, receipt, undoRehearsal: undo, applyResult: applied, expectedCurrentBundle: applied.candidateBundle, now: NOW, actorId: "a1", reviewerId: "op", releaseId: "rel", releaseEvidenceRefs: ["rel:ok"], rollbackEvidenceRefs: ["undo:ok"] };
    const rbDry = await applyMemoryConsolidationRollback({ ...rollbackArgs, mode: "dry_run", now: "2030-01-01T01:00:00.000Z" });
    expect(rbDry).toMatchObject({ status: "ready", applied: false });
    const rbUnapproved = await applyMemoryConsolidationRollback({ ...rollbackArgs, mode: "apply", now: "2030-01-01T02:00:00.000Z" });
    expect(rbUnapproved).toMatchObject({ status: "blocked", applied: false });
    expect((await store.list()).some((r) => r.id === expired.id)).toBe(false);
    const rb = await applyMemoryConsolidationRollback({ ...rollbackArgs, mode: "apply", now: "2030-01-01T03:00:00.000Z", approvedBy: "op", approvalEvidenceRefs: ["approval:ok"] });
    expect(rb).toMatchObject({ status: "applied", applied: true });
    expect(summarizeMemoryConsolidationRollbackApplyResult(rb)).toMatchObject({ status: "applied", applied: true, receiptId: receipt.id });
    const restored = await new FileMemoryStore(file, { embedder: null, encryption: false }).list();
    expect(restored.map((r) => r.id).sort()).toEqual([stale.id, procedure.id, expired.id, keeper.id, dupe.id].sort());
    expect(restored.find((r) => r.id === stale.id)?.kind).toBe("working");
    expect(await readFile(file, "utf8")).toContain("drill scratch notes");

    const proof = createMemoryConsolidationRollbackApplyProofReceipt(rb);
    expect(proof).toMatchObject({ status: "passed", surface: "memory-consolidation-rollback-apply" });
    expect(JSON.stringify(proof)).not.toContain("drill scratch notes"); // proofs carry ids and hashes, never content

    // Stores and filters
    const receiptStore = new FileMemoryConsolidationReceiptStore(path.join(dir, "receipts.json"));
    const memReceipts = new InMemoryMemoryConsolidationReceiptStore();
    for (const r of [held, rejected, receipt]) {
      await receiptStore.save(r);
      await memReceipts.save(r);
    }
    for (const s of [receiptStore, memReceipts]) {
      expect((await s.list({ status: "ready" })).map((r) => r.id)).toEqual([receipt.id]);
      expect((await s.list({ reviewStatus: "rejected" })).map((r) => r.id)).toEqual([rejected.id]);
      expect(await s.get(held.id)).toMatchObject({ id: held.id });
      expect(await s.get("nope")).toBeUndefined();
      expect(await s.latest({ status: "held" })).toMatchObject({ id: held.id });
    }
    expect(filterMemoryConsolidationReceipts([held, rejected, receipt], { applyDecision: "apply" }).map((r) => r.id)).toEqual([receipt.id]);
    expect(filterMemoryConsolidationReceipts([held, rejected, receipt], { limit: 1 })).toHaveLength(1);

    const rbStore = new FileMemoryConsolidationRollbackApplyStore(path.join(dir, "rollbacks.json"));
    const rbMem = new InMemoryMemoryConsolidationRollbackApplyStore();
    for (const r of [rbDry, rbUnapproved, rb]) {
      await rbStore.save(r);
      await rbMem.save(r);
    }
    for (const s of [rbStore, rbMem]) {
      expect((await s.list({ status: "applied" })).map((r) => r.id)).toEqual([rb.id]);
      expect((await s.list({ mode: "dry_run" })).map((r) => r.id)).toEqual([rbDry.id]);
      expect(await s.latest({ receiptId: receipt.id })).toMatchObject({ id: rb.id });
      expect(await s.get(rb.id)).toMatchObject({ id: rb.id });
      expect(await s.get("nope")).toBeUndefined();
    }
    expect(filterMemoryConsolidationRollbackApplyResults([rbDry, rbUnapproved, rb], { status: "blocked" }).map((r) => r.id)).toEqual([rbUnapproved.id]);
  }, 60_000);

  it("a record-write plan is deterministic, orders write before index refresh, and applying its receipt adds exactly that record", async () => {
    const dir = await tmp();
    const { store } = await seed(path.join(dir, "memory.json"));
    const bundle = await store.exportSnapshot({ includeOperations: true });
    const input = { scope: "workspace", kind: "semantic", workspaceId: W, agentId: "a1", content: "the vault code rotates monthly", tags: [], importance: 0.8 } as const;
    const first = createMemoryConsolidationPlanForRecordWrite(bundle, input, { now: NOW, reviewerId: "op" });
    const second = createMemoryConsolidationPlanForRecordWrite(bundle, input, { now: NOW, reviewerId: "op" });
    expect(second.record.id).toBe(first.record.id);
    expect(second.plan.id).toBe(first.plan.id);
    const [write, refresh] = first.plan.actions;
    expect(write).toMatchObject({ kind: "write_memory_record", recordIds: [first.record.id], priority: "high" });
    expect(refresh).toMatchObject({ kind: "refresh_retrieval_index", dependsOnActionIds: [write!.id] });
    expect(createMemoryConsolidationPlanForRecordWrite(bundle, { ...input, content: "different" }, { now: NOW }).record.id).not.toBe(first.record.id);

    const receipt = createMemoryConsolidationReceipt(first.plan, { now: NOW, actorId: "a1", reviewerId: "op", reviewStatus: "approved", reviewEvidenceRefs: ["review:ok"], evalEvidenceRefs: ["eval:ok"], requireEvalEvidence: true });
    const rehearsal = rehearseMemoryConsolidationApply(receipt, { now: NOW, actorId: "a1", reviewerId: "op", rehearsalEvidenceRefs: ["r:ok"], rehearsedActionIds: receipt.actions.map((a) => a.id) });
    const applied = await applyMemoryConsolidationReceipt({ memory: store, sourceBundle: bundle, receipt, rehearsal, mode: "apply", now: NOW });
    expect(applied.status).toBe("applied");
    expect((await store.list()).filter((r) => r.content === "the vault code rotates monthly").map((r) => r.id)).toEqual([first.record.id]);
  });

  it("the rest-cycle pressure counts what the store really holds", async () => {
    const dir = await tmp();
    const { store } = await seed(path.join(dir, "memory.json"));
    const bundle = await store.exportSnapshot({ includeOperations: true });
    const pressure = createMemoryRestCyclePressureFromBundle(bundle, { now: NOW, maxWorkingMemoryAgeMs: 0 });
    expect(pressure.pressure).toMatchObject({ records: 5, staleWorkingMemory: 1, duplicatePruneCandidates: 1, expiredPruneCandidates: 1 });
    expect(memoryRestCyclePressureToJson(pressure)).toMatchObject({ id: pressure.id });
    expect(summarizeMemoryRestCyclePressure(pressure)).toMatchObject({ status: pressure.status });
    expect(pressure.recommendedNextActions.length).toBeGreaterThan(0);
    const calm = createMemoryRestCyclePressureFromBundle(await new FileMemoryStore(path.join(dir, "empty.json"), { embedder: null, encryption: false }).exportSnapshot(), { now: NOW });
    expect(calm.pressure).toMatchObject({ records: 0, staleWorkingMemory: 0 });
  });

  it("a contradiction between two records puts both ids into the plan's conflict-review action, and a dangling link is dropped by the snapshot", async () => {
    const dir = await tmp();
    const store = new FileMemoryStore(path.join(dir, "memory.json"), { embedder: null, encryption: false });
    const a = await store.put({ scope: "workspace", kind: "semantic", workspaceId: W, content: "deploys run on tuesday", tags: [], importance: 0.8 });
    const b = await store.put({ scope: "workspace", kind: "semantic", workspaceId: W, content: "deploys run on thursday", tags: [], importance: 0.7 });
    await store.createLink({ sourceId: a.id, targetId: b.id, kind: "contradicts" });
    await store.createLink({ sourceId: a.id, targetId: "ghost_endpoint", kind: "updates" });
    const plan = createMemoryConsolidationPlanFromBundle(await store.exportSnapshot({ includeOperations: true }), { now: NOW });
    const review = plan.actions.find((x) => x.kind === "review_memory_conflict" || /conflict/i.test(x.kind));
    expect(review).toBeDefined();
    expect([...review!.recordIds].sort()).toEqual([a.id, b.id].sort());
    expect(review!.proposedMutation).toMatchObject({ kind: "review_conflict_links", missingEndpointIds: [] });
    // A snapshot bundle drops a link whose endpoint is gone, so a plan built from a bundle never carries the
    // dangling "updates" link: only the contradiction is left for review.
    expect(review!.linkIds).toHaveLength(1);
    expect(JSON.stringify(review)).not.toContain("ghost_endpoint");
    expect(plan.status).not.toBe("ready"); // an open conflict holds the plan for a person
  });

  it("the due state: never run, not yet due, due after the interval, forced", () => {
    expect(createMemoryConsolidationCycleDueState({ now: NOW })).toMatchObject({ due: true, reason: "never_run" });
    expect(createMemoryConsolidationCycleDueState({ now: NOW, intervalMs: 3_600_000, lastRunAt: "2029-12-31T23:30:00.000Z" })).toMatchObject({ due: false, reason: "not_due", remainingMs: 1_800_000 });
    expect(createMemoryConsolidationCycleDueState({ now: NOW, intervalMs: 3_600_000, lastRunAt: "2029-12-31T22:00:00.000Z" })).toMatchObject({ due: true });
    expect(createMemoryConsolidationCycleDueState({ now: NOW, intervalMs: 3_600_000, lastRunAt: "2029-12-31T23:59:00.000Z", force: true })).toMatchObject({ due: true, reason: "forced" });
    expect(() => createMemoryConsolidationCycleDueState({ now: "not a date" })).toThrow();
    expect(() => createMemoryConsolidationCycleDueState({ now: NOW, intervalMs: -1 })).toThrow();
  });

  it("a scheduled cycle holds its receipt, skips until the interval passes, and never changes the store", async () => {
    const dir = await tmp();
    const { store } = await seed(path.join(dir, "memory.json"));
    const receiptStore = new FileMemoryConsolidationReceiptStore(path.join(dir, "receipts.json"));
    const before = (await store.list()).map((r) => r.id);

    const first = await runMemoryConsolidationCycle({ memory: store, receiptStore, scheduleId: "nightly", intervalMs: 3_600_000, now: NOW, reviewerId: "op" });
    expect(first).toMatchObject({ scheduleId: "nightly", status: "held", dueState: { reason: "never_run" } });
    expect(summarizeMemoryConsolidationCycleResult(first)).toMatchObject({ scheduleId: "nightly" });
    expect(memoryConsolidationCycleResultToJson(first)).toMatchObject({ scheduleId: "nightly" });

    const skipped = await runMemoryConsolidationCycle({ memory: store, receiptStore, scheduleId: "nightly", intervalMs: 3_600_000, now: "2030-01-01T00:20:00.000Z" });
    expect(skipped).toMatchObject({ status: "skipped", dueState: { due: false } });
    const later = await runMemoryConsolidationCycle({ memory: store, receiptStore, scheduleId: "nightly", intervalMs: 3_600_000, now: "2030-01-01T02:00:00.000Z" });
    expect(later.status).not.toBe("skipped");
    expect(await receiptStore.list({ scheduleId: "nightly" })).toHaveLength(2);
    expect((await store.list()).map((r) => r.id)).toEqual(before);

    await expect(runMemoryConsolidationCycle({ memory: store, scheduleId: "   " })).rejects.toThrow();
  }, 60_000);
});
