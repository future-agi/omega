import { expect, it } from "vitest";
import { runAgent, type OutputTruncation } from "./index.js";

it("returns an output-limit outcome through the public SDK without inspecting raw", async () => {
  const result = await runAgent(
    { name: "Answer", instructions: "Explain.", model: "fixture", tools: [], sandbox: { mode: "none" } },
    "Explain.",
    { providers: [{ id: "fixture", supports: ["text"], async generate() {
      return { content: "cut answer", raw: { status: "incomplete", incomplete_details: { reason: "max_output_tokens" } } };
    } }] }
  );
  const expected: OutputTruncation = { reason: "output_limit", providerStopReason: "max_output_tokens" };
  expect(result.content).toBe("cut answer");
  expect(result.outputTruncation).toEqual(expected);
});
