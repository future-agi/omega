import { describe, expect, it, vi } from "vitest";
import { createModelAdversarialVerifier } from "./adversarial-verify.js";
import { OmegaRuntime } from "./runtime.js";
import { ProviderRegistry } from "./models.js";
import { createModelPlanner } from "./harness-os/model-planner/planner.js";
import { decomposeTbTask } from "./tb-task-decomposition.js";
import { decomposeSocietyGoal } from "./society-goal-planner.js";
import { proposeSocietyRoles } from "./society-goal-roles.js";
import { formSociety } from "./society-emergence.js";
import { runSocietyDebate } from "./society-debate.js";
import { extractContract } from "./spec-grounded-verify.js";
import { runExecutedRealityGate } from "./executed-reality-gate.js";
import { runUnderstanding } from "./understand-first.js";
import { createModelWideResearchWorker, runWideResearch } from "./harness-os/wide-research/wide-research.js";
import { llmNodeDecomposer } from "./verified-tree-society-adapter.js";
import { REASONING_CASES, REPLAY_AGENT, replayProvider } from "./testing/t0-reasoning.fixture.js";

const goal = "Read the input, compute the sum, then write and verify the output";
const node = { id: "root", goal, depth: 0, status: "pending" as const, attempts: 0, childIds: [] };
const debate = {
  societyId: "t0", subtaskId: "s", objective: goal, debaters: ["owner", "peer"], rounds: 1,
  majority: (votes: readonly { approve: boolean }[]) => votes.filter(v => v.approve).length > votes.length / 2,
  execute: async (id: string) => id === "owner" ? "Answer A" : "Answer B"
};

describe.each(REASONING_CASES)("T0 stage matrix $label", (row) => {
  it.each(["accept", "block"] as const)("skeptic %s policy declares unavailable judgment", async (onError) => {
    const { text, requests } = replayProvider(row);
    const result = await createModelAdversarialVerifier({ generate: text, onError }).verify({ task: goal, claimedSolution: "sum is 3" });
    expect(result).toMatchObject({ verdict: "uncertain", accept: onError === "accept", verificationUnavailable: "verifier_judgement" });
    expect(requests).toHaveLength(1);
  });
  it("runtime retries once then raises a typed empty-response outcome", async () => {
    const { provider, requests } = replayProvider(row);
    const runtime = new OmegaRuntime({ providers: new ProviderRegistry().register(provider), maxTurns: 1 });
    await expect(runtime.run(REPLAY_AGENT, { input: goal, sessionId: `empty-${row.label}` }))
      .rejects.toMatchObject({ code: "OMEGA_FINAL_RESPONSE_REQUIRED", reason: "empty_response" });
    expect(requests).toHaveLength(2);
    expect(requests[1]).toMatchObject({ toolChoice: "none", reasoningEffort: "" });
  });
  it("runtime repair can deliver visible content rather than returning empty", async () => {
    const { provider, requests } = replayProvider(row, "Repaired visible answer");
    const runtime = new OmegaRuntime({ providers: new ProviderRegistry().register(provider), maxTurns: 1 });
    expect((await runtime.run(REPLAY_AGENT, { input: goal, sessionId: `repair-${row.label}` })).content).toBe("Repaired visible answer");
    expect(requests).toHaveLength(2);
  });
  it("managed planner rejects empty output with its typed code", async () => {
    const { text } = replayProvider(row);
    const planner = createModelPlanner({ model: { id: "t0", generate: async () => ({ text: await text() }) } });
    await expect(planner.planFromText({ taskText: goal })).rejects.toMatchObject({ code: "model_no_output" });
  });
  it("TB planner declares single-agent fallback", async () => {
    const { provider, requests } = replayProvider(row);
    expect(await decomposeTbTask({ taskInstruction: goal, model: provider, preferDecomposition: true })).toEqual({ mode: "single" });
    expect(requests).toHaveLength(1);
  });
  it("society planner declares single-agent fallback", async () => {
    const { provider, requests } = replayProvider(row);
    expect(await decomposeSocietyGoal({ taskInstruction: goal, model: provider, preferDecomposition: true })).toEqual({ mode: "single" });
    expect(requests).toHaveLength(1);
  });
  it("role proposer returns a failed proposal with reason", async () => {
    expect(await proposeSocietyRoles({ goal, provider: replayProvider(row).provider })).toMatchObject({ ok: false, reason: expect.stringContaining("0 usable roles") });
  });
  it("society formation refuses a missing fit judgment", async () => {
    const result = await formSociety({ goal, provider: replayProvider(row).provider,
      candidates: [{ id: "one", name: "one", capabilities: "calculate" }],
      roles: [{ name: "calculator", description: "calculate", required: true }] });
    expect(result.status).toBe("blocked");
    expect(result.bids).toMatchObject([{ providerOk: false, providerError: expect.stringContaining("no fit score") }]);
  });
  it("debate judge reports an error and preserves a nonempty fallback answer", async () => {
    const result = await runSocietyDebate({ ...debate, clusterModel: replayProvider(row).provider });
    expect(result).toMatchObject({ clusteredBy: "normalized", judgeError: expect.stringContaining("no clusters"), decidedBy: "owner-fallback" });
    expect(result.winner.answer).toBe("Answer A");
  });
  it("spec extractor strict mode does not invent a contract", async () => {
    await expect(extractContract({ spec: goal, generate: replayProvider(row).text, onError: "throw" })).rejects.toThrow(/malformed output/);
  });
  it("spec extractor soft mode yields an explicit empty contract for inconclusive verification", async () => {
    expect(await extractContract({ spec: goal, generate: replayProvider(row).text })).toMatchObject({ deliverables: [] });
  });
  it.each(["confirm", "refute"] as const)("executed %s verifier never executes an absent check", async (stance) => {
    const execute = vi.fn(async () => ({ stdout: "REALITY_VERDICT: PASS", stderr: "", exitCode: 0 }));
    expect(await runExecutedRealityGate({ instruction: goal, model: replayProvider(row).provider, stance, execute }))
      .toMatchObject({ verdict: "insufficient", evidence: expect.stringContaining("no check script") });
    expect(execute).not.toHaveBeenCalled();
  });
  it("tree decomposer yields no children, so the tree can abandon rather than invent progress", async () => {
    expect(await llmNodeDecomposer({ model: replayProvider(row).provider })(node)).toMatchObject({ subgoals: [] });
  });
  it("T0REASON-001 understanding prepass explicitly rejects no output", async () => {
    await expect(runUnderstanding({ instruction: goal, generate: replayProvider(row).text }))
      .rejects.toMatchObject({ code: "OMEGA_UNDERSTANDING_NO_OUTPUT", stage: "understand-first" });
  });
  it("T0REASON-002 wide research records an invalid item instead of successful empty text", async () => {
    const worker = createModelWideResearchWorker({ provider: replayProvider(row).provider, agent: REPLAY_AGENT, instruction: goal });
    const result = await runWideResearch({ items: ["input"], worker });
    expect(result).toMatchObject({ total: 1, succeeded: 0, failed: 1, results: [{ ok: false, error: expect.stringMatching(/no (visible )?(text|output)/i) }] });
    expect(result.results[0]).not.toHaveProperty("output");
  });
});

describe("T0 nonempty and fenced controls", () => {
  it("keeps the valid understanding contract", async () => {
    const result = await runUnderstanding({ instruction: goal, generate: async () => '```json\n{"requirements":["sum"],"ambiguities":[],"howVerified":["compare"],"edgeCases":[]}\n```' });
    expect(result.requirements).toEqual(["sum"]);
  });
  it("wide research retains valid model output", async () => {
    const worker = createModelWideResearchWorker({ provider: { id: "valid", supports: ["text"], generate: async () => ({ content: "answer" }) }, agent: REPLAY_AGENT, instruction: goal });
    expect(await runWideResearch({ items: ["input"], worker })).toMatchObject({ succeeded: 1, failed: 0, results: [{ ok: true, output: "answer" }] });
  });
  it("managed planner accepts fenced JSON", async () => {
    const planner = createModelPlanner({ model: { id: "t0", generate: async () => ({ text: '```json\n{"steps":[{"command":"node","args":["check.mjs"]}]}\n```' }) } });
    expect((await planner.planFromText({ taskText: goal })).plan.steps).toHaveLength(1);
  });
  it("debate clustering accepts fenced JSON rather than falling back", async () => {
    const result = await runSocietyDebate({ ...debate, clusterModel: { id: "t0", supports: ["text"], generate: async () => ({ content: '```json\n{"clusters":[["owner","peer"]]}\n```' }) } });
    expect(result).toMatchObject({ clusteredBy: "model", decidedBy: "vote" });
    expect(result.judgeError).toBeUndefined();
  });
});
