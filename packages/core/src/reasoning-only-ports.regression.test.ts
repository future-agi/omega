import { describe, expect, it } from "vitest";
import { createBriefSynthesizerFromProvider } from "./brief-synthesizer-port.js";
import { createRelevanceJudgeFromProvider } from "./relevance-judge-port.js";
import { createMetacognitionFromProvider } from "./metacognition-port.js";
import { createSemanticDistillerFromProvider } from "./semantic-distiller-port.js";
import { createChunkerFromProvider } from "./chunker-port.js";
import { createIterativeCodegenFromProvider, createDiagnoseFromProvider } from "./iterative-codegen-from-provider.js";
import { createModelSupportJudge } from "./research-grounding.js";
import type { ForgeAttempt } from "./tool-forge-loop.js";
import type { ModelProvider } from "./types.js";
import { REASONING_CASES, REPLAY_AGENT, replayProvider } from "./testing/t0-reasoning.fixture.js";

const goal = "Explain a deterministic test result";
const gap = { capability: "count", reason: "need a counter", taskContext: {} };
const briefInput = { goal, lessons: ["Keep original facts"], stuckReason: "no result", compactionSummary: "Test failed" };
const item = { id: "fact", text: "The test failed.", provenance: "test" };
const episode = { id: "episode", content: "The test failed." };
const prior: ForgeAttempt = {
  round: 1, implementationRef: "t0-prior", code: "function count(input) { return input.n; }", tests: [],
  failedTests: [], verdict: "fail", sandboxResult: { ok: false, detail: {} }
};

// A decoded real-wire fixture, not a model mock that invents the stage result.
describe.each(REASONING_CASES)("T0 completion consumers $label", (row) => {
  it("decoder keeps zero visible content, no tools and the recorded usage shape", async () => {
    const { provider } = replayProvider(row);
    const response = await provider.generate({ agent: REPLAY_AGENT, messages: [], tools: [], modalities: ["text"] });
    expect(response.content).toBe("");
    expect(response.toolCalls).toEqual([]);
    expect(response.raw).toMatchObject({ choices: [{ finish_reason: row.finishReason }],
      usage: { completion_tokens: 5171, completion_tokens_details: { reasoning_tokens: 5171 } } });
  });
  it("brief synthesizer preserves facts and an explicit retry direction", async () => {
    const result = await createBriefSynthesizerFromProvider(replayProvider(row).provider, REPLAY_AGENT).synthesize(briefInput);
    expect(result.keyFacts).toEqual([`goal: ${goal}`]);
    expect(result.frameShift).toMatch(/synthesis-failed.*retry/);
  });
  it("relevance judge fails closed to a typed reject policy", async () => {
    expect(await createRelevanceJudgeFromProvider(replayProvider(row).provider, REPLAY_AGENT).judge(goal, item))
      .toEqual({ similarity: 0, informationValue: 0, reliability: 0, recommendation: "reject" });
  });
  it("metacognition declares parse failure, not confident success", async () => {
    expect(await createMetacognitionFromProvider(replayProvider(row).provider, REPLAY_AGENT)
      .assessConfidence(goal, { admitted: [item.text], lastAction: "test" }))
      .toEqual({ confidence: 0.1, rationale: "parse-failure: defaulting to low confidence" });
  });
  it("semantic distiller marks consolidation failure with zero importance", async () => {
    const lessons = await createSemanticDistillerFromProvider(replayProvider(row).provider, REPLAY_AGENT).distill([episode], goal);
    expect(lessons).toMatchObject([{ lesson: expect.stringContaining("consolidation-failed"), importance: 0, sourceIds: [episode.id] }]);
  });
  it("chunker continues with source text, not an empty generated summary", async () => {
    const result = await createChunkerFromProvider(replayProvider(row).provider, REPLAY_AGENT).recode([item], goal, 80);
    expect(result.chunk).toContain("The test failed");
    expect(result.coversIds).toEqual([item.id]);
  });
  it("forge codegen throws its typed empty-reply error", async () => {
    await expect(createIterativeCodegenFromProvider(replayProvider(row).provider, REPLAY_AGENT).generate(gap, [], []))
      .rejects.toMatchObject({ code: "forge_codegen_unparseable", detail: "empty" });
  });
  it("forge diagnosis preserves prior code and declares retry", async () => {
    expect(await createDiagnoseFromProvider(replayProvider(row).provider, REPLAY_AGENT)(prior))
      .toMatchObject({ kind: "fix-tool", patchedCode: prior.code, explanation: expect.stringContaining("Diagnosis unavailable") });
  });
  it("citation judge cannot claim support from reasoning alone", async () => {
    expect(await createModelSupportJudge(replayProvider(row).provider)("The test passed", "The test failed")).toBe("unsupported");
  });
});

function fencedProvider(value: unknown): ModelProvider {
  return { id: "fenced-fixture", supports: ["text"], async generate() {
    return { content: `\`\`\`json\n${JSON.stringify(value)}\n\`\`\`` };
  } };
}
describe("T0 JSON-fence contracts: real consumer entrypoints", () => {
  it("relevance judge reads fenced JSON rather than silently rejecting it", async () => {
    const verdict = { similarity: 0.9, informationValue: 0.8, reliability: 1, recommendation: "admit-full" };
    expect(await createRelevanceJudgeFromProvider(fencedProvider(verdict), REPLAY_AGENT).judge(goal, item)).toEqual(verdict);
  });
  it("metacognition reads the fenced judgment", async () => {
    const verdict = { confidence: 0.8, rationale: "Evidence is present" };
    expect(await createMetacognitionFromProvider(fencedProvider(verdict), REPLAY_AGENT)
      .assessConfidence(goal, { admitted: [item.text], lastAction: "test" })).toEqual(verdict);
  });
  it("brief synthesis reads fenced JSON", async () => {
    const verdict = { keyFacts: [item.text], lessonsLearned: ["Inspect failure"], frameShift: "Try a smaller test" };
    expect(await createBriefSynthesizerFromProvider(fencedProvider(verdict), REPLAY_AGENT).synthesize(briefInput)).toEqual(verdict);
  });
  it("chunker reads fenced JSON", async () => {
    const verdict = { chunk: "test failed", coversIds: [item.id], estTokens: 3 };
    expect(await createChunkerFromProvider(fencedProvider(verdict), REPLAY_AGENT).recode([item], goal, 80)).toEqual(verdict);
  });
  it("distiller reads a fenced JSON array", async () => {
    const verdict = [{ lesson: "Inspect failure", sourceIds: [episode.id], importance: 0.7 }];
    expect(await createSemanticDistillerFromProvider(fencedProvider(verdict), REPLAY_AGENT).distill([episode], goal)).toEqual(verdict);
  });
});
