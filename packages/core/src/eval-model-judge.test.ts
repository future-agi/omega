import { describe, expect, it } from "vitest";
import { EvalRunner, parseEvalSuite } from "./evals.js";
import { createOmega } from "./framework.js";
import { ProviderRegistry } from "./models.js";
import { OmegaRuntime } from "./runtime.js";
import { InMemoryTraceSink } from "./tracing.js";
import type { AgentSpec, ModelProvider, ModelRequest, ModelResponse } from "./types.js";

function stubProvider(id: string, respond: (request: ModelRequest) => string): ModelProvider {
  return {
    id,
    supports: ["text"],
    async generate(request: ModelRequest): Promise<ModelResponse> {
      return {
        content: respond(request),
        finishReason: "stop"
      };
    }
  };
}

describe("Eval model.judge / model-judge evaluator (OME-1566)", () => {
  it("grades semantic meaning in EvalRunner using both model.judge and model-judge kinds", async () => {
    const agentProvider = stubProvider("agent-stub", (req) => {
      const user = String(req.messages[req.messages.length - 1]?.content ?? "");
      return user.includes("Paris") ? "France's capital is Paris." : "I do not know.";
    });
    const judgeCalls: ModelRequest[] = [];
    const judgeProvider = stubProvider("judge-stub", (req) => {
      judgeCalls.push(req);
      const prompt = String(req.messages[req.messages.length - 1]?.content ?? "");
      if (prompt.includes("France's capital is Paris.")) {
        return JSON.stringify({ score: 0.95, passed: true, reason: "Correctly identifies Paris as the capital of France." });
      }
      return JSON.stringify({ score: 0.1, passed: false, reason: "Failed to answer the question." });
    });

    const runtime = new OmegaRuntime({
      providers: new ProviderRegistry().register(agentProvider).register(judgeProvider),
      trace: new InMemoryTraceSink()
    });
    const agent: AgentSpec = {
      id: "qa-agent",
      name: "QA Agent",
      model: "agent-stub",
      instructions: "Answer questions."
    };

    const suite = parseEvalSuite({
      id: "semantic-suite",
      passThreshold: 0.8,
      cases: [
        {
          id: "pass-case",
          input: "What is the capital of France (Paris)?",
          judges: [
            {
              id: "meaning-check",
              kind: "model.judge",
              threshold: 0.8,
              params: {
                rubric: "The response must accurately identify Paris as the capital of France.",
                provider: "judge-stub",
                model: "judge-v1"
              }
            }
          ]
        },
        {
          id: "fail-case",
          input: "What is the capital of Mars?",
          judges: [
            {
              id: "alias-check",
              kind: "model-judge",
              threshold: 0.8,
              params: {
                criteria: "Must provide a factual capital city.",
                provider: "judge-stub"
              }
            }
          ]
        }
      ]
    });

    const result = await new EvalRunner({ runtime, agent }).runSuite(suite);
    expect(result.passed).toBe(false);
    expect(result.passedCases).toBe(1);
    expect(result.failedCases).toBe(1);
    expect(result.caseResults[0]?.passed).toBe(true);
    expect(result.caseResults[0]?.score).toBeCloseTo(0.95, 5);
    expect(result.caseResults[0]?.judgeResults[0]?.reason).toContain("Paris");
    expect(result.caseResults[1]?.passed).toBe(false);
    expect(result.caseResults[1]?.score).toBeCloseTo(0.1, 5);
    expect(judgeCalls).toHaveLength(2);
    expect(judgeCalls[0]?.agent.model).toBe("judge-v1");
  });

  it("works through app.evaluate() with an injected judgeProvider and fails closed on unparseable judge output", async () => {
    const app = createOmega({
      providers: [stubProvider("mock", () => "Refactored the function cleanly with O(n) time.")],
      agents: [
        {
          id: "coder",
          name: "Coder",
          model: "mock",
          instructions: "Write clean code."
        }
      ]
    });

    const passingJudge = stubProvider("grader", () => "```json\n{\"score\": 1, \"passed\": true, \"reason\": \"Meets rubric.\"}\n```");
    const passedResult = await app.evaluate(
      {
        id: "app-semantic-pass",
        judges: [{ kind: "model-judge", threshold: 0.9, params: { rubric: "Explains linear time complexity." } }],
        cases: [{ id: "c1", input: "Optimize this loop." }]
      },
      { judgeProvider: passingJudge }
    );
    expect(passedResult.passed).toBe(true);
    expect(passedResult.score).toBe(1);

    const brokenJudge = stubProvider("broken-grader", () => "looks fine to me!");
    const brokenResult = await app.evaluate(
      {
        id: "app-semantic-malformed",
        judges: [{ kind: "model.judge", threshold: 0.5, params: { rubric: "Explains linear time complexity." } }],
        cases: [{ id: "c1", input: "Optimize this loop." }]
      },
      { judgeProvider: brokenJudge }
    );
    expect(brokenResult.passed).toBe(false);
    expect(brokenResult.score).toBe(0);
    expect(brokenResult.caseResults[0]?.judgeResults[0]?.reason).toMatch(/non-JSON|unparseable/i);
  });

  it("rejects model.judge / model-judge specs without a rubric, criteria, or prompt at parse time", () => {
    expect(() =>
      parseEvalSuite({
        id: "bad-judge",
        judges: [{ kind: "model-judge", params: {} }],
        cases: [{ id: "c1", input: "hi" }]
      })
    ).toThrow(/rubric|criteria|prompt/i);
  });
});
