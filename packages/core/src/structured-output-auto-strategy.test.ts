import { describe, expect, it } from "vitest";
import * as framework from "./framework.js";
import { modelCapabilitySetFrom } from "./model-registry/capabilities.js";
import type { JsonObject, ModelProvider, ModelRequest, ModelResponse } from "./types.js";

const schema: JsonObject = {
  type: "object",
  properties: { count: { type: "integer", minimum: 0 } },
  required: ["count"],
  additionalProperties: false
};
const finalAnswer = (count: number): ModelResponse => ({
  content: "",
  toolCalls: [{ id: `answer-${count}`, name: "final_answer", arguments: { count } }]
});

class ScriptedModel implements ModelProvider {
  readonly supports = ["text"] as const;
  readonly requests: ModelRequest[] = [];
  readonly capabilities: ModelProvider["capabilities"];
  constructor(readonly id: string, structuredOutput: "yes" | "no" | "unknown" | undefined, private readonly reply: ModelResponse) {
    this.capabilities = structuredOutput === undefined
      ? undefined
      : modelCapabilitySetFrom({ structuredOutput }, "builtin");
  }
  async generate(request: ModelRequest): Promise<ModelResponse> {
    this.requests.push({ ...request, messages: [...request.messages] });
    return this.reply;
  }
}

function appFor(model: ModelProvider) {
  return framework.createOmega({
    streaming: "off",
    maxTurns: 4,
    providers: [model],
    agents: [framework.agent({ id: "reporter", name: "Reporter", instructions: "Report the count.", model: model.id, output: schema })]
  });
}

describe("runJson strategy auto", () => {
  it("sends the native format when the provider declares structured output", async () => {
    const model = new ScriptedModel("native-capable", "yes", { content: '{"count":2}' });
    const result = await appFor(model).runJson("Count.", { strategy: "auto", output: schema });
    expect(result.value).toEqual({ count: 2 });
    expect(model.requests[0]?.responseFormat?.schema).toEqual(schema);
    expect(model.requests[0]?.tools.some((item) => item.name === "final_answer")).toBe(false);
    expect(result.run.metadata?.structuredOutputStrategy).toBe("native");
  });

  it("uses the terminal tool when the provider does not declare structured output", async () => {
    for (const declared of ["no", "unknown", undefined] as const) {
      const model = new ScriptedModel(`plain-${declared}`, declared, finalAnswer(5));
      const result = await appFor(model).runJson("Count.", { strategy: "auto", output: schema });
      expect(result.value).toEqual({ count: 5 });
      expect(model.requests[0]?.responseFormat).toBeUndefined();
      expect(model.requests[0]?.tools.some((item) => item.name === "final_answer")).toBe(true);
      expect(result.run.metadata?.structuredOutputStrategy).toBe("tool");
    }
  });

  it("keeps explicit native and tool strategies as they were, with no strategy record", async () => {
    const capable = new ScriptedModel("explicit-native", "no", { content: '{"count":3}' });
    const native = await appFor(capable).runJson("Count.", { strategy: "native", output: schema });
    expect(native.value).toEqual({ count: 3 });
    expect(capable.requests[0]?.responseFormat?.schema).toEqual(schema);
    expect(native.run.metadata?.structuredOutputStrategy).toBeUndefined();
    const plain = new ScriptedModel("explicit-tool", "yes", finalAnswer(4));
    const tool = await appFor(plain).runJson("Count.", { strategy: "tool", output: schema });
    expect(tool.value).toEqual({ count: 4 });
    expect(plain.requests[0]?.tools.some((item) => item.name === "final_answer")).toBe(true);
    expect(tool.run.metadata?.structuredOutputStrategy).toBeUndefined();
  });

  it("rejects an unknown strategy with a TypeError that does not echo the value", async () => {
    const model = new ScriptedModel("bad-strategy", "yes", { content: '{"count":1}' });
    const secret = "sk-secret-strategy-value";
    const error = await appFor(model).runJson("Count.", { strategy: secret as unknown as "auto", output: schema }).then(() => undefined, (caught: unknown) => caught);
    expect(error).toBeInstanceOf(TypeError);
    expect((error as TypeError).message).not.toContain(secret);
    expect(model.requests).toHaveLength(0);
  });
});
