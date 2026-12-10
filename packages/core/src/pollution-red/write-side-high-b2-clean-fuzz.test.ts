/**
 * P-POLL B2.3: on a clean Object.prototype the own-property reads in core's run input (PP-43), memory tools (PP-40),
 * record builders (PP-38, PP-39) and durable-task journal keys and record ids (PP-15's core half) change nothing. A
 * seeded fuzz drives each and hashes every outcome (the run input the runtime receives, each tool result, each built
 * record, each journal key, replay and record id, refusals included) into one SHA-256 per family. The expected digests
 * were printed by this file at 89c484238 (P-POLL B2.2), before the fix. Ids minted at random are hashed by content.
 */
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { InMemoryMemoryStore } from "@omega/memory/stores";
import { afterEach, describe, expect, it, vi } from "vitest";
import { assertObjectPrototypeClean } from "../../../../scripts/lib/pollution-harness.mjs";
import {
  omegaDelegatedWorkTeamOptimizationProfileToMemoryRecordInput,
  omegaInteractiveWorkerResponderPolicyOptimizationProfileToMemoryRecordInput
} from "../delegated-work.js";
import { agent, agentStep, createOmega, defineWorkflow } from "../framework.js";
import {
  InMemoryMemoryConsolidationReceiptStore,
  InMemoryOmegaDurableTaskJournalStore,
  InMemoryOmegaDurableTaskMemoryRollbackBundleStore,
  createOmegaDurableTaskMemoryWriteStep,
  omegaDurableTaskStepIdempotencyKey,
  replayOmegaDurableTaskEpoch,
  runOmegaDurableTaskEpoch,
  type ContextLease,
  type MemoryConnector,
  type OmegaDurableTaskStepDefinition
} from "../index.js";
import { memoryTools } from "../memory-tools.js";
import { OmegaRuntime } from "../runtime.js";
import type { ModelProvider, ModelResponse, RunInput } from "../types.js";
import {
  createWorkflowDispatchPolicyPromotionReceipt,
  workflowDispatchPolicyPromotionReceiptToMemoryRecordInput,
  workflowDispatchPolicyPromotionReceiptToMemorySeed
} from "../workflow-dispatch-policy-receipts.js";
import { parseFuzzSums } from "./write-side-high-b2-clean-fuzz-sums.fixture.js";

/**
 * The digests this file printed at 89c484238 (P_POLL_B2_PRINT=1 prints the current ones in sha256sum format).
 * The expected digests live in write-side-high-b2-clean-fuzz.SUMS (sha256sum format); re-record by editing that file.
 * Re-record history, per family (8-character prefixes of the digests that were replaced):
 * Re-recorded at port round 4b: 14 of 270 lines differ from 89c484238's, all workflow runs, each only by an orgId in the
 * agent step's run input: port 4a's workflow.ts hands a run's orgId to its steps (7368f77b2:1259, :1266, :1750). Before: db1a390d.
 * Re-recorded 11-18 (release gate A8): 12 of 150 cases differ, all a context userId "bob" with no orgId, which no longer
 * sees bob's orgId "acme" record (hits 1 -> 0, note "recalled" -> "Nothing is stored"): the intended T1 fail-closed rule
 * (6f94d51b, RED 7fe7d5c3; release-lead ruling option 1). The OFF note itself is unchanged. Before: 902de735.
 * Re-recorded for stable score ties: the three records tie on score for the query "aisle seats", and a tie used to be ordered by
 * insertion order; it is now ordered by a hash of the record's content, scope, kind and tags, so two equivalent stores return the
 * same order. Only the order of tied facts moves. Before: 9d7cd4bd.
 * Re-recorded: 7 of 600 lines differ from f6020715's, each a memory_write of a record with no org into a store whose records name one,
 * now blocked by receipt_records_name_org (status "succeeded" -> "failed", nothing written). Before: c7700b1b.
 */
const EXPECTED: Readonly<Record<string, string>> = parseFuzzSums(readFileSync(new URL("./write-side-high-b2-clean-fuzz.SUMS", import.meta.url), "utf8"));

const AT = "2026-10-23T00:00:00.000Z";
afterEach(() => {
  vi.restoreAllMocks();
});

function mulberry32(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
const pick = <T>(rand: () => number, items: readonly T[]): T => items[Math.floor(rand() * items.length)]!;
/** An id field: absent, own `undefined`, `""`, `"  "`, or one of a few names. */
function maybeId(rand: () => number, target: Record<string, unknown>, field: string, names: readonly string[]): void {
  const roll = rand();
  if (roll < 0.4) return;
  if (roll < 0.48) target[field] = undefined;
  else if (roll < 0.52) target[field] = "";
  else if (roll < 0.55) target[field] = "  ";
  else target[field] = pick(rand, names);
}
/** Like maybeId, without blanks. */
function maybeName(rand: () => number, target: Record<string, unknown>, field: string, names: readonly string[]): void {
  const roll = rand();
  if (roll < 0.45) return;
  if (roll < 0.52) target[field] = undefined;
  else target[field] = pick(rand, names);
}
class Digest {
  private readonly hash = createHash("sha256");
  add(value: unknown): void {
    this.hash.update(JSON.stringify(value === undefined ? "<undefined>" : value) + "\n");
  }
  async addOutcome(run: () => unknown): Promise<void> {
    try {
      this.add({ ok: normalize(await run()) });
    } catch (error) {
      this.add({ error: (error as Error).name, code: (error as { code?: unknown }).code ?? null, message: normalize((error as Error).message) });
    }
  }
  hex(): string {
    return this.hash.digest("hex");
  }
}
/** Ids minted at random (`<prefix>_<uuid>`) become `<prefix>_<minted>`. */
function normalize(value: unknown): unknown {
  const text = JSON.stringify(value === undefined ? "<undefined>" : value);
  return JSON.parse(text.replace(/\b([a-z]+)_[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gu, "$1_<minted>")) as unknown;
}
const shape = (value: object): unknown => Object.entries(value).map(([key, item]) => [key, item === undefined ? "<own undefined>" : item]);

const scripted = { id: "scripted", supports: ["text"], async generate(): Promise<ModelResponse> { return { content: "done" }; } } as unknown as ModelProvider;
const concierge = () => agent({ name: "Concierge", instructions: "Answer.", model: "scripted" });
const IDS: Readonly<Record<string, readonly string[]>> = { sessionId: ["s1", "s2"], userId: ["ada", "bob"], orgId: ["acme"], workspaceId: ["w1", "w2"] };

async function lease(memory: MemoryConnector): Promise<ContextLease> {
  const block = (await memory.listBlocks())[0] ?? await memory.createBlock({ label: "agent scratch", content: "", scope: "agent", agentIds: ["agent-a"] });
  return { id: "lease-digest", issuer: { id: "lead" }, holder: { id: "agent-a", agentId: "agent-a" }, refs: [{ kind: "memory", id: block.id }], permissions: ["write_back"], createdAt: AT };
}

const families: Record<string, () => Promise<string>> = {
  async runInput() {
    const rand = mulberry32(0xb2_3a);
    const digest = new Digest();
    const inputs: RunInput[] = [];
    const original = OmegaRuntime.prototype.run;
    vi.spyOn(OmegaRuntime.prototype, "run").mockImplementation(function (this: OmegaRuntime, ...args: Parameters<OmegaRuntime["run"]>) {
      inputs.push(args[1]);
      return original.apply(this, args);
    });
    const runInputs = () => inputs.splice(0).map((input) => shape(Object.fromEntries(Object.entries(input).filter(([key]) => key !== "signal"))));
    const app = createOmega({ providers: [scripted], agents: [concierge()], defaultAgent: concierge().spec.id });
    for (let index = 0; index < 150; index += 1) {
      const options: Record<string, unknown> = {};
      for (const [field, names] of Object.entries(IDS)) maybeId(rand, options, field, names);
      if (rand() < 0.2) options.agentId = pick(rand, [concierge().spec.id, "unknown"]);
      if (rand() < 0.3) options.metadata = { k: index };
      const value: Record<string, unknown> = { input: `hello ${index}` };
      for (const [field, names] of Object.entries(IDS)) maybeName(rand, value, field, names);
      const form = pick(rand, ["text", "value", "text+options", "agent+text+options", "value+options"] as const);
      await digest.addOutcome(async () => {
        const output = form === "text" ? await app.run(`hello ${index}`)
          : form === "value" ? await app.run(value as never)
          : form === "text+options" ? await app.run(`hello ${index}`, options as never)
          : form === "agent+text+options" ? await app.run(concierge().spec.id, `hello ${index}`, options as never)
          : await app.run(value as never, options as never);
        return [output.agentId, output.content, runInputs()];
      });
      inputs.length = 0;
    }
    for (let index = 0; index < 80; index += 1) {
      const options: Record<string, unknown> = {};
      for (const [field, names] of Object.entries(IDS)) maybeName(rand, options, field, names);
      if (rand() < 0.3) options.id = "sess-id";
      if (rand() < 0.2) options.agentId = pick(rand, [concierge().spec.id, "unknown"]);
      if (rand() < 0.3) options.metadata = { k: index };
      await digest.addOutcome(async () => {
        const session = app.session(options as never);
        const fields = [session.id, session.sessionId, session.agentId, session.userId, session.workspaceId, session.metadata];
        const output = await session.run(`hello ${index}`, rand() < 0.5 ? undefined : { metadata: { call: index } });
        return [fields, output.agentId, runInputs()];
      });
      inputs.length = 0;
    }
    for (let index = 0; index < 40; index += 1) {
      const options: Record<string, unknown> = {};
      for (const [field, names] of Object.entries(IDS)) maybeName(rand, options, field, names);
      if (rand() < 0.3) options.metadata = { k: index };
      await digest.addOutcome(async () => {
        const run = await app.runWorkflow(defineWorkflow({ name: `wf-${index}`, steps: [agentStep("a", concierge())] }), `hello ${index}`, options as never);
        return [run.status, runInputs()];
      });
      inputs.length = 0;
    }
    return digest.hex();
  },
  async memoryTools() {
    const rand = mulberry32(0xb2_3b);
    const digest = new Digest();
    for (let index = 0; index < 150; index += 1) {
      const store = new InMemoryMemoryStore();
      await store.put({ scope: "user", ownerId: "ada", content: "Ada prefers aisle seats.", tags: ["memory_tools"], importance: 0.8 });
      await store.put({ scope: "user", ownerId: "bob", orgId: "acme", content: "Bob prefers aisle seats too.", tags: ["memory_tools"], importance: 0.8 });
      await store.put({ scope: "workspace", workspaceId: "w1", content: "Workspace w1 books aisle seats.", tags: ["memory_tools"], importance: 0.8 });
      const options: Record<string, unknown> = { store };
      if (rand() < 0.4) options.scope = pick(rand, ["user", "workspace"]);
      if (rand() < 0.2) options.searchScopes = ["user", "workspace", "session"];
      if (rand() < 0.2) options.limit = 1;
      const context: Record<string, unknown> = { remember: (record: unknown) => store.put(record as never) };
      for (const [field, names] of Object.entries(IDS)) maybeName(rand, context, field, names);
      const [remember, search] = memoryTools(options as never) as unknown as { execute(input: unknown, context: unknown): Promise<Record<string, unknown>> }[];
      await digest.addOutcome(async () => {
        const { records: hits, ...found } = await search!.execute({ query: "aisle seats" }, context);
        // The fuzz never sets answerFromRecalledEvidence, so the tools keep the original (OFF) note;
        // the M03 evidence note is built only when that option is own true (memory-tools.ts).
        // The note is hashed as is, against the original digest.
        if (found.ok === true) {
          const hasHits = Array.isArray(hits) && hits.length > 0;
          expect(found.note).toBe(hasHits ? "These facts were recalled from memory. Answer from them." : "Nothing is stored about this yet.");
        }
        found.hits = Array.isArray(hits) ? hits.length : null; // each hit's id and write time are minted
        const mine = (await store.list()).filter((record) => record.content.startsWith("Ada")).map((record) => record.id);
        const remembered = await remember!.execute({ fact: `fact ${index}`, ...(rand() < 0.3 ? { replaces: mine } : {}) }, context);
        const { id: _id, replaced, ...rest } = remembered;
        return [found, rest, Array.isArray(replaced) ? replaced.length : null,
          (await store.list()).map((record) => [record.scope, record.ownerId ?? null, record.workspaceId ?? null, record.orgId ?? null, record.content])];
      });
    }
    return digest.hex();
  },
  async builders() {
    const rand = mulberry32(0xb2_3c);
    const digest = new Digest();
    const receipt = createWorkflowDispatchPolicyPromotionReceipt({
      candidateId: "cand-1", policyPatch: "route reviews to the senior pool", evidence: "eval-7", promotionGate: "gate-a",
      expectedScore: 0.9, scoreDelta: 5, promotedAt: "2026-07-10T00:00:00.000Z"
    });
    for (let index = 0; index < 400; index += 1) {
      const options: Record<string, unknown> = {};
      for (const field of ["ownerId", "workspaceId", "agentId", "sessionId"]) maybeId(rand, options, field, [`${field}-1`, ` ${field}-2 `]);
      if (rand() < 0.4) options.scope = pick(rand, ["agent", "workspace", "org"]);
      if (rand() < 0.3) options.tags = ["x", "x", "y"];
      if (rand() < 0.3) options.metadata = { note: index };
      const profile: Record<string, unknown> = {
        profileId: `p-${index}`, status: pick(rand, ["ready", "needs_review", "blocked"]), fingerprint: "fp", runs: 2, passed: 1, warning: 1, failed: 0,
        dispatchRunEvals: 1, workerPoolEvals: rand() < 0.5 ? 0 : 2, averageScore: 0.5, averageCompletionRate: 0.5, averageAcknowledgementRate: 0.5,
        averageEvidenceCoverageRate: 0.5, averageWorkerRetryRate: 0, averageWorkerRecoveryRate: 0, averageWorkerNonFailureRate: 1,
        recommendations: [], recurringFindings: [], sourceEvalIds: ["e1"], sourceEvalKinds: [], sourceReceiptIds: [], evidenceRefs: [],
        createdAt: AT, sessions: 2, policies: rand() < 0.5 ? [] : [{ id: "pol-1", answerTurns: 1, evidenceCoverageRate: 0.5, artifactCoverageRate: 0.5 }],
        averageResponseCoverageRate: 0.5, averageResponderPolicyCoverageRate: 0.5, averageResponderPolicyEvidenceCoverageRate: 0.5, summary: "s"
      };
      maybeName(rand, profile, "sessionId", ["prof-s1"]);
      maybeName(rand, profile, "planId", ["plan-1"]);
      if (rand() < 0.3) profile.metadata = { from: "profile" };
      const which = pick(rand, ["receipt", "seed", "team", "responder"] as const);
      await digest.addOutcome(() => which === "receipt" ? workflowDispatchPolicyPromotionReceiptToMemoryRecordInput(receipt, options as never)
        : which === "seed" ? workflowDispatchPolicyPromotionReceiptToMemorySeed(receipt, options as never)
        : which === "team" ? omegaDelegatedWorkTeamOptimizationProfileToMemoryRecordInput(profile as never, options as never)
        : omegaInteractiveWorkerResponderPolicyOptimizationProfileToMemoryRecordInput(profile as never, options as never));
    }
    return digest.hex();
  },
  async durableKeys() {
    const rand = mulberry32(0xb2_3d);
    const digest = new Digest();
    const tenancyOf = (): Record<string, unknown> => {
      const tenancy: Record<string, unknown> = {};
      if (rand() < 0.7) tenancy.scope = pick(rand, ["agent", "workspace", "org"]);
      for (const [field, names] of [["orgId", ["acme", "globex"]], ["ownerId", ["u1"]], ["workspaceId", ["w1"]], ["agentId", ["agent-a"]], ["sessionId", ["s1"]]] as const) {
        const roll = rand();
        if (roll < 0.5) continue;
        tenancy[field] = roll < 0.58 ? undefined : roll < 0.62 ? null : pick(rand, names);
      }
      return tenancy;
    };
    for (let index = 0; index < 300; index += 1) {
      const ids = { taskId: pick(rand, ["t1", "t2"]), epochId: "e1", stepId: pick(rand, ["s1", "s2"]) };
      const roll = rand();
      await digest.addOutcome(() => omegaDurableTaskStepIdempotencyKey(roll < 0.2 ? ids : { ...ids, tenancy: (roll < 0.25 ? undefined : roll < 0.28 ? null : tenancyOf()) as never }));
    }
    for (let index = 0; index < 60; index += 1) {
      const journal = new InMemoryOmegaDurableTaskJournalStore();
      const results: unknown[] = [];
      for (let run = 0; run < 3; run += 1) {
        const orgId = pick(rand, ["acme", "globex"]);
        const tenancy = rand() < 0.3 ? undefined : tenancyOf();
        const steps: OmegaDurableTaskStepDefinition[] = [
          { stepId: "charge", stepKind: "activity", input: { orgId }, handler: () => ({ result: { chargedFor: orgId } }) },
          { stepId: "total", stepKind: "compute", handler: () => ({ result: { total: 1 } }) }
        ];
        await digest.addOutcome(async () => {
          try {
            const epoch = await runOmegaDurableTaskEpoch({ taskId: "charge", epochId: "e1", journal, steps, at: AT, ...(tenancy !== undefined ? { tenancy: tenancy as never } : {}) });
            results.push(epoch.steps.map((step) => [step.idempotencyKey, step.status, step.replayed, step.result]));
          } catch (error) {
            results.push((error as Error).message);
          }
          return results.at(-1);
        });
      }
      await digest.addOutcome(async () => (await journal.list({ taskId: "charge", epochId: "e1" } as never)).map((entry) => [entry.idempotencyKey, entry.metadata ?? null]));
    }
    for (let index = 0; index < 30; index += 1) {
      const memory = new InMemoryMemoryStore();
      const journal = new InMemoryOmegaDurableTaskJournalStore();
      for (let run = 0; run < 2; run += 1) {
        const record: Record<string, unknown> = { scope: "agent", agentId: "agent-a", kind: "semantic", content: pick(rand, ["digest a", "digest b"]), tags: ["digest"], importance: 0.9 };
        for (const [field, names] of [["orgId", ["acme", "globex"]], ["ownerId", ["u1"]], ["workspaceId", ["w1"]], ["sessionId", ["s1"]]] as const) maybeName(rand, record, field, names);
        const consolidated = rand() < 0.7;
        await digest.addOutcome(async () => {
          const steps = [createOmegaDurableTaskMemoryWriteStep({
            stepId: "remember", memory, rollbackStore: new InMemoryOmegaDurableTaskMemoryRollbackBundleStore(), lease: await lease(memory), actorAgentId: "agent-a",
            ...(consolidated ? { consolidation: { receiptStore: new InMemoryMemoryConsolidationReceiptStore(), reviewerId: "lead", reviewEvidenceRefs: ["lease-review:lead-approved"] } } : {}),
            record: record as never
          })];
          const epoch = await runOmegaDurableTaskEpoch({ taskId: "digest", epochId: "e1", journal, steps, at: AT });
          const step = epoch.steps[0]!;
          const result = step.result as { readonly memoryRecordId?: string } | undefined;
          return [step.idempotencyKey, step.status, step.replayed, consolidated ? result?.memoryRecordId ?? null : "direct"];
        });
      }
    }
    return digest.hex();
  },
  async epochReplay() {
    const rand = mulberry32(0xb2_3e);
    const digest = new Digest();
    for (let index = 0; index < 40; index += 1) {
      const memory = new InMemoryMemoryStore();
      const journal = new InMemoryOmegaDurableTaskJournalStore();
      for (let run = 0; run < 1 + Math.floor(rand() * 3); run += 1) {
        const tenancy: Record<string, unknown> = {};
        for (const [field, names] of [["orgId", ["acme", "globex"]], ["ownerId", ["u1", "u2"]], ["workspaceId", ["w1"]]] as const) maybeName(rand, tenancy, field, names);
        if (rand() < 0.6) {
          const record = { scope: "agent", agentId: "agent-a", kind: "semantic", content: `digest ${run}`, tags: ["digest"], importance: 0.9, ...tenancy };
          const steps = [createOmegaDurableTaskMemoryWriteStep({
            stepId: `remember-${run}`, memory, rollbackStore: new InMemoryOmegaDurableTaskMemoryRollbackBundleStore(), lease: await lease(memory), actorAgentId: "agent-a",
            record: record as never
          })];
          await runOmegaDurableTaskEpoch({ taskId: "digest", epochId: "e1", journal, steps, at: AT });
        } else {
          const steps: OmegaDurableTaskStepDefinition[] = [{ stepId: `charge-${run}`, stepKind: "activity", handler: () => ({ result: { run } }) }];
          await runOmegaDurableTaskEpoch({ taskId: "digest", epochId: "e1", journal, steps, at: AT, ...(rand() < 0.7 ? { tenancy: tenancy as never } : {}) });
        }
      }
      await digest.addOutcome(async () => {
        try {
          const receipt = await replayOmegaDurableTaskEpoch({ taskId: "digest", epochId: "e1", journal, at: AT });
          return ["replayed", receipt.steps.map((step) => [step.stepId, step.status, step.idempotencyKey])];
        } catch (error) {
          const refused = error as { reason?: unknown; tenancies?: unknown; undetermined?: unknown };
          return ["refused", refused.reason ?? (error as Error).message, refused.tenancies ?? null, refused.undetermined ?? null];
        }
      });
    }
    return digest.hex();
  }
};

describe("P-POLL B2.3: a clean Object.prototype gives the same run inputs, tool results, records and journal keys as 89c484238 (seeded fuzz)", () => {
  for (const [name, run] of Object.entries(families)) {
    it(`${name}: seeded cases hash to the digest recorded at 89c484238`, async () => {
      assertObjectPrototypeClean();
      const digest = await run();
      if (process.env.P_POLL_B2_PRINT) console.log(`${digest}  ${name}`);
      expect(digest).toBe(EXPECTED[name]);
      assertObjectPrototypeClean();
    });
  }
});
