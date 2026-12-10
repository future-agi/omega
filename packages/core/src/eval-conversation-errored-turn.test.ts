import { expect, it } from "vitest";
import { EvalRunner, parseEvalSuite, type EvalCaseResult, type EvalConversationTurn } from "./evals.js";
import { agent } from "./framework.js";
import { ProviderRegistry } from "./models.js";
import { OmegaRuntime } from "./runtime.js";
import type { ModelProvider } from "./types.js";

const errorInput = "Trigger the fixture provider error.";
const providerError = "Fixture provider rejected the second turn.";

async function runConversation(turns: EvalConversationTurn[]) {
  const model: ModelProvider = {
    id: "representative-turn-fixture",
    supports: ["text"],
    async generate(request) {
      const input = request.messages.findLast((message) => message.role === "user")?.content;
      if (input === errorInput) throw new Error(providerError);
      if (typeof input !== "string") throw new Error("Expected a text input.");
      return { content: input };
    }
  };
  const runtime = new OmegaRuntime({ providers: new ProviderRegistry().register(model) });
  const spec = agent({
    id: "representative-turn-agent", name: "Representative turn", instructions: "Repeat the input.",
    model: model.id, tools: [], memory: false, learning: false
  }).spec;
  const suite = parseEvalSuite({
    id: "representative-turn", judges: [{ kind: "output.exact" }], cases: [{ id: "conversation", turns }]
  });
  const result = await new EvalRunner({ runtime, agent: spec }).runSuite(suite);
  return result.caseResults[0]!;
}

function representativeFields({ runId, traceId, judgeResults }: EvalCaseResult) {
  return { runId, traceId, judgeResults };
}

it("represents a conversation by the provider error after a judged failure and preserves turn order", async () => {
  const item = await runConversation([
    { input: "first answer", expectedOutput: "a different answer" },
    { input: errorInput, expectedOutput: "second answer" },
    { input: "third answer", expectedOutput: "third answer" }
  ]);
  expect(item.turnResults?.map(({ turn, input, passed }) => [turn, input, passed])).toEqual([
    [1, "first answer", false], [2, errorInput, false], [3, "third answer", true]
  ]);
  const [judged, errored] = item.turnResults!;
  expect(judged!.error).toBeUndefined();
  expect(judged!.judgeResults).toEqual([expect.objectContaining({ id: "output.exact", passed: false })]);
  expect(errored!.error).toBe(providerError);
  expect(errored!.judgeResults).toEqual([expect.objectContaining({ id: "output.exact", reason: `run failed: ${providerError}` })]);
  expect(item.error).toBe(errored!.error);
  expect(item.passed).toBe(false);
  expect(representativeFields(item)).toEqual(representativeFields(errored!));
});

it("represents a conversation with judged failures and no errors by its first failed turn", async () => {
  const item = await runConversation([
    { input: "first answer", expectedOutput: "first answer" },
    { input: "second answer", expectedOutput: "a different answer" },
    { input: "third answer", expectedOutput: "a different answer" }
  ]);
  expect(item.turnResults?.map(({ passed, error }) => [passed, error])).toEqual([
    [true, undefined], [false, undefined], [false, undefined]
  ]);
  expect(item.passed).toBe(false);
  expect(item.error).toBeUndefined();
  expect(representativeFields(item)).toEqual(representativeFields(item.turnResults![1]!));
});

it("represents an all-pass conversation by its last turn", async () => {
  const item = await runConversation([
    { input: "first answer", expectedOutput: "first answer" },
    { input: "second answer", expectedOutput: "second answer" },
    { input: "third answer", expectedOutput: "third answer" }
  ]);
  expect(item.turnResults?.map((turn) => turn.passed)).toEqual([true, true, true]);
  expect(item.passed).toBe(true);
  expect(item.error).toBeUndefined();
  expect(representativeFields(item)).toEqual(representativeFields(item.turnResults![2]!));
});
