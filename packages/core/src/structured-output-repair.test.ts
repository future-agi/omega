import { describe, expect, it } from "vitest";
import {
  agent,
  createOmega,
  jsonObjectOutput,
  OmegaStructuredOutputError,
  type ModelProvider,
  type ModelRequest,
  type ModelResponse
} from "./index.js";

/** Answers each call with the next scripted reply and records every request it was sent. */
class ScriptedModel implements ModelProvider {
  readonly supports = ["text"] as const;
  readonly requests: ModelRequest[] = [];

  constructor(readonly id: string, private readonly replies: readonly string[]) {}

  async generate(request: ModelRequest): Promise<ModelResponse> {
    this.requests.push(request);
    const reply = this.replies[this.requests.length - 1];
    if (reply === undefined) throw new Error(`ScriptedModel ${this.id} has no reply #${this.requests.length}`);
    return { content: reply };
  }
}

const category = jsonObjectOutput({ category: { type: "string", enum: ["billing", "bug", "other"] } });

function triageApp(model: ScriptedModel) {
  return createOmega({
    providers: [model],
    agents: [agent({ name: "Triage", instructions: "Classify the ticket.", model: model.id, tools: [], output: category })]
  });
}

function lastUserText(request: ModelRequest): string {
  const user = [...request.messages].reverse().find((message) => message.role === "user");
  return typeof user?.content === "string" ? user.content : JSON.stringify(user?.content);
}

describe("runJson repair turn", () => {
  it("feeds the validation errors back once and returns the repaired value", async () => {
    const model = new ScriptedModel("scripted-repair", ['{"category":"feature"}', '{"category":"bug"}']);
    const result = await triageApp(model).runJson("The export button does nothing.");

    expect(result.value).toEqual({ category: "bug" });
    expect(result.repairs).toBe(1);
    expect(model.requests).toHaveLength(2);
    const repair = model.requests[1]!;
    expect(lastUserText(repair)).toContain('$.category must be one of ["billing","bug","other"]');
    // The repair continues the same conversation: the original request and the rejected reply are in it.
    const texts = repair.messages.map((message) => `${message.role}:${String(message.content)}`);
    expect(texts).toContain("user:The export button does nothing.");
    expect(texts).toContain('assistant:{"category":"feature"}');
    expect(repair.messages.filter((message) => message.role === "system")).toHaveLength(1);
  });

  it("repairs a reply that is not JSON at all", async () => {
    const model = new ScriptedModel("scripted-prose", ["It is a bug, I think.", '{"category":"bug"}']);
    const result = await triageApp(model).runJson("The export button does nothing.");

    expect(result.value).toEqual({ category: "bug" });
    expect(model.requests).toHaveLength(2);
    expect(lastUserText(model.requests[1]!)).toContain("Structured output expected JSON, but parsing failed");
  });

  it("makes exactly one repair turn by default, then throws the last reply's errors", async () => {
    const model = new ScriptedModel("scripted-twice", ['{"category":"feature"}', '{"category":"question"}']);
    const error = await triageApp(model).runJson("The export button does nothing.").catch((caught: unknown) => caught);

    expect(model.requests).toHaveLength(2);
    expect(error).toBeInstanceOf(OmegaStructuredOutputError);
    const failure = error as OmegaStructuredOutputError;
    expect(failure.message).toBe('Structured output failed validation: $.category must be one of ["billing","bug","other"]');
    expect(failure.repairs).toBe(1);
    expect(failure.errors).toEqual(['$.category must be one of ["billing","bug","other"]']);
    expect(failure.run.content).toBe('{"category":"question"}');
  });

  it("maxRepairs: 0 keeps the single-run behaviour, and maxRepairs: 2 allows two repair turns", async () => {
    const once = new ScriptedModel("scripted-zero", ['{"category":"feature"}', '{"category":"bug"}']);
    await expect(triageApp(once).runJson("Ticket.", { maxRepairs: 0 })).rejects.toThrow("Structured output failed validation:");
    expect(once.requests).toHaveLength(1);

    const twice = new ScriptedModel("scripted-two", ['{"category":"feature"}', "not json", '{"category":"other"}']);
    const result = await triageApp(twice).runJson("triage", "Ticket.", { maxRepairs: 2 });
    expect(result.value).toEqual({ category: "other" });
    expect(result.repairs).toBe(2);
    expect(twice.requests).toHaveLength(3);
  });

  it("does not repair when the run ends without text or when parse throws", async () => {
    const parseThrows = new ScriptedModel("scripted-parse", ['{"category":"other"}', '{"category":"bug"}']);
    const app = createOmega({
      providers: [parseThrows],
      agents: [agent({ name: "Triage", instructions: "Classify.", model: parseThrows.id, tools: [] })]
    });
    const output = jsonObjectOutput(
      { category: { type: "string", enum: ["billing", "bug", "other"] } },
      { parse: () => { throw new Error("Route 'other' tickets by hand."); } }
    );
    await expect(app.runJson("Ticket.", { output })).rejects.toThrow("Route 'other' tickets by hand.");
    expect(parseThrows.requests).toHaveLength(1);
  });

  it("refuses a maxRepairs that is not a non-negative integer", async () => {
    const model = new ScriptedModel("scripted-range", ['{"category":"bug"}']);
    await expect(triageApp(model).runJson("Ticket.", { maxRepairs: -1 })).rejects.toThrow(RangeError);
    await expect(triageApp(model).runJson("Ticket.", { maxRepairs: 1.5 })).rejects.toThrow(RangeError);
    expect(model.requests).toHaveLength(0);
  });

  it("returns repairs: 0 when the first reply is valid", async () => {
    const model = new ScriptedModel("scripted-ok", ['{"category":"billing"}']);
    const result = await triageApp(model).runJson("I was charged twice.");
    expect(result.repairs).toBe(0);
    expect(model.requests).toHaveLength(1);
  });
});

/** Like ScriptedModel, and reports `usage` with each reply. */
class MeteredModel extends ScriptedModel {
  override async generate(request: ModelRequest): Promise<ModelResponse> {
    const response = await super.generate(request);
    return { ...response, usage: { inputTokens: 100, outputTokens: 10, totalTokens: 110, costUsd: 0.002 } };
  }
}

describe("what the repair run carries", () => {
  it("keeps a system message from the caller's history, and drops only the run's own system prompt", async () => {
    const model = new ScriptedModel("scripted-history", ['{"category":"feature"}', '{"category":"bug"}']);
    const history = [
      { role: "system" as const, content: "The customer is on the enterprise plan." },
      { role: "user" as const, content: "Earlier: the invoice was wrong." },
      { role: "assistant" as const, content: "Noted." }
    ];
    await triageApp(model).runJson("The export button does nothing.", { history });

    const roles = (request: ModelRequest) => request.messages.map((message) => `${message.role}:${String(message.content)}`);
    const first = roles(model.requests[0]!);
    const repair = roles(model.requests[1]!);
    expect(repair.filter((text) => text.startsWith("system:"))).toHaveLength(2);
    expect(repair.slice(0, first.length)).toEqual(first);
    expect(repair).toContain("system:The customer is on the enterprise plan.");
  });

  it("tags the repair run's metadata as a repair, and keeps the call's own metadata", async () => {
    const model = new ScriptedModel("scripted-metadata", ['{"category":"feature"}', '{"category":"bug"}']);
    await triageApp(model).runJson("Ticket.", { metadata: { tenant: "acme", omega: { channel: "email" } } });

    expect(model.requests[0]!.metadata).toEqual({ tenant: "acme", omega: { channel: "email" } });
    expect(model.requests[1]!.metadata).toEqual({ tenant: "acme", omega: { channel: "email", structuredOutputRepair: 1 } });
  });

  it("sums the usage of every run, the refused ones included, on the result and on the error", async () => {
    const repaired = new MeteredModel("metered-repair", ['{"category":"feature"}', '{"category":"bug"}']);
    const result = await triageApp(repaired).runJson("Ticket.");
    expect(result.run.usage).toMatchObject({ inputTokens: 100, outputTokens: 10 });
    expect(result.usage).toEqual({ inputTokens: 200, outputTokens: 20, totalTokens: 220, costUsd: 0.004 });

    const refused = new MeteredModel("metered-refused", ['{"category":"feature"}', '{"category":"question"}']);
    const error = await triageApp(refused).runJson("Ticket.").catch((caught: unknown) => caught as OmegaStructuredOutputError);
    expect(error.usage).toEqual({ inputTokens: 200, outputTokens: 20, totalTokens: 220, costUsd: 0.004 });

    const unmetered = new ScriptedModel("unmetered", ['{"category":"bug"}']);
    expect((await triageApp(unmetered).runJson("Ticket.")).usage).toBeUndefined();
  });

  it("does not store the repair turn's user message in automatic memory", async () => {
    const model = new ScriptedModel("scripted-memory", ['{"category":"feature"}', '{"category":"bug"}']);
    const app = createOmega({
      providers: [model],
      agents: [agent({ name: "Triage", instructions: "Classify the ticket.", model: model.id, tools: [], output: category, memory: "session" })]
    });
    const result = await app.runJson("The export button does nothing.", { sessionId: "ticket-7" });

    expect(result.repairs).toBe(1);
    const written = result.run.memoriesWritten.map((record) => String(record.content));
    expect(written).toEqual(['{"category":"bug"}']);
  });
});
