import { describe, expect, it } from "vitest";
import { ModelProviderHttpError } from "./model-provider-http-error.js";
import { ProviderRegistry } from "./models.js";
import { OmegaRuntime } from "./runtime.js";
import { defineTool, ToolRegistry } from "./tools.js";
import { InMemoryTraceSink } from "./tracing.js";
import type { AgentSpec, ModelRequest, ModelResponse } from "./types.js";

const agent: AgentSpec = {
  id: "reader", name: "Reader", instructions: "Read the document.", model: "fixture",
  tools: ["read_document"], sandbox: { mode: "none" }
};
const capped: ModelResponse = { content: "Step 1 of 3…", raw: { stop_reason: "max_tokens" } };

function fixture(maxModelCalls: number, replies: readonly (ModelResponse | Error)[]) {
  const requests: ModelRequest[] = [];
  const retractions: number[] = [];
  const trace = new InMemoryTraceSink();
  const runtime = new OmegaRuntime({
    maxTurns: 4, maxModelCalls, onModelCallLimit: "finish", trace,
    providers: new ProviderRegistry().register({
      id: agent.model, supports: ["text"],
      async generate(request) {
        requests.push(request);
        const reply = replies[requests.length - 1];
        if (reply === undefined) throw new Error("Unexpected dispatch");
        if (reply instanceof Error) throw reply;
        return reply;
      }
    }),
    tools: new ToolRegistry().register(defineTool({
      name: "read_document", description: "Read the fixture.", inputSchema: { type: "object", properties: {} },
      execute() { return "document ".repeat(1500); }
    }))
  });
  const run = () => runtime.run(agent, { input: "Read the document." }, {
    continueOnOutputTruncation: true,
    onModelStreamEvent(event, context) {
      if (event.kind === "model.stream.retracted" && event.metadata?.reason === "output_limit") retractions.push(context.turn);
    }
  });
  return { run, requests, retractions, trace };
}

describe("output cap recovery with an independent call budget", () => {
  it("finishes at one call without publishing an incomplete visible answer", async () => {
    const f = fixture(1, [capped]);
    const result = await f.run();
    expect(f.requests).toHaveLength(1);
    expect(result).toMatchObject({ stopReason: "model_call_limit", content: "" });
    expect(result).not.toHaveProperty("outputTruncation");
    expect(f.retractions).toEqual([0]);
  });

  it("does not return the withdrawn draft when a context refit is denied at the call limit", async () => {
    const f = fixture(3, [
      { content: "", toolCalls: [{ id: "read", name: "read_document", arguments: {} }] },
      capped,
      new ModelProviderHttpError("The input (8000 tokens) is longer than the model's context length (6000 tokens).", 400)
    ]);
    const result = await f.run();
    expect(f.requests).toHaveLength(3);
    expect(result.toolResults).toMatchObject([{ id: "read", ok: true }]);
    expect(f.retractions).toEqual([1]);
    expect(await f.trace.list()).toEqual(expect.arrayContaining([
      expect.objectContaining({ kind: "model.context_overflow.trimmed", data: expect.objectContaining({ turn: 2, trigger: "provider_rejection" }) }),
      expect.objectContaining({ kind: "run.model_call_limit", data: expect.objectContaining({ turn: 2, modelCalls: 3 }) })
    ]));
    expect(result).toMatchObject({ stopReason: "model_call_limit", content: "" });
    expect(result).not.toHaveProperty("outputTruncation");
  });
});
