import { describe, expect, it } from "vitest";
import { agent, agentStep, createOmega, defineWorkflow } from "./index.js";
import { scriptedModel } from "./testing.js";

async function agentStepOutput(reply: { content: string; raw: { finishReason: string } }) {
  const model = scriptedModel({ id: "cap-model", turns: [reply] });
  const writer = agent({ id: "writer", name: "Writer", model: model.id, instructions: "Answer." });
  const app = createOmega({ providers: [model], agents: [writer] });
  const result = await app.runWorkflow(defineWorkflow({ name: "Cut", steps: [agentStep("answer", writer)] }), "Explain.");
  const step = result.steps.find((candidate) => candidate.kind === "agent");
  return { status: step?.status, output: step?.output as Record<string, unknown> };
}

describe("a workflow agent step and the model's output limit", () => {
  it("a workflow agent step stores the provider's output-limit stop as outputTruncation", async () => {
    const cut = await agentStepOutput({ content: "partial answer", raw: { finishReason: "length" } });
    expect(cut.status).toBe("succeeded");
    expect(cut.output.content).toBe("partial answer");
    expect(cut.output.outputTruncation).toEqual({ reason: "output_limit", providerStopReason: "length" });
    expect(Object.keys(cut.output.outputTruncation as object)).toEqual(["reason", "providerStopReason"]);
    const whole = await agentStepOutput({ content: "whole answer", raw: { finishReason: "stop" } });
    expect(whole.status).toBe("succeeded");
    expect(Object.hasOwn(whole.output, "outputTruncation")).toBe(false);
  });
});
