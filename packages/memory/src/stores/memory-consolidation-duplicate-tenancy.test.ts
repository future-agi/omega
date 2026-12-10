/**
 * S5 (round 0d), the same defect in consolidation: a duplicate is pruned only within one tenancy.
 *
 * `createMemoryConsolidationPlanFromBundle` proposes a `prune_record` for each record whose content duplicates a
 * stronger record's. Its duplicate key compared the scope, owner, workspace, agent, session and kind, but not the
 * organization. Two organizations can reuse a workspace, agent or session id (that is why recall treats the org as a
 * boundary above every tenant-bound scope), so one org's memory was proposed as a "duplicate" of another org's, and
 * an approved apply deleted it. This is the path `omega memory consolidation plan`, then `receipt create` and
 * `receipt apply`, runs.
 */
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, expect, it } from "vitest";
import {
  FileMemoryStore,
  applyMemoryConsolidationReceipt,
  createMemoryConsolidationPlanFromBundle,
  createMemoryConsolidationReceipt,
  rehearseMemoryConsolidationApply,
  type MemoryConsolidationPlan
} from "./memory.js";

const NOW = "2030-01-01T00:00:00.000Z";
const dirs: string[] = [];
afterEach(async () => {
  for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true });
});

function duplicatePrunes(plan: MemoryConsolidationPlan): string[] {
  return plan.actions
    .filter((action) => action.kind === "prune_memory" && action.metadata?.duplicate === true)
    .flatMap((action) => action.recordIds ?? []);
}

it("two orgs that reuse a workspace id keep their identical memories through plan and apply; a same-org duplicate is still pruned", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "omega-s5-consolidation-"));
  dirs.push(dir);
  const file = path.join(dir, "memory.json");
  const store = new FileMemoryStore(file, { embedder: null });
  const shared = { scope: "workspace", kind: "semantic", workspaceId: "default", agentId: "assistant" } as const;
  const acme = await store.put({ ...shared, orgId: "acme", content: "Deploys freeze on Fridays.", tags: [], importance: 0.9 });
  const globex = await store.put({ ...shared, orgId: "globex", content: "Deploys freeze on Fridays.", tags: [], importance: 0.6 });
  // The positive twin: the same org's own weaker copy, which consolidation exists to remove.
  const acmeCopy = await store.put({ ...shared, orgId: "acme", content: "deploys  freeze on fridays.", tags: [], importance: 0.4 });

  const bundle = await store.exportSnapshot({ label: "s5-source", includeOperations: true });
  const plan = createMemoryConsolidationPlanFromBundle(bundle, { now: NOW, reviewerId: "op" });
  // Before S5: [globex.id, acmeCopy.id], i.e. globex's record was a "duplicate" of acme's.
  expect(duplicatePrunes(plan)).toEqual([acmeCopy.id]);

  const receipt = createMemoryConsolidationReceipt(plan, {
    now: NOW, actorId: "op", reviewerId: "op", reviewStatus: "approved",
    reviewEvidenceRefs: ["review:s5"], evalEvidenceRefs: ["eval:s5"], requireEvalEvidence: true
  });
  expect(receipt.status).toBe("ready");
  const rehearsal = rehearseMemoryConsolidationApply(receipt, {
    now: NOW, actorId: "op", reviewerId: "op", rehearsalEvidenceRefs: ["rehearsal:s5"],
    rehearsedActionIds: receipt.actions.map((action) => action.id)
  });
  const applied = await applyMemoryConsolidationReceipt({
    memory: store, sourceBundle: bundle, receipt, rehearsal, mode: "apply", now: NOW, actorId: "op", reviewerId: "op"
  });
  expect(rehearsal.status).toBe("ready");
  expect(applied).toMatchObject({ status: "applied", applied: true });

  const after = await new FileMemoryStore(file, { embedder: null }).list();
  expect(after.map((record) => record.id).sort()).toEqual([acme.id, globex.id].sort());
  expect(after.find((record) => record.id === globex.id)).toMatchObject({ orgId: "globex", content: "Deploys freeze on Fridays." });
});
