import { describe, expect, it } from "vitest";
import * as framework from "./framework.js";
import type { OmegaAppOptions, OmegaAppStructuredRunOptions } from "./framework.js";
import type { JsonObject, ModelProvider, ModelRequest, ModelResponse, ModelStreamEvent, ToolCall, ToolDefinition } from "./types.js";

// Synthetic fixtures only: a scripted provider streams each turn's tool-call argument fragments.
type PartialValue = { readonly value: unknown; readonly complete: false };
const schema: JsonObject = {
  type: "object",
  properties: { name: { type: "string" }, count: { type: "integer", minimum: 0 }, tags: { type: "array", items: { type: "string" } } },
  required: ["name", "count"],
  additionalProperties: false
};

interface StreamedCall { readonly id: string; readonly name: string; readonly fragments: readonly string[]; readonly nameAt?: number }

/** Each turn streams its calls' argument fragments (name only on the first one), then the whole calls. */
class ToolDeltaModel implements ModelProvider {
  readonly id = "tool-delta-test";
  readonly supports = ["text"] as const;
  readonly requests: ModelRequest[] = [];
  constructor(
    private readonly turns: readonly (readonly StreamedCall[])[],
    private readonly afterFragment?: (turn: number, fragment: number) => void,
    private readonly interleave = false // Alternate fragments across the turn's calls by position.
  ) {}
  private response(turn: number): ModelResponse {
    const calls = this.turns[turn];
    if (calls === undefined) throw new Error("Unexpected extra model turn");
    const toolCalls: ToolCall[] = calls.map((call) => ({ id: call.id, name: call.name, arguments: JSON.parse(call.fragments.join("")) }));
    return { content: "", toolCalls };
  }
  async generate(request: ModelRequest): Promise<ModelResponse> {
    this.requests.push(request);
    return this.response(this.requests.length - 1);
  }
  async *stream(request: ModelRequest): AsyncIterable<ModelStreamEvent> {
    this.requests.push(request);
    const turn = this.requests.length - 1;
    const response = this.response(turn);
    const calls = this.turns[turn]!;
    const order: { readonly index: number; readonly position: number }[] = [];
    if (this.interleave) {
      const longest = Math.max(...calls.map((call) => call.fragments.length));
      for (let position = 0; position < longest; position++) {
        for (const [index, call] of calls.entries()) if (position < call.fragments.length) order.push({ index, position });
      }
    } else {
      for (const [index, call] of calls.entries()) for (const position of call.fragments.keys()) order.push({ index, position });
    }
    let fragment = 0;
    for (const { index, position } of order) {
      const call = calls[index]!;
      const argumentsDelta = call.fragments[position]!;
      yield { kind: "model.stream.tool_call_delta", toolCallDelta: position === (call.nameAt ?? 0) ? { index, id: call.id, name: call.name, argumentsDelta } : { index, argumentsDelta } };
      this.afterFragment?.(turn, fragment++);
    }
    for (const toolCall of response.toolCalls ?? []) yield { kind: "model.stream.tool_call", toolCall };
    yield { kind: "model.stream.completed", response };
  }
}

function appFor(
  model: ModelProvider,
  tools: readonly ToolDefinition[] = [],
  options: Partial<OmegaAppOptions> = {},
  agentOptions: Partial<Parameters<typeof framework.agent>[0]> = {}
) {
  return framework.createOmega({
    streaming: "auto",
    maxTurns: 6,
    providers: [model],
    tools,
    agents: [framework.agent({
      id: "reporter", name: "Reporter", instructions: "Report.", model: model.id,
      tools: tools.map((item) => item.name), output: schema, ...agentOptions
    })],
    ...options
  });
}

const lookupTool: ToolDefinition = {
  name: "lookup", description: "Look something up.", inputSchema: { type: "object" },
  annotations: { readOnly: true },
  execute() { return { found: true }; }
};

function toolPartials(partials: PartialValue[]): OmegaAppStructuredRunOptions & { strategy: "tool" } {
  return { strategy: "tool", output: schema, maxRepairs: 1, onStructuredPartial: (partial) => { partials.push(partial); } };
}
const values = (partials: readonly PartialValue[]) => partials.map((partial) => partial.value);
const finalCall = (id: string, fragments: readonly string[]): StreamedCall => ({ id, name: "final_answer", fragments });

describe("runJson tool strategy structured partials", () => {
  it("streams growing partial objects from the terminal tool's argument deltas, then returns the validated value", async () => {
    const partials: PartialValue[] = [];
    const counts = [0, 1, 1, 2, 2, 3];
    const model = new ToolDeltaModel([[finalCall("answer", ['{"name":"Ad', 'a"', ',"count":1', '2,', '"tags":["x"', ']}'])]], (_turn, index) => {
      expect(partials).toHaveLength(counts[index]!);
    });
    const result = await appFor(model).runJson("Report.", toolPartials(partials));
    expect(partials).toEqual([
      { value: { name: "Ada" }, complete: false },
      { value: { name: "Ada", count: 12 }, complete: false },
      { value: { name: "Ada", count: 12, tags: ["x"] }, complete: false }
    ]);
    expect(result.value).toEqual({ name: "Ada", count: 12, tags: ["x"] });
    expect(result.validation.passed).toBe(true);
    expect(result.repairs).toBe(0);
  });

  it("ignores ordinary tool argument deltas, including their later nameless fragments", async () => {
    const partials: PartialValue[] = [];
    const model = new ToolDeltaModel([
      [{ id: "look", name: "lookup", fragments: ['{"query":"a",', '"limit":3}'] }],
      [finalCall("answer", ['{"name":"B",', '"count":2}'])]
    ]);
    const result = await appFor(model, [lookupTool]).runJson("Report.", toolPartials(partials));
    expect(values(partials)).toEqual([{ name: "B" }, { name: "B", count: 2 }]);
    expect(result.value).toEqual({ name: "B", count: 2 });
    expect(result.run.toolResults).toEqual([expect.objectContaining({ name: "lookup", ok: true })]);
  });

  it("keeps argument fragments that arrive before the terminal tool's name", async () => {
    const partials: PartialValue[] = [];
    const model = new ToolDeltaModel([[{ ...finalCall("answer", ['{"tags":', '["a","b"],', '"name":"F",', '"count":1}']), nameAt: 1 }]]);
    const result = await appFor(model).runJson("Report.", toolPartials(partials));
    expect(values(partials)).toEqual([{ tags: ["a", "b"] }, { tags: ["a", "b"], name: "F" }, { tags: ["a", "b"], name: "F", count: 1 }]);
    expect(result.value).toEqual({ tags: ["a", "b"], name: "F", count: 1 });
  });

  it("never lets partials bypass final validation: an invalid terminal call is repaired and partials restart", async () => {
    const partials: PartialValue[] = [];
    const model = new ToolDeltaModel([
      [finalCall("bad", ['{"name":"C",', '"count":-1}'])],
      [finalCall("good", ['{"name":"C",', '"count":4}'])]
    ]);
    const result = await appFor(model).runJson("Report.", toolPartials(partials));
    expect(values(partials)).toEqual([{ name: "C" }, { name: "C", count: -1 }, { name: "C" }, { name: "C", count: 4 }]);
    expect(result.value).toEqual({ name: "C", count: 4 });
    expect(result.repairs).toBe(1);
    expect(result.run.toolResults).toEqual([expect.objectContaining({ name: "final_answer", ok: false })]);
  });

  it("sends no partials when the provider does not stream, and no longer throws the old TypeError", async () => {
    const partials: PartialValue[] = [];
    const model = new ToolDeltaModel([[finalCall("answer", ['{"name":"D",', '"count":5}'])]]);
    const plain: ModelProvider = { id: model.id, supports: model.supports, generate: (request) => model.generate(request) };
    const result = await appFor(plain).runJson("Report.", toolPartials(partials));
    expect(result.value).toEqual({ name: "D", count: 5 });
    expect(partials).toEqual([]);
  });

  it("sends no partials with streaming: \"off\" even from a streaming provider", async () => {
    const partials: PartialValue[] = [];
    const model = new ToolDeltaModel([[finalCall("answer", ['{"name":"E",', '"count":6}'])]]);
    const result = await appFor(model, [], { streaming: "off" }).runJson("Report.", toolPartials(partials));
    expect(result.value).toEqual({ name: "E", count: 6 });
    expect(partials).toEqual([]);
  });

  it("follows only the final_answer call when its fragments alternate with an ordinary tool's in one turn", async () => {
    const partials: PartialValue[] = [];
    const model = new ToolDeltaModel([[
      { id: "look", name: "lookup", fragments: ['{"name":"L",', '"count":9,', '"tags":["l"]}'] },
      finalCall("answer", ['{"name":"G",', '"count":7', ',"tags":["g"]}'])
    ]], undefined, true);
    // A mixed terminal turn still rejects; the snapshots it streamed come only from final_answer, in order.
    await expect(appFor(model, [lookupTool]).runJson("Report.", toolPartials(partials))).rejects.toThrow(/final_answer.*only tool call/i);
    expect(values(partials)).toEqual([{ name: "G" }, { name: "G", count: 7 }, { name: "G", count: 7, tags: ["g"] }]);
  });

  it("follows only the first final_answer call when a turn streams two", async () => {
    const partials: PartialValue[] = [];
    const model = new ToolDeltaModel([[
      finalCall("first", ['{"name":"H",', '"count":1}']),
      finalCall("second", ['{"name":"I",', '"count":2}'])
    ]], undefined, true);
    // Duplicate terminal calls reject; the second call must not interleave its snapshots into the first's.
    await expect(appFor(model).runJson("Report.", toolPartials(partials))).rejects.toThrow(/final_answer.*only tool call/i);
    expect(values(partials)).toEqual([{ name: "H" }, { name: "H", count: 1 }]);
  });

  it("sends no partials when an output-stage guardrail holds the stream", async () => {
    const partials: PartialValue[] = [];
    let checked = 0;
    const model = new ToolDeltaModel([[finalCall("answer", ['{"name":"J",', '"count":3}'])]]);
    const result = await appFor(model, [], {}, {
      guardrails: [{ id: "output-pass", description: "Always passes.", severity: "block", stages: ["output"], check: () => { checked++; return { action: "pass" }; } }]
    }).runJson("Report.", toolPartials(partials));
    expect(result.value).toEqual({ name: "J", count: 3 });
    expect(checked).toBeGreaterThan(0);
    expect(partials).toEqual([]);
  });
});
