import { describe, expect, expectTypeOf, it } from "vitest";
import {
  agent,
  createOmega,
  jsonObjectOutput,
  type OmegaAppStructuredRunOptions,
  type OmegaStructuredRawRunResult,
  type OmegaStructuredRunResult
} from "./framework.js";
import { OmegaGuardrailBlockedError } from "./guardrails.js";
import { OmegaStructuredOutputError } from "./structured-output-repair.js";
import { scriptedModel } from "./testing/scripted-model.js";
import type { JsonValue, ModelProvider, RunOutput } from "./types.js";

const output = jsonObjectOutput({ n: "number" });
const doubled = jsonObjectOutput({ n: "number" }, { parse: (value) => (value as { n: number }).n * 2 });

function appFor(model: ModelProvider) {
  return createOmega({
    providers: [model],
    agents: [agent({ id: "a", name: "a", instructions: "Answer in JSON.", model: model.id, tools: [], output })],
    defaultAgent: "a"
  });
}

class RawOptions {
  get includeRaw(): true { return true; }
}

const sessionEntries = ["unbound", "bound", "explicit-agent"] as const;

describe("runJson includeRaw", () => {
  it("returns raw and the transformed parsed value with no parsingError on success", async () => {
    const model = scriptedModel({ turns: ['{"n":21}'] });
    const result = await appFor(model).runJson("answer", { output: doubled, includeRaw: true });
    expectTypeOf(result).toEqualTypeOf<OmegaStructuredRawRunResult<number>>();
    expectTypeOf(result.raw).toEqualTypeOf<RunOutput>();
    expect(result).toMatchObject({ raw: { content: '{"n":21}' }, parsed: 42, parsingError: null });
    expect(Object.keys(result).sort()).toEqual(["parsed", "parsingError", "raw"]);
    expect(model.calls).toBe(1);
  });

  it("recognizes includeRaw as the sole option with an agent-declared schema", async () => {
    const model = scriptedModel({ turns: ['{"n":7}'] });
    const pending = appFor(model).runJson("answer", { includeRaw: true });
    await expect(pending).resolves.toMatchObject({ raw: { agentId: "a", content: '{"n":7}' }, parsed: { n: 7 }, parsingError: null });
    expect(model.requests[0]?.messages.at(-1)?.content).toBe("answer");
  });

  it("supports an explicit agent id and an explicit output type", async () => {
    const model = scriptedModel({ turns: ['{"n":4}'] });
    const result = await appFor(model).runJson<{ n: number }>("a", "answer", { includeRaw: true });
    expectTypeOf(result.parsed).toEqualTypeOf<{ n: number } | null>();
    expect(result.parsed).toEqual({ n: 4 });
    expect(result.raw.agentId).toBe("a");
  });

  it("returns the repaired run and parsed value when a repair succeeds", async () => {
    const model = scriptedModel({ turns: ['{"n":"bad"}', '{"n":8}'] });
    const result = await appFor(model).runJson("answer", { includeRaw: true, maxRepairs: 1 });
    expect(result).toMatchObject({ raw: { content: '{"n":8}' }, parsed: { n: 8 }, parsingError: null });
    expect(model.calls).toBe(2);
    expect(JSON.stringify(model.requests[1]?.messages.at(-1)?.content)).toContain("$.n");
  });

  it("returns the last schema failure and its identical raw run after exhausted repairs", async () => {
    const model = scriptedModel({ turns: [
      { content: '{"n":"first"}', usage: { inputTokens: 2, outputTokens: 1 } },
      { content: '{"n":"last"}', usage: { inputTokens: 3, outputTokens: 1 } }
    ] });
    const pending = appFor(model).runJson("answer", { includeRaw: true, maxRepairs: 1 });
    await expect(pending).resolves.toMatchObject({ parsed: null, parsingError: { kind: "validation", repairs: 1 } });
    const result = await pending;
    expect(result.parsingError).toBeInstanceOf(OmegaStructuredOutputError);
    expect(result.parsingError?.errors).toEqual(["$.n must be number, received string"]);
    expect(result.parsingError?.json).toEqual({ n: "last" });
    expect(result.parsingError?.usage).toMatchObject({ inputTokens: 5, outputTokens: 2 });
    expect(result.raw).toBe(result.parsingError?.run);
    expect(result.raw.content).toBe('{"n":"last"}');
    expect(model.calls).toBe(2);
  });

  it("returns parse errors after exactly the configured repair budget", async () => {
    const model = scriptedModel({ turns: ["not json", "still not json", "last invalid reply"] });
    const pending = appFor(model).runJson("answer", { includeRaw: true, maxRepairs: 2 });
    await expect(pending).resolves.toMatchObject({ parsed: null, parsingError: { kind: "parse", repairs: 2 } });
    const result = await pending;
    expect(result.parsingError?.errors.length).toBeGreaterThan(0);
    expect(result.raw).toBe(result.parsingError?.run);
    expect(result.raw.content).toBe("last invalid reply");
    expect(model.calls).toBe(3);
  });

  it("returns a schema failure without repairing when maxRepairs is zero", async () => {
    const model = scriptedModel({ turns: ['{"n":"bad"}'] });
    await expect(appFor(model).runJson("a", "answer", { includeRaw: true, maxRepairs: 0 }))
      .resolves.toMatchObject({ parsed: null, parsingError: { kind: "validation", repairs: 0 } });
    expect(model.calls).toBe(1);
  });

  it("forwards includeRaw through an unbound session and retains its identity", async () => {
    const model = scriptedModel({ turns: ['{"n":6}'] });
    const session = appFor(model).session({ id: "raw-session" });
    const result = await session.runJson("answer", { includeRaw: true, output: doubled });
    expectTypeOf(result).toEqualTypeOf<OmegaStructuredRawRunResult<number>>();
    expect(result).toMatchObject({ raw: { sessionId: "raw-session" }, parsed: 12, parsingError: null });
  });

  it("forwards a sole includeRaw option through an agent-bound session", async () => {
    const model = scriptedModel({ turns: ['{"n":6}'] });
    const pending = appFor(model).session({ id: "bound-session", agentId: "a" })
      .runJson("answer", { includeRaw: true });
    await expect(pending).resolves.toMatchObject({ raw: { sessionId: "bound-session", agentId: "a" }, parsed: { n: 6 }, parsingError: null });
  });

  it("forwards includeRaw failures through the session explicit-agent overload", async () => {
    const model = scriptedModel({ turns: ['{"n":"bad"}'] });
    const pending = appFor(model).session({ id: "failed-session" })
      .runJson<number>("a", "answer", { output: doubled, includeRaw: true, maxRepairs: 0 });
    expectTypeOf(pending).toEqualTypeOf<Promise<OmegaStructuredRawRunResult<number>>>();
    await expect(pending).resolves.toMatchObject({ raw: { sessionId: "failed-session" }, parsed: null, parsingError: { kind: "validation" } });
  });

  it.each(sessionEntries)("preserves a literal-true class getter on %s session success", async (entry) => {
    const model = scriptedModel({ turns: ['{"n":9}'] });
    const session = appFor(model).session({ id: `getter-success-${entry}`, ...(entry === "bound" ? { agentId: "a" } : {}) });
    const options = new RawOptions();
    const pending = entry === "explicit-agent"
      ? session.runJson("a", "answer", options)
      : session.runJson("answer", options);
    expectTypeOf(pending).toEqualTypeOf<Promise<OmegaStructuredRawRunResult<JsonValue>>>();
    await expect(pending).resolves.toMatchObject({
      raw: { sessionId: session.id, agentId: "a", content: '{"n":9}' }, parsed: { n: 9 }, parsingError: null
    });
    expect(Object.keys(await pending).sort()).toEqual(["parsed", "parsingError", "raw"]);
    expect(model.calls).toBe(1);
  });

  it.each(sessionEntries)("preserves a literal-true class getter on %s session repair exhaustion", async (entry) => {
    const model = scriptedModel({ turns: ['{"n":"first"}', '{"n":"last"}'] });
    const session = appFor(model).session({ id: `getter-failure-${entry}`, ...(entry === "bound" ? { agentId: "a" } : {}) });
    const options = new RawOptions();
    const pending = entry === "explicit-agent"
      ? session.runJson("a", "answer", options)
      : session.runJson("answer", options);
    expectTypeOf(pending).toEqualTypeOf<Promise<OmegaStructuredRawRunResult<JsonValue>>>();
    await expect(pending).resolves.toMatchObject({
      raw: { sessionId: session.id, agentId: "a", content: '{"n":"last"}' },
      parsed: null, parsingError: { kind: "validation", repairs: 1 }
    });
    const result = await pending;
    expect(result.parsingError).toBeInstanceOf(OmegaStructuredOutputError);
    expect(result.parsingError?.errors).toEqual(["$.n must be number, received string"]);
    expect(result.raw).toBe(result.parsingError?.run);
    expect(model.calls).toBe(2);
  });

  it("preserves a non-enumerable own includeRaw option through the session merge", async () => {
    const model = scriptedModel({ turns: ['{"n":5}'] });
    const options = Object.defineProperty({ includeRaw: true as const }, "includeRaw", { enumerable: false });
    const result = await appFor(model).session({ id: "non-enumerable-raw" }).runJson("answer", options);
    expectTypeOf(result).toEqualTypeOf<OmegaStructuredRawRunResult<JsonValue>>();
    expect(result).toMatchObject({ raw: { sessionId: "non-enumerable-raw" }, parsed: { n: 5 }, parsingError: null });
  });

  it("reads an own includeRaw getter once while retaining other session options", async () => {
    const model = scriptedModel({ turns: ['{"n":5}'] });
    let reads = 0;
    const options = {
      get includeRaw(): true { reads += 1; return true; },
      output: doubled,
      sessionId: "overridden-raw-session"
    };
    const result = await appFor(model).session({ id: "default-raw-session" }).runJson("answer", options);
    expectTypeOf(result).toEqualTypeOf<OmegaStructuredRawRunResult<number>>();
    expect(result).toMatchObject({ raw: { sessionId: "overridden-raw-session" }, parsed: 10, parsingError: null });
    expect(reads).toBe(1);
  });

  it("types boolean options as a union and keeps their runtime choice", async () => {
    const model = scriptedModel({ turns: ['{"n":3}', '{"n":4}'] });
    const app = appFor(model);
    const options: OmegaAppStructuredRunOptions<number> = { output: doubled, includeRaw: true };
    const result = await app.runJson("answer", options);
    expectTypeOf(result).toEqualTypeOf<OmegaStructuredRunResult<number> | OmegaStructuredRawRunResult<number>>();
    expect(result).toMatchObject({ parsed: 6, parsingError: null });
    const sessionResult = await app.session().runJson("a", "answer", options);
    expectTypeOf(sessionResult).toEqualTypeOf<OmegaStructuredRunResult<number> | OmegaStructuredRawRunResult<number>>();
    expect(sessionResult).toMatchObject({ parsed: 8, parsingError: null });
  });

  it("keeps the default and explicit-false success shapes and overloads unchanged", async () => {
    const model = scriptedModel({ turns: ['{"n":1}', '{"n":2}', '{"n":3}', '{"n":4}'] });
    const app = appFor(model);
    const result = await app.runJson("answer", { output: doubled });
    expectTypeOf(result).toEqualTypeOf<OmegaStructuredRunResult<number>>();
    expect(result).toMatchObject({ value: 2, json: { n: 1 }, repairs: 0, validation: { passed: true } });
    expect(result).not.toHaveProperty("raw");
    const explicit = await app.runJson("a", "answer", { output: doubled, includeRaw: false });
    expectTypeOf(explicit).toEqualTypeOf<OmegaStructuredRunResult<number>>();
    expect(explicit.value).toBe(4);
    const sessionDefault = await app.session().runJson("answer");
    expectTypeOf(sessionDefault).toEqualTypeOf<OmegaStructuredRunResult<JsonValue>>();
    expect(sessionDefault.value).toEqual({ n: 3 });
    const sessionFalse = await app.session().runJson("a", "answer", { output: doubled, includeRaw: false });
    expectTypeOf(sessionFalse).toEqualTypeOf<OmegaStructuredRunResult<number>>();
    expect(sessionFalse.value).toBe(8);
  });

  it("still throws schema failures by default and with includeRaw false", async () => {
    const defaultModel = scriptedModel({ turns: ['{"n":"bad"}', '{"n":"still bad"}'] });
    await expect(appFor(defaultModel).runJson("answer")).rejects.toBeInstanceOf(OmegaStructuredOutputError);
    expect(defaultModel.calls).toBe(2);
    const falseModel = scriptedModel({ turns: ['{"n":"bad"}'] });
    await expect(appFor(falseModel).runJson("answer", { includeRaw: false, maxRepairs: 0 }))
      .rejects.toBeInstanceOf(OmegaStructuredOutputError);
  });

  it("still throws cancellation with includeRaw true", async () => {
    const model = scriptedModel({ turns: ['{"n":1}'] });
    const controller = new AbortController();
    const reason = new Error("cancel structured output");
    controller.abort(reason);
    await expect(appFor(model).runJson("answer", { includeRaw: true, signal: controller.signal })).rejects.toBe(reason);
    expect(model.calls).toBe(0);
  });

  it("still throws provider failures with includeRaw true", async () => {
    const failure = new Error("provider failed");
    const model = scriptedModel({ turns: [failure] });
    await expect(appFor(model).runJson("answer", { includeRaw: true, maxRepairs: 0 })).rejects.toBe(failure);
    expect(model.calls).toBe(1);
  });

  it("does not capture errors thrown by the custom parser even when they are structured errors", async () => {
    const model = scriptedModel({ turns: ['{"n":1}', '{"n":2}'] });
    const app = appFor(model);
    const run = await app.run("original");
    const failure = new OmegaStructuredOutputError({ message: "custom parser failure", kind: "validation", errors: ["custom issue"], run });
    const throwing = jsonObjectOutput({ n: "number" }, { parse: () => { throw failure; } });
    await expect(app.runJson("answer", { includeRaw: true, output: throwing })).rejects.toBe(failure);
    expect(model.calls).toBe(2);
  });

  it("still throws guardrail blocks with includeRaw true", async () => {
    const model = scriptedModel({ turns: ['{"n":1}'] });
    const app = createOmega({
      providers: [model],
      agents: [agent({
        name: "blocked", instructions: "Answer in JSON.", model: model.id, tools: [], output,
        guardrails: [{ id: "block-answer", description: "Block the output.", severity: "block", stages: ["output"], check: () => ({ action: "block", reason: "blocked for test" }) }]
      })]
    });
    await expect(app.runJson("answer", { includeRaw: true, maxRepairs: 0 })).rejects.toBeInstanceOf(OmegaGuardrailBlockedError);
    expect(model.calls).toBe(1);
  });

  it("still throws empty non-repairable output failures with includeRaw true", async () => {
    const model = scriptedModel({ turns: [{ content: "", decline: { kind: "classifier_refusal", providerReason: "refusal" } }] });
    await expect(appFor(model).runJson("answer", { includeRaw: true, maxRepairs: 0 }))
      .rejects.toMatchObject({ name: "OmegaStructuredOutputError", kind: "empty", repairs: 0 });
    expect(model.calls).toBe(1);
  });
});
