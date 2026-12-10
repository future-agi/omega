import { describe, expect, it } from "vitest";
import * as framework from "./framework.js";
import type { OmegaAppOptions, OmegaAppStructuredRunOptions } from "./framework.js";
import { OmegaStructuredOutputError } from "./structured-output-repair.js";
import type { JsonObject, ModelProvider, ModelRequest, ModelResponse, ToolDefinition } from "./types.js";

const schema: JsonObject = {
  type: "object",
  properties: { count: { type: "integer", minimum: 0 } },
  required: ["count"],
  additionalProperties: false
};
// The intersection collects on BASE; output makes BASE recognize the input/options overload.
const toolStrategy: OmegaAppStructuredRunOptions & { strategy: "tool" } = { strategy: "tool", output: schema };
const nativeStrategy: OmegaAppStructuredRunOptions & { strategy: "native" } = { strategy: "native", output: schema };
const final = (count: number | string): ModelResponse => ({
  content: "This prose is not the structured value.",
  toolCalls: [{ id: `answer-${count}`, name: "final_answer", arguments: { count } }]
});
const lookup: ModelResponse = { content: "", toolCalls: [{ id: "lookup", name: "lookup_count", arguments: {} }] };
// Honor the actual provider request instead of emitting a tool despite toolChoice:none.
const requestedFinal = (count: number | string) => (request: ModelRequest): ModelResponse =>
  request.toolChoice === "none" || request.messages.some((message) =>
    message.role === "system" && typeof message.content === "string" && message.content.includes("Do not call tools"))
    ? { content: JSON.stringify({ count }) }
    : final(count);

class ScriptedModel implements ModelProvider {
  readonly id = "structured-tool-test";
  readonly supports = ["text"] as const;
  readonly requests: ModelRequest[] = [];
  constructor(
    private readonly replies: readonly (ModelResponse | ((request: ModelRequest) => ModelResponse))[],
    private readonly fallback: ModelResponse = { content: '{"count":99}' }
  ) {}
  async generate(request: ModelRequest): Promise<ModelResponse> {
    this.requests.push({ ...request, messages: [...request.messages] });
    // BASE reaches a schema-valid but incorrect fallback, then fails the value assertion.
    const reply = this.replies[this.requests.length - 1] ?? this.fallback;
    return typeof reply === "function" ? reply(request) : reply;
  }
}

function appFor(model: ModelProvider, tools: readonly ToolDefinition[] = [], options: Partial<OmegaAppOptions> = {}) {
  return framework.createOmega({
    streaming: "off",
    maxTurns: 6,
    providers: [model],
    tools,
    agents: [framework.agent({
      id: "reporter", name: "Reporter", instructions: "Report the count.", model: model.id,
      tools: tools.map((item) => item.name), output: schema
    })],
    ...options
  });
}

function counterTool(onExecute: () => void, name = "lookup_count"): ToolDefinition {
  return {
    name, description: "Read the current count.", inputSchema: { type: "object" },
    annotations: { readOnly: true },
    execute() { onExecute(); return { count: 7 }; }
  };
}

function expectTerminalFinalization(request: ModelRequest | undefined) {
  expect(request?.toolChoice).toBe("required");
  expect(request?.tools.some((tool) => tool.name === "final_answer")).toBe(true);
  expect(request?.messages).toContainEqual(expect.objectContaining({
    role: "system", content: expect.stringMatching(/call final_answer alone.*do not call ordinary tools/i)
  }));
  expect(request?.messages.some((message) => typeof message.content === "string" && message.content.includes("Do not call tools"))).toBe(false);
}

describe("runJson tool strategy", () => {
  it("returns terminal tool arguments as the value without another model turn", async () => {
    const model = new ScriptedModel([final(7)]);
    const app = appFor(model);
    const result = await app.runJson("Count.", toolStrategy);
    expect(result.value).toEqual({ count: 7 });
    expect(result.json).toEqual({ count: 7 });
    expect(result.repairs).toBe(0);
    expect(model.requests).toHaveLength(1);
    expect(model.requests[0]?.tools).toEqual([expect.objectContaining({ name: "final_answer", inputSchema: schema })]);
    expect(model.requests[0]?.responseFormat).toBeUndefined();
    expect(model.requests[0]?.agent.instructions).not.toContain("Return only valid JSON");
    expect(result.run.toolResults).toHaveLength(0);
    expect(app.tools.get("final_answer")).toBeUndefined();
  });

  it("routes shared strategy options through the input overload before checking the value", async () => {
    const model = new ScriptedModel([final(8)]);
    const outcome = await appFor(model).runJson("Count.", toolStrategy).then(
      (result) => ({ value: result.value }), (error: unknown) => ({ error })
    );
    // On BASE this must reach the provider, not reject with Unknown agent: Count.
    expect(model.requests[0]?.messages).toContainEqual(expect.objectContaining({ role: "user", content: "Count." }));
    expect(outcome).toEqual({ value: { count: 8 } });
  });

  it("repairs invalid terminal arguments through a tool error then succeeds", async () => {
    const model = new ScriptedModel([final("bad"), final(4)]);
    const result = await appFor(model).runJson("Count.", toolStrategy);
    expect(result.value).toEqual({ count: 4 });
    expect(result.repairs).toBe(1);
    expect(model.requests).toHaveLength(2);
    expect(result.run.toolResults).toEqual([expect.objectContaining({ name: "final_answer", ok: false, error: expect.stringContaining("count") })]);
    expect(model.requests[1]?.messages).toContainEqual(expect.objectContaining({ role: "tool", toolCallId: "answer-bad", content: expect.stringContaining("count") }));
  });

  it("rejects a reserved terminal name collision before calling the model", async () => {
    let effects = 0;
    const model = new ScriptedModel([{ content: '{"count":1}' }]);
    const app = appFor(model, [counterTool(() => effects++, "final_answer")]);
    await expect(app.runJson("Count.", toolStrategy)).rejects.toThrow(/reserved.*final_answer|final_answer.*reserved/i);
    expect(model.requests).toHaveLength(0);
    expect(effects).toBe(0);
  });

  it("keeps default and explicit native strategies on the existing JSON path", async () => {
    const model = new ScriptedModel([{ content: '{"count":2}' }, { content: '{"count":3}' }]);
    const app = appFor(model);
    expect((await app.runJson("Count.")).value).toEqual({ count: 2 });
    expect((await app.runJson("Count.", nativeStrategy)).value).toEqual({ count: 3 });
    for (const request of model.requests) {
      expect(request.responseFormat?.schema).toEqual(schema);
      expect(request.tools.some((item) => item.name === "final_answer")).toBe(false);
    }
  });

  it("rejects tool strategy with streaming before dispatch", async () => {
    const model = new ScriptedModel([{ content: '{"count":1}' }]);
    await expect(appFor(model, [], { streaming: "auto" }).runJson("Count.", toolStrategy)).rejects.toThrow(/tool.*streaming|streaming.*tool/i);
    expect(model.requests).toHaveLength(0);
  });

  it("rejects a stream callback for tool strategy before dispatch", async () => {
    const model = new ScriptedModel([{ content: '{"count":1}' }]);
    await expect(appFor(model).runJson("Count.", { ...toolStrategy, onModelStreamEvent: () => {} })).rejects.toThrow(/tool.*streaming|streaming.*tool/i);
    expect(model.requests).toHaveLength(0);
  });

  it("keeps ordinary tools available before the terminal answer", async () => {
    let effects = 0;
    const model = new ScriptedModel([lookup, final(7)]);
    const result = await appFor(model, [counterTool(() => effects++)]).runJson("Count.", toolStrategy);
    expect(result.value).toEqual({ count: 7 });
    expect(effects).toBe(1);
    expect(model.requests).toHaveLength(2);
    expect(model.requests[0]?.tools.map((item) => item.name)).toEqual(["lookup_count", "final_answer"]);
  });

  it("permits the terminal answer after an ordinary tool exhausts maxToolCalls", async () => {
    let effects = 0;
    const model = new ScriptedModel([lookup, requestedFinal(7)]);
    const outcome = await appFor(model, [counterTool(() => effects++)]).runJson("Count.", {
      ...toolStrategy, maxToolCalls: 1
    }).then((result) => result, (error: unknown) => error);
    expectTerminalFinalization(model.requests[1]);
    expect(outcome).toMatchObject({ value: { count: 7 }, repairs: 0 });
    expect(effects).toBe(1);
    expect(model.requests).toHaveLength(2);
  });

  it("repairs terminal arguments when an invalid attempt exhausts maxToolCalls", async () => {
    const model = new ScriptedModel([final("bad"), requestedFinal(4)]);
    const outcome = await appFor(model).runJson("Count.", { ...toolStrategy, maxToolCalls: 1 })
      .then((result) => result, (error: unknown) => error);
    expectTerminalFinalization(model.requests[1]);
    expect(outcome).toMatchObject({ value: { count: 4 }, repairs: 1 });
    expect(model.requests).toHaveLength(2);
  });

  it("repairs invalid terminal arguments across the finalization turn boundary", async () => {
    const model = new ScriptedModel([final("first"), requestedFinal("second"), requestedFinal(6)]);
    const outcome = await appFor(model, [], { maxTurns: 1 }).runJson("Count.", { ...toolStrategy, maxRepairs: 2 })
      .then((result) => result, (error: unknown) => error);
    expectTerminalFinalization(model.requests[1]);
    expectTerminalFinalization(model.requests[2]);
    expect(model.requests[2]?.messages).toContainEqual(expect.objectContaining({
      role: "tool", toolCallId: "answer-second", content: expect.stringContaining("count")
    }));
    expect(outcome).toMatchObject({ value: { count: 6 }, repairs: 2 });
    expect(model.requests).toHaveLength(3);
  });

  it("keeps ordinary execution prohibited during terminal finalization", async () => {
    let effects = 0;
    const model = new ScriptedModel([lookup, { ...lookup, toolCalls: [{ id: "extra", name: "lookup_count", arguments: {} }] }, requestedFinal(7)]);
    const outcome = await appFor(model, [counterTool(() => effects++)]).runJson("Count.", { ...toolStrategy, maxToolCalls: 1 })
      .then((result) => result, (error: unknown) => error);
    expectTerminalFinalization(model.requests[1]);
    expectTerminalFinalization(model.requests[2]);
    expect(outcome).toMatchObject({ value: { count: 7 }, repairs: 0, run: {
      toolResults: [expect.objectContaining({ ok: true }), expect.objectContaining({ id: "extra", ok: false, metadata: { runtimeFinalizationToolCallDenied: true } })]
    } });
    expect(effects).toBe(1);
    expect(model.requests).toHaveLength(3);
  });

  it("rejects mixed terminal and ordinary calls before ordinary tool effects", async () => {
    let effects = 0;
    const model = new ScriptedModel([{
      content: "", toolCalls: [
        { id: "lookup", name: "lookup_count", arguments: {} },
        { id: "answer", name: "final_answer", arguments: { count: 7 } }
      ]
    }]);
    await expect(appFor(model, [counterTool(() => effects++)]).runJson("Count.", toolStrategy)).rejects.toThrow(/final_answer.*only tool call/i);
    expect(effects).toBe(0);
    expect(model.requests).toHaveLength(1);
  });

  it("rejects duplicate terminal calls instead of choosing one", async () => {
    const model = new ScriptedModel([{
      content: "", toolCalls: [
        { id: "one", name: "final_answer", arguments: { count: 1 } },
        { id: "two", name: "final_answer", arguments: { count: 2 } }
      ]
    }]);
    await expect(appFor(model).runJson("Count.", toolStrategy)).rejects.toThrow(/final_answer.*only tool call/i);
    expect(model.requests).toHaveLength(1);
  });

  it("does not accept plain JSON without a terminal call in tool strategy", async () => {
    const model = new ScriptedModel([{ content: '{"count":1}' }]);
    await expect(appFor(model).runJson("Count.", toolStrategy)).rejects.toThrow(/requires.*final_answer/i);
  });

  it("validates terminal arguments even when ordinary tool validation is disabled", async () => {
    const model = new ScriptedModel([final("bad"), final(5)]);
    const result = await appFor(model, [], { validateToolInput: false }).runJson("Count.", toolStrategy);
    expect(result.value).toEqual({ count: 5 });
    expect(result.repairs).toBe(1);
    expect(result.run.toolResults[0]).toMatchObject({ ok: false, error: expect.stringContaining("count") });
    expect(model.requests).toHaveLength(2);
  });

  it("bounds invalid terminal repair attempts with maxRepairs", async () => {
    const model = new ScriptedModel([final("bad"), final(1)]);
    await expect(appFor(model).runJson("Count.", { ...toolStrategy, maxRepairs: 0 })).rejects.toThrow(/structured output.*validation/i);
    expect(model.requests).toHaveLength(1);
  });

  for (const shape of ["flat", "nested"] as const) {
    const prices: JsonObject = {
      type: "object",
      additionalProperties: shape === "flat" ? { type: "number" } : {
        type: "object", properties: { price: { type: "number" } }, required: ["price"], additionalProperties: false
      }
    };
    const value = (price: number | string): JsonObject => shape === "flat" ? { price } : { item: { price } };
    const path = shape === "flat" ? "$.price" : "$.item.price";
    // The tool-input validator now enforces additionalProperties schemas first and reports "input.<path>".
    const toolPath = path.replace("$.", "input.");
    const candidate = (price: number | string): ModelResponse => ({
      content: "", toolCalls: [{ id: `price-${price}`, name: "final_answer", arguments: value(price) }],
      usage: { inputTokens: 2, outputTokens: 3, totalTokens: 5 }
    });
    const fallback: ModelResponse = { content: JSON.stringify(value(99)) };

    it(`repairs ${shape} schema-valued additionalProperties before accepting a terminal answer`, async () => {
      let parses = 0;
      const model = new ScriptedModel([candidate("bad"), candidate(3)], fallback);
      const outcome = await appFor(model).runJson("Prices.", {
        ...toolStrategy, maxRepairs: 1,
        output: { schema: prices, parse(json) { parses++; return json; } }
      }).then((result) => result, (error: unknown) => error);
      // Repair-1 prematurely rejects; BASE resolves with the valid but incorrect fallback.
      expect(outcome).toMatchObject({ value: value(3), json: value(3), repairs: 1, run: {
        toolResults: [expect.objectContaining({ name: "final_answer", ok: false, error: expect.stringContaining(toolPath) })]
      } });
      expect(model.requests).toHaveLength(2);
      expect(model.requests[1]?.messages).toContainEqual(expect.objectContaining({
        role: "tool", toolCallId: "price-bad", content: expect.stringContaining(toolPath)
      }));
      expect(parses).toBe(1);
    });

    for (const maxRepairs of [0, 1, 2]) {
      it(`preserves ${shape} additionalProperties exhaustion metadata with maxRepairs ${maxRepairs}`, async () => {
        let parses = 0;
        const model = new ScriptedModel(Array.from({ length: maxRepairs + 1 }, (_, index) => candidate(`bad-${index}`)), fallback);
        const failure: unknown = await appFor(model, [], { maxTurns: 1 }).runJson("Prices.", {
          ...toolStrategy, maxRepairs,
          output: { schema: prices, parse(json) { parses++; return json; } }
        }).then(() => undefined, (error: unknown) => error);
        expect(failure).toBeInstanceOf(OmegaStructuredOutputError);
        if (!(failure instanceof OmegaStructuredOutputError)) throw new Error("Expected structured failure metadata");
        expect(failure.repairs).toBe(maxRepairs);
        expect(failure.kind).toBe("validation");
        expect(failure.errors).toEqual([`${path} must be number, received string`]);
        expect(failure.json).toEqual(value(`bad-${maxRepairs}`));
        expect(failure.run.content).toBe(JSON.stringify(failure.json));
        expect(failure.run.messages).toContainEqual(expect.objectContaining({ role: "assistant", content: JSON.stringify(failure.json) }));
        expect(failure.run.toolResults).toHaveLength(maxRepairs);
        for (const result of failure.run.toolResults) {
          expect(result).toMatchObject({ name: "final_answer", ok: false, error: expect.stringMatching(new RegExp(`(\\$\\.|input\\.)${path.replace("$.", "").replace(".", "\\.")} must be`)) });
        }
        expect(failure.usage).toEqual({ inputTokens: 2 * (maxRepairs + 1), outputTokens: 3 * (maxRepairs + 1), totalTokens: 5 * (maxRepairs + 1) });
        expect(failure.run.usage).toEqual(failure.usage);
        expect(model.requests).toHaveLength(maxRepairs + 1);
        for (const request of model.requests.slice(1)) expectTerminalFinalization(request);
        expect(parses).toBe(0);
      });
    }
  }

  for (const kind of ["JSON Schema", "Standard Schema"] as const) {
    for (const maxRepairs of [0, 2]) {
      it(`preserves ${kind} failure metadata with maxRepairs ${maxRepairs}`, async () => {
        let validations = 0;
        let parses = 0;
        const invalid = (index: number) => kind === "JSON Schema" ? `bad-${index}` : index * 2 + 1;
        const model = new ScriptedModel(Array.from({ length: maxRepairs + 1 }, (_, index) => ({
          ...final(invalid(index)), usage: { inputTokens: 2, outputTokens: 3, totalTokens: 5 }
        })));
        const failure: unknown = await appFor(model, [], { maxTurns: 1 }).runJson("Count.", {
          ...toolStrategy, maxRepairs,
          output: {
            schema,
            parse(value) { parses++; return value; },
            ...(kind === "Standard Schema" ? { standardSchema: { "~standard": {
              version: 1 as const, vendor: "test",
              validate() { validations++; return { issues: [{ message: "count must be even", path: ["count"] }] }; }
            } } } : {})
          }
        }).then(() => undefined, (error: unknown) => error);
        expect(failure).toBeInstanceOf(OmegaStructuredOutputError);
        if (!(failure instanceof OmegaStructuredOutputError)) throw new Error("Expected structured failure metadata");
        expect(failure.kind).toBe("validation");
        expect(failure.errors).toEqual(expect.arrayContaining([expect.stringContaining("count")]));
        if (kind === "Standard Schema") expect(failure.errors).toEqual(["$.count: count must be even"]);
        expect(failure.json).toEqual({ count: invalid(maxRepairs) });
        expect(failure.repairs).toBe(maxRepairs);
        expect(failure.run.content).toBe(JSON.stringify(failure.json));
        expect(failure.run.messages).toContainEqual(expect.objectContaining({ role: "assistant", content: JSON.stringify(failure.json) }));
        expect(failure.run.toolResults).toHaveLength(maxRepairs);
        expect(failure.usage).toEqual({ inputTokens: 2 * (maxRepairs + 1), outputTokens: 3 * (maxRepairs + 1), totalTokens: 5 * (maxRepairs + 1) });
        expect(failure.run.usage).toEqual(failure.usage);
        expect(model.requests).toHaveLength(maxRepairs + 1);
        expect(validations).toBe(kind === "Standard Schema" ? maxRepairs + 1 : 0);
        expect(parses).toBe(0);
      });
    }
  }

  it("repairs Standard Schema issues as tool errors and transforms once per answer", async () => {
    let validations = 0;
    // BASE must resolve to even:98, not reject before the value assertion on an odd fallback.
    const model = new ScriptedModel([final(3), final(4)], { content: '{"count":98}' });
    const result = await appFor(model).runJson("Count.", {
      ...toolStrategy,
      output: {
        schema,
        standardSchema: {
          "~standard": {
            version: 1, vendor: "test",
            validate(value: unknown) {
              validations++;
              const count = (value as { count: number }).count;
              return count % 2 === 0 ? { value: `even:${count}` } : { issues: [{ message: "count must be even" }] };
            }
          }
        }
      }
    });
    expect(result.value).toBe("even:4");
    expect(result.json).toEqual({ count: 4 });
    expect(result.repairs).toBe(1);
    expect(validations).toBe(2);
    expect(result.run.toolResults[0]).toMatchObject({ ok: false, error: expect.stringContaining("count must be even") });
    expect(model.requests).toHaveLength(2);
  });

  it("isolates concurrent terminal values and leaves no registered synthetic tool", async () => {
    let arrivals = 0;
    let release: () => void = () => {};
    const both = new Promise<void>((resolve) => { release = resolve; });
    const model: ModelProvider = {
      id: "concurrent-structured-tool", supports: ["text"],
      async generate(request) {
        if (request.messages.some((message) => message.role === "tool")) return { content: '{"count":99}' };
        if (++arrivals === 2) release();
        await both;
        return final(request.messages.some((message) => message.content === "one") ? 1 : 2);
      }
    };
    const app = appFor(model);
    const results = await Promise.all([
      app.runJson("one", { ...toolStrategy, output: schema }),
      app.runJson("two", { ...toolStrategy, output: schema })
    ]);
    expect(results.map((result) => result.value)).toEqual([{ count: 1 }, { count: 2 }]);
    expect(arrivals).toBe(2);
    expect(app.tools.get("final_answer")).toBeUndefined();
  });

  it("keeps an explicit empty tool allowlist closed to other registered tools", async () => {
    const model = new ScriptedModel([final(6)]);
    const unrelated = counterTool(() => { throw new Error("unrelated tool ran"); });
    const app = appFor(model, [unrelated], {
      agents: [framework.agent({ name: "Closed", instructions: "Count.", model: model.id, tools: [], output: schema })]
    });
    expect((await app.runJson("Count.", toolStrategy)).value).toEqual({ count: 6 });
    expect(model.requests[0]?.tools.map((item) => item.name)).toEqual(["final_answer"]);
  });

  it("uses the call-level output schema and parser through a session", async () => {
    const override: JsonObject = { type: "object", properties: { label: { type: "string" } }, required: ["label"], additionalProperties: false };
    // BASE must resolve to fallback, not reject the label schema with the default count fallback.
    const model = new ScriptedModel([{ content: "", toolCalls: [{ id: "label", name: "final_answer", arguments: { label: "ready" } }] }], { content: '{"label":"fallback"}' });
    const result = await appFor(model).session().runJson("Label.", {
      ...toolStrategy, output: { schema: override, parse: (value) => (value as JsonObject).label }
    });
    expect(result.value).toBe("ready");
    expect(model.requests[0]?.tools[0]?.inputSchema).toEqual(override);
    expect(model.requests).toHaveLength(1);
  });
});
