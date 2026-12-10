import { describe, expect, expectTypeOf, it } from "vitest";
import { agent, createOmega, jsonObjectOutput, type OmegaStructuredRawRunResult } from "./framework.js";
import { OmegaGuardrailBlockedError } from "./guardrails.js";
import { OmegaStructuredOutputError } from "./structured-output-repair.js";
import { scriptedModel } from "./testing/scripted-model.js";
import type { ModelProvider, ModelResponse, RunOutput } from "./types.js";

const output = jsonObjectOutput({ n: "number" });
const rawOptions = { strategy: "tool", includeRaw: true } as const;
const final = (n: number | string): ModelResponse => ({
  content: "Terminal answer prose, not JSON.",
  toolCalls: [{ id: `answer-${n}`, name: "final_answer", arguments: { n } }],
  usage: { inputTokens: 2, outputTokens: 3, totalTokens: 5 }
});

function appFor(model: ModelProvider, guardrails?: Parameters<typeof agent>[0]["guardrails"]) {
  return createOmega({
    streaming: "off", providers: [model],
    agents: [agent({ id: "a", name: "a", instructions: "Answer.", model: model.id, tools: [], output, ...(guardrails ? { guardrails } : {}) })]
  });
}

describe("runJson tool strategy includeRaw", () => {
  it("returns the final run and transformed parsed value in the native envelope shape", async () => {
    const model = scriptedModel({ turns: [final(7)] });
    let parses = 0;
    const app = appFor(model);
    const result = await app.runJson("answer", {
      ...rawOptions, output: jsonObjectOutput({ n: "number" }, { parse: (value) => { parses++; return (value as { n: number }).n * 2; } })
    });
    expectTypeOf(result).toEqualTypeOf<OmegaStructuredRawRunResult<number>>();
    expectTypeOf(result.raw).toEqualTypeOf<RunOutput>();
    expect(Object.keys(result).sort()).toEqual(["parsed", "parsingError", "raw"]);
    expect(result).toMatchObject({ raw: { agentId: "a", content: '{"n":7}', usage: final(7).usage }, parsed: 14, parsingError: null });
    expect(result.raw.messages.at(-1)).toMatchObject({ role: "assistant", content: '{"n":7}' });
    expect(result.raw.toolResults).toEqual([]);
    expect(parses).toBe(1);
    expect(model.calls).toBe(1);
    expect(app.tools.get("final_answer")).toBeUndefined();
  });

  it("returns the repaired terminal run with accumulated usage and one Standard Schema transform per attempt", async () => {
    const model = scriptedModel({ turns: [final(3), final(4)] });
    let validations = 0;
    const result = await appFor(model).session({ id: "raw-tool", agentId: "a" }).runJson("answer", {
      ...rawOptions, maxRepairs: 1,
      output: { ...output, standardSchema: { "~standard": {
        version: 1, vendor: "test", validate(value: unknown) {
          validations++;
          const n = (value as { n: number }).n;
          return n % 2 === 0 ? { value: `even:${n}` } : { issues: [{ message: "must be even", path: ["n"] }] };
        }
      } } }
    });
    expect(result).toMatchObject({ raw: { sessionId: "raw-tool", content: '{"n":4}', usage: { inputTokens: 4, outputTokens: 6, totalTokens: 10 } }, parsed: "even:4", parsingError: null });
    expect(result.raw.toolResults).toEqual([expect.objectContaining({ name: "final_answer", ok: false, error: expect.stringContaining("must be even") })]);
    expect(model.requests[1]?.messages).toContainEqual(expect.objectContaining({ role: "tool", toolCallId: "answer-3" }));
    expect(validations).toBe(2);
    expect(model.calls).toBe(2);
  });

  for (const kind of ["JSON Schema", "Standard Schema", "malformed arguments"] as const) {
    it.each([0, 2])(`envelopes exhausted ${kind} failures with maxRepairs %s`, async (maxRepairs) => {
      const model = scriptedModel({ turns: Array.from({ length: maxRepairs + 1 }, (_, index) => {
        const response = final(kind === "JSON Schema" ? `bad-${index}` : index);
        return kind === "malformed arguments" ? { ...response, toolCalls: response.toolCalls!.map((call) => ({ ...call, argumentsError: "Malformed JSON arguments" })) } : response;
      }) });
      const result = await appFor(model).runJson("a", "answer", {
        ...rawOptions, maxRepairs,
        output: kind === "Standard Schema" ? { ...output, standardSchema: { "~standard": {
          version: 1, vendor: "test", validate: () => ({ issues: [{ message: "rejected", path: ["n"] }] })
        } } } : output
      });
      expect(result.parsed).toBeNull();
      expect(result.parsingError).toBeInstanceOf(OmegaStructuredOutputError);
      expect(result.parsingError).toMatchObject({ kind: "validation", repairs: maxRepairs, json: { n: kind === "JSON Schema" ? `bad-${maxRepairs}` : maxRepairs } });
      expect(result.parsingError?.errors.join(";")).toContain(kind === "JSON Schema" ? "$.n must be number" : kind === "Standard Schema" ? "$.n: rejected" : "Malformed JSON arguments");
      expect(result.raw).toBe(result.parsingError?.run);
      expect(result.raw.content).toBe(JSON.stringify(result.parsingError?.json));
      expect(result.raw.toolResults).toHaveLength(maxRepairs);
      expect(result.parsingError?.usage).toEqual({ inputTokens: 2 * (maxRepairs + 1), outputTokens: 3 * (maxRepairs + 1), totalTokens: 5 * (maxRepairs + 1) });
      expect(result.raw.usage).toEqual(result.parsingError?.usage);
      expect(model.calls).toBe(maxRepairs + 1);
    });
  }

  it("envelopes a final JSON parse failure rather than throwing it", async () => {
    const model = scriptedModel({ turns: [final(1)] });
    const app = appFor(model, [{ id: "redact", description: "Replace output", stages: ["output"], check: () => ({ action: "redact", text: "redacted answer", reason: "fixture" }) }]);
    const result = await app.runJson("answer", { ...rawOptions, maxRepairs: 0 });
    expect(result).toMatchObject({ raw: { content: "redacted answer" }, parsed: null, parsingError: { kind: "parse", repairs: 0 } });
    expect(result.raw).toBe(result.parsingError?.run);
    expect(model.calls).toBe(1);
  });

  it("keeps terminal repair accounting when a refused empty reply still throws", async () => {
    const model = scriptedModel({ turns: [final("bad"), {
      content: "", decline: { kind: "content_blocked", providerReason: "content_filter" },
      usage: { inputTokens: 4, outputTokens: 1, totalTokens: 5 }
    }] });
    const pending = appFor(model).runJson("answer", { ...rawOptions, maxRepairs: 1 });
    await expect(pending).rejects.toMatchObject({ kind: "empty", repairs: 1,
      usage: { inputTokens: 6, outputTokens: 4, totalTokens: 10 } });
    expect(model.calls).toBe(2);
  });

  it("still throws provider errors after a failed terminal attempt", async () => {
    const failure = new Error("provider failed");
    const model = scriptedModel({ turns: [final("bad"), failure] });
    await expect(appFor(model).runJson("answer", rawOptions)).rejects.toBe(failure);
    expect(model.calls).toBe(2);
  });

  it("still throws custom parser errors, including structured errors", async () => {
    const model = scriptedModel({ turns: ['{"n":0}', final(1)] });
    const app = appFor(model);
    const run = await app.run("original");
    const failure = new OmegaStructuredOutputError({ message: "custom failure", kind: "validation", errors: ["custom issue"], run });
    const pending = app.runJson("answer", { ...rawOptions, output: jsonObjectOutput({ n: "number" }, { parse: () => { throw failure; } }) });
    await expect(pending).rejects.toBe(failure);
    expect(model.calls).toBe(2);
  });

  it("still throws cancellation without dispatch", async () => {
    const model = scriptedModel({ turns: [final(1)] });
    const failure = new Error("cancelled");
    const controller = new AbortController();
    controller.abort(failure);
    await expect(appFor(model).runJson("answer", { ...rawOptions, signal: controller.signal })).rejects.toBe(failure);
    expect(model.calls).toBe(0);
  });

  it("still throws output guardrail blocks", async () => {
    const model = scriptedModel({ turns: [final(1)] });
    const app = appFor(model, [{ id: "block", description: "Block output", severity: "block", stages: ["output"], check: () => ({ action: "block", reason: "fixture" }) }]);
    await expect(app.runJson("answer", rawOptions)).rejects.toBeInstanceOf(OmegaGuardrailBlockedError);
    expect(model.calls).toBe(1);
  });

  it("still rejects a missing terminal call instead of enveloping it", async () => {
    const model = scriptedModel({ turns: ['{"n":1}'] });
    await expect(appFor(model).runJson("answer", rawOptions)).rejects.toThrow(/requires a final_answer call/);
    expect(model.calls).toBe(1);
  });

  it("rejects an ordinary tool early-stop parse failure without a terminal call", async () => {
    const model = scriptedModel({ turns: [{ toolCalls: [{ id: "lookup", name: "lookup", arguments: {} }] }] });
    let executions = 0;
    const app = createOmega({
      streaming: "off", providers: [model],
      tools: [{ name: "lookup", description: "Read a value.", inputSchema: { type: "object" },
        execute() { executions++; return "not JSON"; } }],
      agents: [agent({ id: "a", name: "a", instructions: "Answer.", model: model.id,
        tools: ["lookup"], output, toolUseBehavior: "stop_on_first_tool" })]
    });
    await expect(app.runJson("answer", { ...rawOptions, maxRepairs: 0 })).rejects.toThrow(/requires a final_answer call/);
    expect(model.calls).toBe(1);
    expect(executions).toBe(1);
  });

  it("accepts partial callbacks with includeRaw enabled; streaming: \"off\" sends none", async () => {
    const model = scriptedModel({ turns: [final(1)] });
    let partials = 0;
    const result = await appFor(model).runJson("answer", { ...rawOptions, onStructuredPartial: () => { partials++; } });
    expect(result).toMatchObject({ raw: { content: '{"n":1}' }, parsed: { n: 1 }, parsingError: null });
    expect(partials).toBe(0);
    expect(model.calls).toBe(1);
  });

  it("keeps explicit native includeRaw unchanged", async () => {
    const model = scriptedModel({ turns: ['{"n":2}', '{"n":"bad"}'] });
    const app = appFor(model);
    expect(await app.runJson("answer", { strategy: "native", includeRaw: true })).toMatchObject({ raw: { content: '{"n":2}' }, parsed: { n: 2 }, parsingError: null });
    const failure = await app.runJson("answer", { strategy: "native", includeRaw: true, maxRepairs: 0 });
    expect(failure).toMatchObject({ parsed: null, parsingError: { kind: "validation", repairs: 0 } });
    expect(failure.raw).toBe(failure.parsingError?.run);
    expect(model.calls).toBe(2);
  });

  it.each([undefined, false])("keeps non-envelope behavior with includeRaw %s", async (includeRaw) => {
    const model = scriptedModel({ turns: [final(2), final("bad")] });
    const app = appFor(model);
    const options = { strategy: "tool" as const, ...(includeRaw === undefined ? {} : { includeRaw }), maxRepairs: 0 };
    const success = await app.runJson("answer", options);
    expect(success).toMatchObject({ value: { n: 2 }, repairs: 0 });
    expect(success).not.toHaveProperty("raw");
    await expect(app.runJson("answer", options)).rejects.toBeInstanceOf(OmegaStructuredOutputError);
    expect(model.calls).toBe(2);
  });
});
