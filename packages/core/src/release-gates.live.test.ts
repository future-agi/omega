import { describe, expect, it } from "vitest";
import {
  EchoModelProvider, EvalRunner, InMemoryTraceSink, defineTool, OmegaRuntime, ProviderRegistry, ToolRegistry, createAgentContract, createAgentContractVersion,
  createAgentReleaseRecord, createAgentReleaseScorecard, createPromotedAgentReleaseRecord, createPromptVersion, createPromptVersionFromAgentSpec,
  evaluateAgentContractPolicy, OMEGA_AGENT_CONTRACT_POLICIES, type AgentSpec
} from "./index.js";
import { liveMatrixSummary, probeLiveModelMatrix } from "./testing/live-matrix.js";

/**
 * LIVE: release gates fed by REAL model eval runs, on every vendor. Two real runs are each scored by the EvalRunner
 * and become their release's eval evidence. This file does not stand in for examples/docs/production/release-gates/online-evals.live.test.ts. Omega must: gate the release on that result (a suite that passes
 * makes a promotable release, a suite that cannot pass blocks it and refuses promotion), score the two
 * differently, and never let the model's wording change the gate arithmetic.
 *
 *   OMEGA_LIVE_MATRIX=1 OMEGA_LIVE_VENDORS=openai,anthropic pnpm --filter @omega/core exec vitest run src/release-gates.live.test.ts
 */
const matrix = await probeLiveModelMatrix({ requireOptIn: true });
console.info(`[release-gates.live] ${liveMatrixSummary(matrix)}`);

const AT = "2026-05-23T00:00:00.000Z";
for (const vendor of matrix) {
  describe.skipIf(!vendor.available)(`release gates on ${vendor.title}`, () => {
    it("two real eval runs decide two releases: passing suite promotes, impossible suite blocks and refuses promotion", { timeout: 240_000 }, async () => {
      const model = vendor.createModel({ maxCalls: 4 });
      const runtime = new OmegaRuntime({ providers: new ProviderRegistry().register(model), tools: new ToolRegistry(), trace: new InMemoryTraceSink(), maxTurns: 2 });
      const spec: AgentSpec = {
        id: "live-release", name: "Live release", instructions: "Answer in one short sentence.", model: model.id, tools: [], version: "1",
        memory: { enabled: true, scopes: ["workspace", "agent"] }, learning: { mode: "candidate", reviewRequiredFor: ["safety"] }, sandbox: { mode: "local", root: "/workspace", network: "none" }
      };
      // Two REAL runs, each scored by its own suite and fed to its own release unedited. The good suite asks only
      // what a working run always shows (a model request and a response in the trace); the bad one adds an
      // expectation no honest answer meets.
      const runner = new EvalRunner({ runtime, agent: spec });
      const goodJudge = { kind: "trace.includes" as const, params: { kinds: ["model.requested", "model.responded"] } };
      const goodSuite = await runner.runSuite({ id: "live-release-good", judges: [goodJudge], cases: [{ id: "hello", input: "Say hello to the release manager." }] });
      const badSuite = await runner.runSuite({
        id: "live-release-bad", judges: [goodJudge, { kind: "output.contains", params: { text: "ZZZ-never-said-by-any-model-ZZZ" } }],
        cases: [{ id: "hello", input: "Say hello to the release manager." }]
      });
      expect(goodSuite.passed, `the real run showed a model request and response: ${JSON.stringify(goodSuite.caseResults[0]?.judgeResults)}`).toBe(true);
      expect(badSuite.caseResults[0]!.judgeResults.find((j) => j.kind === "trace.includes")!.passed).toBe(true);
      expect(badSuite.caseResults[0]!.judgeResults.find((j) => j.kind === "output.contains")!.passed).toBe(false);
      expect(badSuite.passed).toBe(false);

      // The release's contract and agent are checked against a stand-in model: a release gate reads the
      // agent's declared surface, and the real model's evidence is the eval result.
      const releaseSpec: AgentSpec = { ...spec, model: "echo", tools: ["lookup_policy"] };
      const contractTools = new ToolRegistry().register(defineTool({ name: "lookup_policy", description: "d", inputSchema: { type: "object", additionalProperties: false }, execute: async () => ({ ok: true }) }));
      const contract = createAgentContract(releaseSpec, { providers: new ProviderRegistry().register(new EchoModelProvider()), tools: contractTools, generatedAt: AT });
      const base = {
        agent: releaseSpec, environment: "production" as const, policy: "release" as const,
        promptVersions: [createPromptVersion(createPromptVersionFromAgentSpec(releaseSpec, { tags: ["release"] }), undefined, { createdAt: AT })],
        contractVersion: createAgentContractVersion(contract, { capturedAt: AT, label: "release" }),
        contractPolicy: evaluateAgentContractPolicy(contract, OMEGA_AGENT_CONTRACT_POLICIES.release, { checkedAt: AT }),
        frameworkCheckResult: { passed: true, files: 1, errors: 0, warnings: 0, counts: { manifest: 1 }, issues: [], manifest: { id: "m", name: "M", version: "1", files: [], releaseArtifacts: [], metadata: {} } } as never,
        deploymentTargets: [{ id: "t", name: "T", kind: "local_server" as const, status: "ready" as const, environment: "production" as const, endpoint: "http://127.0.0.1:1", healthUrl: "http://127.0.0.1:1/health", adapter: "omega-server" }]
      };
      const good = createAgentReleaseRecord({ ...base, evalResults: [goodSuite] }, { createdAt: AT });
      const bad = createAgentReleaseRecord({ ...base, evalResults: [badSuite] }, { createdAt: AT });

      expect(good.status, JSON.stringify(good.gates.filter((g) => g.required && g.status !== "passed").map((g) => `${g.id}:${g.status}:${g.summary}`))).toBe("ready");
      expect(bad.status).not.toBe("ready");
      const goodCard = createAgentReleaseScorecard(good, { generatedAt: AT });
      const badCard = createAgentReleaseScorecard(bad, { generatedAt: AT });
      expect(goodCard.readiness).toBe("promotable");
      expect(badCard.readiness).not.toBe("promotable");
      expect(badCard.score).toBeLessThan(goodCard.score);
      expect(badCard.blockers.some((b) => b.gateId === "eval")).toBe(true);
      expect(createPromotedAgentReleaseRecord(good, { promotedAt: AT }).status).toBe("promoted");
      expect(() => createPromotedAgentReleaseRecord(bad, { promotedAt: AT })).toThrow(/not ready/);
      console.info(`[release-gates.live] ${vendor.vendor}: ${model.calls} call(s), good ${String(goodCard.score)} bad ${String(badCard.score)}`);
    });
  });
}
