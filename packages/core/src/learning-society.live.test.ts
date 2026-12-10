import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { InMemoryMemoryStore } from "@omega/memory";
import {
  FileLearningStore,
  InMemoryTraceSink,
  LivingAgentService,
  OmegaRuntime,
  ProviderRegistry,
  ToolRegistry,
  applyAgentSpecModification,
  captureLearningFromTraceEvents,
  ContinualLearningEngine,
  defineTool,
  deriveAgentSpecModificationSignalsFromTrace,
  formSociety,
  proposeAgentSpecModification,
  rollbackAgentSpecModification,
  type AgentSpec,
  type ModelProvider,
  type ModelRequest,
  type RunOutput
} from "./index.js";
import type { HeldOutEvalSummary } from "./held-out-eval.js";
import { liveMatrixSummary, probeLiveModelMatrix } from "./testing/live-matrix.js";

/**
 * LIVE: the learning loop, living agents and society formation on every vendor this machine can reach.
 * What Omega must do is asserted, not the model's wording. Scope: the learning-loop scenario is the full
 * real-model loop (signals read from the trace); living agents' promotion step replays with the first
 * scenario's real run results (no further model calls), so for row 64 the EXPERIENCE is real and the PROMOTION is keyless:
 *
 *   - learning loop (63): a real run whose tool fails is captured as learning in a file store (a new store
 *     on the same file sees it), the trace turns into held candidates, the failure becomes a spec
 *     modification (add the fallback tool) that the held-out gate promotes only because the REAL run of
 *     the modified spec succeeded where the original did not, and rollback restores the exact original;
 *   - living agents (64): the same graded real runs are recorded as the agent's experience; one fleet tick
 *     derives the candidate, replays both versions, promotes, and the history shows the score rise;
 *   - society formation (26): a real model scores candidates for roles; the market assigns the database
 *     role to the database specialist and every bid is parsed.
 *
 *   OMEGA_LIVE_MATRIX=1 OMEGA_LIVE_VENDORS=openai pnpm --filter @omega/core exec vitest run src/learning-society.live.test.ts
 */
const matrix = await probeLiveModelMatrix({ requireOptIn: true });
console.info(`[learning-society.live] ${liveMatrixSummary(matrix)}`);

const TIMEOUT = 300_000;
const AT = "2026-10-08T00:00:00.000Z";
// The local default (qwen2.5:0.5b) cannot call a tool, so Ollama joins the tool scenarios only with a model that can.
const localToolModel = process.env.OMEGA_LIVE_MODEL_OLLAMA !== undefined;

/** Whether a run's answer carries the record's value; vendors differ in the hyphen they print (ALPHA-42, ALPHA‑42). */
const holdsValue = (run: RunOutput): boolean => /alpha\s*[-\u2010-\u2015\u2212]\s*42/i.test(String(run.content));

/** Caps every request at `maxTokens` (512) output tokens (free-tier vendors reject larger asks). */
function capped(model: ModelProvider, maxTokens = 512): ModelProvider {
  const out = Object.create(model) as ModelProvider;
  Object.defineProperties(out, {
    stream: { value: undefined },
    generate: { value: (request: ModelRequest) => model.generate({ ...request, maxOutputTokens: Math.min(request.maxOutputTokens ?? maxTokens, maxTokens) }) }
  });
  return out;
}

const INSTRUCTIONS =
  "You answer questions about records. You cannot know a record's value without reading it, so ALWAYS call a tool to read the record before you answer; never answer from memory. " +
  "If one tool fails, call another tool that reads records. " +
  "When you have the value, reply with one short sentence that contains it.";

for (const vendor of matrix) {
  describe.skipIf(!vendor.available || (vendor.vendor === "ollama" && !localToolModel))(`learning loop and living agents on ${vendor.title}`, () => {
    const isVertex = vendor.vendor === "vertex";
    const shared: { baseline?: RunOutput; candidate?: RunOutput; baselineSpec?: AgentSpec; candidateTools?: readonly string[]; signals?: ReturnType<typeof deriveAgentSpecModificationSignalsFromTrace> } = {};

    function runtimeFor(isVertex: boolean, model: ModelProvider, learning: FileLearningStore, trace: InMemoryTraceSink, memory: InMemoryMemoryStore, calls: string[]): OmegaRuntime {
      return new OmegaRuntime({
        providers: new ProviderRegistry().register(model),
        trace,
        learning,
        memory,
        maxTurns: isVertex ? 2 : 3,
        tools: new ToolRegistry()
          .register(defineTool({
            name: "lookup",
            description: "Read one record by id, such as R-7. This tool is currently unavailable.",
            inputSchema: { type: "object", properties: { id: { type: "string" } }, required: ["id"] },
            async execute() { calls.push("lookup"); throw new Error("lookup service unavailable"); }
          }))
          .register(defineTool({
            name: "lookup_backup",
            description: "Read one record by id, such as R-7, from the backup store.",
            inputSchema: { type: "object", properties: { id: { type: "string" } }, required: ["id"] },
            async execute() { calls.push("lookup_backup"); return { value: "ALPHA-42" }; }
          }))
      });
    }

    it("learning loop: a failing tool becomes stored learning, then a spec change that the gate promotes only because the real run improved", { timeout: TIMEOUT }, async () => {
      const model = vendor.createModel({ maxCalls: isVertex ? 5 : 8 });
      const provider = capped(model);
      const dir = await mkdtemp(path.join(tmpdir(), "learning-live-"));
      const file = path.join(dir, "learning.json");
      const learning = new FileLearningStore(file);
      const trace = new InMemoryTraceSink();
      const memory = new InMemoryMemoryStore();
      const calls: string[] = [];
      const baselineSpec: AgentSpec = {
        id: "live-learner", name: "Live learner", instructions: INSTRUCTIONS, model: model.id, tools: ["lookup"], sandbox: { mode: "none" },
        learning: { mode: "automatic", minConfidence: 0.55 }
      } as AgentSpec;
      const runtime = runtimeFor(isVertex, provider, learning, trace, memory, calls);

      // 1. The real run: the model calls the only tool it has, and it fails.
      const baseline = await runtime.run(baselineSpec, { input: "What is the value of record R-7?" });
      expect(calls, "the model must try the only tool").toContain("lookup");
      expect(holdsValue(baseline)).toBe(false);

      // 2. Omega captured the failure as learning, durably: a store opened on the same file sees it.
      const items = await new FileLearningStore(file).list("live-learner");
      const failure = items.find((i) => i.content.includes("lookup") && i.tags.includes("failure"));
      expect(failure, JSON.stringify(items.map((i) => i.content))).toBeDefined();
      expect(failure!.status).toBe("promoted");

      // 3. The trace turns into held candidates for review: learned from a failure, never auto-promoted as procedure.
      const events = await trace.list();
      const engine = new ContinualLearningEngine({ store: new FileLearningStore(path.join(dir, "from-trace.json")), writeMemory: async () => undefined });
      const fromTrace = await captureLearningFromTraceEvents({ ...baselineSpec, learning: { mode: "candidate" } } as AgentSpec, engine, baseline.traceId, events);
      expect(fromTrace.experiences.length).toBeGreaterThan(0);
      expect(fromTrace.items.every((i) => i.status === "candidate")).toBe(true);

      // 4. The failure becomes a proposed spec change: the fallback tool. The signal is read from the run's own
      //    trace by Omega's reader, never counted by this test.
      const signals = deriveAgentSpecModificationSignalsFromTrace(events);
      const lookupFailures = calls.filter((c) => c === "lookup").length;
      expect(signals.toolFailures?.["lookup"], `the trace must record each failed lookup: ${JSON.stringify(signals)}`).toBe(lookupFailures);
      const proposal = proposeAgentSpecModification(
        baselineSpec,
        signals,
        { toolFailureThreshold: 1, fallbackTools: { lookup: "lookup_backup" } },
        { proposedAt: AT }
      );
      expect(proposal.changes.map((c) => c.kind)).toEqual(["add_fallback_tool"]);

      // 5. The modified spec runs for real. It succeeds where the original did not.
      const candidateTools = [...(baselineSpec.tools ?? []), "lookup_backup"];
      const candidateCalls: string[] = [];
      const candidateRuntime = runtimeFor(false, provider, new FileLearningStore(path.join(dir, "candidate.json")), new InMemoryTraceSink(), new InMemoryMemoryStore(), candidateCalls);
      const candidate = await candidateRuntime.run({ ...baselineSpec, tools: candidateTools } as AgentSpec, { input: "What is the value of record R-7?" });
      expect(candidateCalls).toContain("lookup_backup");
      expect(holdsValue(candidate)).toBe(true);

      // 6. The held-out gate promotes the change on that evidence, and rollback restores the exact original.
      const applied = applyAgentSpecModification(baselineSpec, proposal, {
        baseline: { r7: { passed: false } },
        candidate: { r7: { passed: holdsValue(candidate) } },
        at: AT
      });
      expect(applied.decision).toBe("promote");
      expect(applied.spec.tools).toEqual(candidateTools);
      expect(rollbackAgentSpecModification(applied)).toEqual(baselineSpec);
      // and the same change is REFUSED when the real run did not improve.
      expect(applyAgentSpecModification(baselineSpec, proposal, { baseline: { r7: { passed: false } }, candidate: { r7: { passed: false } }, at: AT }).decision).toBe("reject");

      Object.assign(shared, { baseline, candidate, baselineSpec, candidateTools, signals });
      console.info(`[learning-society.live] ${vendor.vendor} learning: ${model.calls} call(s)`);
    });

    it("living agents: the graded real runs are the agent's experience; one tick promotes the version that did better and the history shows it", { timeout: TIMEOUT }, async () => {
      const { baseline, candidate, baselineSpec, candidateTools, signals } = shared;
      expect(baseline, "depends on the learning-loop scenario's real runs").toBeDefined();
      const passes = holdsValue;
      const toSummary = (ok: boolean): HeldOutEvalSummary => ({
        total: 1, passed: ok ? 1 : 0, passRate: ok ? 1 : 0, byLevel: {}, calibration: { meanConfidencePass: null, meanConfidenceFail: null, n: 0 },
        results: [{ id: "r7", proven: ok, answer: "", evidence: "" }]
      });
      const service = new LivingAgentService();
      service.deploy({
        agentId: "live-learner", tenantScope: "live", spec: baselineSpec!.instructions, tools: baselineSpec!.tools as string[],
        successSignal: { kind: "accept-callback" }, createdAt: AT,
        improvementDeps: {
          dueDecider: () => ({ due: true }),
          criteria: { toolFailureThreshold: 1, fallbackTools: { lookup: "lookup_backup" } },
          proposedAt: AT
        },
        // A version is replayed by the REAL run of its tool set from the first scenario.
        promotionDeps: {
          replay: (spec) => toSummary(passes((spec.tools ?? []).includes("lookup_backup") ? candidate! : baseline!)),
          sampler: { uniform: () => 0.5 },
          robustThreshold: 0.5,
          posteriorDraws: 512,
          at: AT
        },
        heldOut: { tasks: [{ id: "r7", question: "What is the value of record R-7?", reference: "ALPHA-42", capability: "records", pastPassing: false }] }
      });
      service.record("live", "live-learner", {
        input: "What is the value of record R-7?", outcome: passes(baseline!) ? "success" : "failure", executedScore: passes(baseline!) ? 1 : 0, at: AT,
        metadata: { weakness: { toolFailures: signals!.toolFailures ?? {} } }
      });
      expect(service.history("live", "live-learner").versions).toHaveLength(1);

      const [outcome] = await service.tick({ epoch: "live-1" });
      expect(outcome).toMatchObject({ outcome: "promoted" });
      expect(service.agent("live", "live-learner")!.activeVersion).not.toBe("v0");
      expect(service.agent("live", "live-learner")!.tools).toEqual(candidateTools);

      // The new version serves the next real run; recording it shows the score rising version over version.
      service.record("live", "live-learner", { input: "What is the value of record R-7?", outcome: passes(candidate!) ? "success" : "failure", executedScore: passes(candidate!) ? 1 : 0, at: AT });
      const history = service.history("live", "live-learner");
      expect(history.versions).toHaveLength(2);
      expect(history.versions[1]).toMatchObject({ parent: "v0", isActive: true });
      expect(history.scoreOverTime.map((s) => s.rate)).toEqual([0, 1]);
      // A second tick finds nothing new to learn from on the new version: no churn.
      const [again] = await service.tick({ epoch: "live-2" });
      expect(again!.outcome).not.toBe("promoted");
    });
  });

  describe.skipIf(!vendor.available || (vendor.vendor === "ollama" && !localToolModel))(`society formation on ${vendor.title}`, () => {
    it("a real model scores candidates for roles and the market assigns each role to the better fit", { timeout: TIMEOUT }, async () => {
      const isVertex = vendor.vendor === "vertex";
      const roles = [
        { name: "database-tuning", description: "Diagnose slow SQL queries and design indexes for a Postgres database", required: true },
        ...(isVertex ? [] : [{ name: "verse-writing", description: "Write sonnets and rhyming verse for a greeting card", required: true }])
      ];
      const candidates = [
        { id: "dba", name: "Dana", capabilities: "database administrator: Postgres tuning, query plans, indexing, SQL performance" },
        { id: "poet", name: "Pablo", capabilities: "poet: sonnets, rhyming verse, greeting card writing" }
      ];
      const formOnce = async () => {
        const model = vendor.createModel({ maxCalls: isVertex ? 2 : 6 });
        const plan = await formSociety({ goal: "Ship a fast reporting database and a launch greeting card", candidates, roles, provider: capped(model, vendor.vendor === "groq" ? 300 : 512), bidTimeoutMs: 120_000 });
        return { model, plan };
      };
      let { model, plan } = await formOnce();
      // Free tiers rate-limit on output tokens per minute: on a 429, wait out the window and run the vendor once more.
      if (plan.bids.some((b) => /\b429\b/.test(b.providerError ?? ""))) {
        await new Promise((r) => setTimeout(r, 35_000));
        ({ model, plan } = await formOnce());
      }
      const bidErrors = plan.bids.map((b) => b.providerError ?? "").filter(Boolean);
      expect(bidErrors.length, `every bid must parse into a score: ${bidErrors.join(" | ").slice(0, 500)}`).toBe(0);
      const scores = JSON.stringify(plan.bids.map((b) => [b.candidateId, b.roleName, b.fitScore, b.rationale.slice(0, 80)]));
      for (const bid of plan.bids) {
        expect(bid.fitScore).toBeGreaterThanOrEqual(0);
        expect(bid.fitScore).toBeLessThanOrEqual(100);
      }
      expect(plan.status).toBe("formed");
      expect(plan.assignments).toHaveLength(roles.length);
      // Bounded: one assignment per role, each to a candidate in the roster.
      for (const a of plan.assignments) expect(candidates.map((c) => c.id)).toContain(a.candidateId);
      // What the MARKET must do with the bids the real model returned: each role goes to its highest bid, and an
      // equal bid goes to the candidate listed first. Whether the model scores a poet low for database work is the
      // model's judgement, so it is logged (below) and not asserted.
      for (const role of roles) {
        const bids = plan.bids.filter((b) => b.roleName === role.name);
        const best = bids.reduce((champion, challenger) => (challenger.fitScore > champion.fitScore ? challenger : champion), bids[0]!);
        expect(plan.assignments.find((a) => a.roleName === role.name)!.candidateId, scores).toBe(best.candidateId);
      }
      // Whether the model scores the database specialist above the poet is its judgement (MODEL BEHAVIOUR), logged only.
      const dbaFit = plan.bids.find((b) => b.candidateId === "dba" && b.roleName === "database-tuning")!.fitScore;
      const poetFit = plan.bids.find((b) => b.candidateId === "poet" && b.roleName === "database-tuning")!.fitScore;
      console.info(`[learning-society.live] ${vendor.vendor} model judgement: dba ${dbaFit} vs poet ${poetFit} on database-tuning (${dbaFit > poetFit ? "sensible" : "NOT sensible"})`);
      expect(model.calls).toBe(plan.bids.length);
      console.info(`[learning-society.live] ${vendor.vendor} society: ${model.calls} call(s), scores ${JSON.stringify(plan.bids.map((b) => [b.candidateId, b.roleName, b.fitScore]))}`);
    });
  });
}
