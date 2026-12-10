/**
 * `maxModelCalls` and `toolCallLimits` bound a whole `runJson` call: the first run and every repair run share one set
 * of counts, and no repair turn starts once `maxModelCalls` is spent. Scripted providers, no network.
 */
import { describe, expect, it } from "vitest";
import { OmegaStructuredOutputError, agent, createOmega, defineTool, jsonObjectOutput } from "./index.js";
import type { JsonObject, ModelProvider, ModelRequest, ModelResponse } from "./index.js";

const BAD = '{"category":"feature"}';
const GOOD = '{"category":"bug"}';

function counting(reply: (request: ModelRequest, n: number) => ModelResponse | string): ModelProvider & { requests: number } {
  const provider = {
    id: "triage-model",
    supports: ["text" as const],
    requests: 0,
    async generate(request: ModelRequest): Promise<ModelResponse> {
      const out = reply(request, provider.requests++);
      return typeof out === "string" ? { content: out } : out;
    }
  };
  return provider;
}
const scriptedReplies = (replies: readonly string[]) => counting((_request, n) => replies[Math.min(n, replies.length - 1)]!);

const triage = (extra: { tools?: string[] } = {}) => agent({
  name: "Triage",
  instructions: "Classify the ticket.",
  model: "triage-model",
  tools: extra.tools ?? [],
  output: jsonObjectOutput({ category: { type: "string", enum: ["billing", "bug", "other"] } })
});

describe("maxModelCalls and toolCallLimits bound a whole runJson call", () => {
  it("maxModelCalls: 1 makes no repair turn: the first invalid reply throws OmegaStructuredOutputError after one request", async () => {
    const model = scriptedReplies([BAD, GOOD]);
    const app = createOmega({ providers: [model], agents: [triage()], maxModelCalls: 1 });
    const error = await app.runJson("The export button does nothing.").catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(OmegaStructuredOutputError);
    expect(error).toMatchObject({ kind: "validation", repairs: 0 });
    expect(model.requests).toBe(1);
  });

  it("includeRaw with maxModelCalls: 1 returns the first reply's parsingError without a repair request", async () => {
    const model = scriptedReplies([BAD, GOOD]);
    const app = createOmega({ providers: [model], agents: [triage()], maxModelCalls: 1 });
    const result = await app.runJson("The export button does nothing.", { includeRaw: true });
    expect(result.parsed).toBeNull();
    expect(result.parsingError).toBeInstanceOf(OmegaStructuredOutputError);
    expect(model.requests).toBe(1);
  });

  it("onModelCallLimit: 'finish' with maxModelCalls: 1 does not repair either", async () => {
    const model = scriptedReplies([BAD, GOOD]);
    const app = createOmega({ providers: [model], agents: [triage()], maxModelCalls: 1, onModelCallLimit: "finish" });
    const error = await app.runJson("The export button does nothing.").catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(OmegaStructuredOutputError);
    expect(model.requests).toBe(1);
  });

  it("maxModelCalls: 2 with maxRepairs: 2 bounds the whole call to 2 requests", async () => {
    const model = scriptedReplies(["not json"]);
    const app = createOmega({ providers: [model], agents: [triage()], maxModelCalls: 2 });
    const error = await app.runJson("The export button does nothing.", { maxRepairs: 2 }).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(OmegaStructuredOutputError);
    expect(error).toMatchObject({ kind: "parse", repairs: 1 });
    expect(model.requests).toBe(2);
  });

  it("toolCallLimits counts across repair turns", async () => {
    const ran: JsonObject[] = [];
    const lookup = defineTool({
      name: "lookup_order",
      description: "Look up an order.",
      inputSchema: { type: "object", properties: { orderId: { type: "string" } }, required: ["orderId"], additionalProperties: false },
      async execute(input: JsonObject) { ran.push(input); return { status: "shipped" }; }
    });
    let runs = 0;
    const model = counting((request) => {
      const last = request.messages[request.messages.length - 1];
      if (last?.role === "user") {
        runs += 1;
        return { content: "", toolCalls: [{ id: `call-${runs}`, name: "lookup_order", arguments: { orderId: "A-1" } }] };
      }
      return runs === 1 ? BAD : GOOD;
    });
    const app = createOmega({ providers: [model], tools: [lookup], agents: [triage({ tools: ["lookup_order"] })], toolCallLimits: { lookup_order: 1 } });
    await expect(app.runJson("Where is order A-1?")).rejects.toMatchObject({ code: "OMEGA_TOOL_CALL_LIMIT", toolName: "lookup_order", limit: 1, attempted: 2 });
    expect(ran).toHaveLength(1);
  });

  it("the error says maxModelCalls stopped the repair: message and repairStoppedBy name the limit", async () => {
    const model = scriptedReplies([BAD, GOOD]);
    const app = createOmega({ providers: [model], agents: [triage()], maxModelCalls: 1 });
    const error = await app.runJson("The export button does nothing.").catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(OmegaStructuredOutputError);
    expect((error as OmegaStructuredOutputError).message).toContain("no repair turn made: maxModelCalls (1) spent");
    expect((error as OmegaStructuredOutputError).repairStoppedBy).toBe("maxModelCalls (1) spent");
    expect(model.requests).toBe(1);
  });

  it("includeRaw: the envelope's parsingError names the limit too", async () => {
    const app = createOmega({ providers: [scriptedReplies([BAD, GOOD])], agents: [triage()], maxModelCalls: 1 });
    const result = await app.runJson("x", { includeRaw: true });
    expect(result.parsingError?.message).toContain("no repair turn made: maxModelCalls (1) spent");
  });

  describe("guards that hold before and after", () => {
    it("without a spent budget the error carries no repair-stopped note: maxRepairs 0", async () => {
      const app = createOmega({ providers: [scriptedReplies([BAD])], agents: [triage()], maxModelCalls: 5 });
      const error = await app.runJson("x", { maxRepairs: 0 }).catch((caught: unknown) => caught) as OmegaStructuredOutputError;
      expect(error.message).not.toContain("no repair turn made");
      expect(error.repairStoppedBy).toBeUndefined();
    });

    it("maxModelCalls: 2 with one invalid then one valid reply resolves with repairs 1 after 2 requests", async () => {
      const model = scriptedReplies([BAD, GOOD]);
      const result = await createOmega({ providers: [model], agents: [triage()], maxModelCalls: 2 }).runJson("x");
      expect(result.value).toEqual({ category: "bug" });
      expect(result.repairs).toBe(1);
      expect(model.requests).toBe(2);
    });

    it("two sequential runJson calls each get the full budget: the counts are per call, not per app", async () => {
      const model = scriptedReplies([GOOD]);
      const app = createOmega({ providers: [model], agents: [triage()], maxModelCalls: 1 });
      await app.runJson("one");
      await app.runJson("two");
      expect(model.requests).toBe(2);
    });
  });
});
