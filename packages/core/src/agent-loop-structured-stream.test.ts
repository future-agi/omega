import { describe, expect, it } from "vitest";
import { createOmega, jsonObjectOutput, modelRouter, structuredOutput } from "./framework.js";
import { collectModelStream, streamModelResponse } from "./streaming.js";
import { scriptedModel, functionModel } from "./testing/scripted-model.js";
import { OmegaStructuredOutputError } from "./structured-output-repair.js";
import type { ModelProvider, ModelRequest, ModelStreamEvent } from "./types.js";

const output = jsonObjectOutput({ city: "string", temp: "number" });
const appFor = (model: ModelProvider, extra: Record<string, unknown> = {}) =>
  createOmega({
    providers: [model],
    agents: [{ id: "a", name: "a", instructions: "answer in JSON", model: model.id, ...extra }],
    defaultAgent: "a"
  });

describe("agent loop: structured output", () => {
  it("parses JSON wrapped in a Markdown fence", async () => {
    const model = scriptedModel({ turns: ['```json\n{"city":"Pune","temp":31}\n```'] });
    const r = await appFor(model).runJson("weather?", { output });
    expect(r.json).toEqual({ city: "Pune", temp: 31 });
    expect(r.repairs).toBe(0);
  });

  it("repairs once: the second request quotes the validation error and the repaired value is returned", async () => {
    const model = scriptedModel({ turns: ['{"city":"Pune","temp":"hot"}', '{"city":"Pune","temp":31}'] });
    const r = await appFor(model).runJson("weather?", { output });
    expect(r.value).toEqual({ city: "Pune", temp: 31 });
    expect(r.repairs).toBe(1);
    const last = model.requests[1]!.messages.at(-1)!;
    expect(last.role).toBe("user");
    expect(JSON.stringify(last.content)).toContain("temp");
  });

  it("with maxRepairs 0 throws OmegaStructuredOutputError{kind:validation} after one model call", async () => {
    const model = scriptedModel({ turns: ['{"city":"Pune"}'] });
    const err = await appFor(model).runJson("w", { output, maxRepairs: 0 }).catch((e) => e);
    expect(err).toBeInstanceOf(OmegaStructuredOutputError);
    expect(err.kind).toBe("validation");
    expect(err.repairs).toBe(0);
    expect(model.calls).toBe(1);
  });

  it("gives up after the repair budget is spent and reports how many repairs ran", async () => {
    const model = functionModel({ respond: () => "not json at all" });
    const err = await appFor(model).runJson("w", { output, maxRepairs: 2 }).catch((e) => e);
    expect(err).toBeInstanceOf(OmegaStructuredOutputError);
    expect(err.kind).toBe("parse");
    expect(err.repairs).toBe(2);
    expect(model.calls).toBe(3);
  });

  it("rejects extra keys when additionalProperties is false (the default of jsonObjectOutput)", async () => {
    const model = scriptedModel({ turns: ['{"city":"Pune","temp":1,"extra":true}'] });
    const err = await appFor(model).runJson("w", { output, maxRepairs: 0 }).catch((e) => e);
    expect(err.kind).toBe("validation");
  });

  it("applies the spec's parse to the validated JSON and surfaces a throwing parse", async () => {
    const spec = jsonObjectOutput({ n: "number" }, { parse: (v) => (v as { n: number }).n * 2 });
    const ok = scriptedModel({ turns: ['{"n":21}'] });
    const app = createOmega({ providers: [ok], agents: [{ id: "a", name: "a", instructions: "x", model: ok.id }], defaultAgent: "a" });
    expect((await app.runJson("go", { output: spec })).value).toBe(42);
    const bad = scriptedModel({ turns: ['{"n":1}'] });
    const app2 = createOmega({ providers: [bad], agents: [{ id: "a", name: "a", instructions: "x", model: bad.id }], defaultAgent: "a" });
    await expect(
      app2.runJson("go", { output: jsonObjectOutput({ n: "number" }, { parse: () => { throw new Error("nope"); } }) })
    ).rejects.toThrow("nope");
  });

  it("accepts a Standard Schema (Zod-like) and returns its transformed value", async () => {
    const schema = {
      "~standard": {
        version: 1,
        vendor: "test",
        validate: (v: unknown) => (typeof (v as { n?: unknown })?.n === "number" ? { value: { doubled: (v as { n: number }).n * 2 } } : { issues: [{ message: "n must be a number", path: ["n"] }] })
      }
    };
    const spec = structuredOutput(schema as never, { jsonSchema: { type: "object", properties: { n: { type: "number" } }, required: ["n"] } });
    const model = scriptedModel({ turns: ['{"n":4}'] });
    const app = createOmega({ providers: [model], agents: [{ id: "a", name: "a", instructions: "x", model: model.id }], defaultAgent: "a" });
    expect((await app.runJson("go", { output: spec as never })).value).toEqual({ doubled: 8 });
  });

  const decline = { kind: "classifier_refusal", providerReason: "refusal" } as const;

  it("a decline whose text is not JSON fails as a parse error and, with the default repairs, gets exactly one repair turn", async () => {
    const model = scriptedModel({ turns: [{ content: "I can't help with that.", decline }, { content: "I can't help with that.", decline }, "unused"] });
    const err = await appFor(model).runJson("w", { output, maxRepairs: 0 }).catch((e) => e);
    expect(err).toBeInstanceOf(OmegaStructuredOutputError);
    expect(err.kind).toBe("parse");
    expect(model.calls).toBe(1);
    const model2 = scriptedModel({ turns: [{ content: "no", decline }, '{"city":"Pune","temp":31}'] });
    const fixed = await appFor(model2).runJson("w", { output });
    expect(model2.calls).toBe(2);
    expect(fixed.value).toEqual({ city: "Pune", temp: 31 });
  });

  // Pins today's behaviour; whether runJson should fail closed on a decline is still open.
  it("a decline whose text happens to be valid JSON is returned as a value, with the decline kept on run.decline", async () => {
    const model = scriptedModel({ turns: [{ content: '{"city":"Pune","temp":31}', decline }] });
    const r = await appFor(model).runJson("w", { output });
    expect(r.value).toEqual({ city: "Pune", temp: 31 });
    expect(model.calls).toBe(1);
    expect(r.run.decline).toMatchObject({ kind: "classifier_refusal" });
  });
});

async function drain(it: AsyncIterable<ModelStreamEvent>): Promise<ModelStreamEvent[]> {
  const out: ModelStreamEvent[] = [];
  for await (const e of it) out.push(e);
  return out;
}
const req = (extra: Partial<ModelRequest> = {}): ModelRequest => ({ agent: { id: "a", name: "a", instructions: "x", model: "m" }, messages: [{ id: "1", role: "user", content: "hi" } as never], ...extra }) as ModelRequest;

describe("agent loop: streaming", () => {
  it("emits started first, deltas in order, and completed last with the joined text", async () => {
    const m = scriptedModel({ stream: true, turns: ["alpha beta gamma"] });
    const events = await drain(streamModelResponse(m, req()));
    expect(events[0]!.kind).toBe("model.stream.started");
    expect(events.at(-1)!.kind).toBe("model.stream.completed");
    const deltas = events.filter((e) => e.kind === "model.stream.delta").map((e) => e.content as string);
    expect(deltas.join("")).toBe("alpha beta gamma");
    expect(events.at(-1)!.response!.content).toBe("alpha beta gamma");
  });

  it("emits tool_call events before completed", async () => {
    const m = scriptedModel({ stream: true, turns: [{ toolCalls: [{ id: "c", name: "t", arguments: {} }] }] });
    const kinds = (await drain(streamModelResponse(m, req()))).map((e) => e.kind);
    expect(kinds.indexOf("model.stream.tool_call")).toBeGreaterThan(0);
    expect(kinds.indexOf("model.stream.tool_call")).toBeLessThan(kinds.indexOf("model.stream.completed"));
  });

  it("yields a failed event then rethrows the provider error", async () => {
    const m = scriptedModel({ stream: true, turns: [new Error("upstream 500")] });
    const seen: string[] = [];
    await expect(
      (async () => {
        for await (const e of streamModelResponse(m, req())) seen.push(e.kind);
      })()
    ).rejects.toThrow("upstream 500");
    expect(seen).toContain("model.stream.failed");
  });

  it("stops mid-stream when the signal aborts: no later delta is delivered", async () => {
    const c = new AbortController();
    const m = scriptedModel({ stream: true, turns: ["one two three four five six"] });
    const got: string[] = [];
    await expect(
      (async () => {
        for await (const e of streamModelResponse(m, req({ signal: c.signal }))) {
          if (e.kind === "model.stream.delta") {
            got.push(e.content as string);
            if (got.length === 2) c.abort(new Error("user cancelled"));
          }
        }
      })()
    ).rejects.toThrow(/user cancelled|abort/i);
    expect(got.length).toBe(2);
  });

  it("collectModelStream: a handler that throws stops collection and an aborted signal rejects", async () => {
    const m = scriptedModel({ stream: true, turns: ["a b c"] });
    await expect(collectModelStream(streamModelResponse(m, req()), { onEvent: () => { throw new Error("handler"); } })).rejects.toThrow("handler");
    const c = new AbortController();
    c.abort(new Error("pre"));
    const m2 = scriptedModel({ stream: true, turns: ["a b c"] });
    await expect(collectModelStream(streamModelResponse(m2, req()), { signal: c.signal })).rejects.toThrow();
  });
});

describe("agent loop: model router through the agent loop (router.stream path)", () => {
  const runVia = (router: ModelProvider) => createOmega({ providers: [router], agents: [{ id: "a", name: "a", instructions: "x", model: router.id }], defaultAgent: "a" });

  it("app.run falls back past a dead first route and streams the second route's answer", async () => {
    const dead = scriptedModel({ id: "dead", stream: true, turns: [new Error("down")] });
    const good = scriptedModel({ id: "good", stream: true, turns: ["fine answer here"] });
    const kinds: string[] = [];
    const out = await runVia(modelRouter({ id: "r", providers: [dead, good] })).run("go", { onModelStreamEvent: (e: { kind: string }) => { kinds.push(e.kind); } } as never);
    expect(out.content).toBe("fine answer here");
    expect(dead.calls).toBe(1);
    expect(good.calls).toBe(1);
    expect(kinds).toContain("model.stream.delta");
  });

  it("app.run with fallbackOnError false fails at the first dead route and never calls the second", async () => {
    const dead = scriptedModel({ id: "dead", stream: true, turns: [new Error("down")] });
    const good = scriptedModel({ id: "good", stream: true, turns: ["fine"] });
    await expect(runVia(modelRouter({ id: "r", providers: [dead, good], fallbackOnError: false })).run("go")).rejects.toThrow(/down/);
    expect(good.calls).toBe(0);
  });
});

describe("agent loop: model router", () => {
  it("falls back to the next route when the first throws, and records which answered", async () => {
    const bad = scriptedModel({ id: "bad", turns: [new Error("down")] });
    const good = scriptedModel({ id: "good", turns: ["fine"] });
    const router = modelRouter({ id: "r", providers: [bad, good] });
    const res = await router.generate(req());
    expect(res.content).toBe("fine");
    expect(JSON.stringify(res.raw ?? res)).toContain("good");
    expect(bad.calls).toBe(1);
  });

  it("with fallbackOnError false stops at the first failure and never calls the second route", async () => {
    const bad = scriptedModel({ id: "bad", turns: [new Error("down")] });
    const good = scriptedModel({ id: "good", turns: ["fine"] });
    const router = modelRouter({ id: "r", providers: [bad, good], fallbackOnError: false });
    await expect(router.generate(req())).rejects.toThrow(/Model router r failed through/);
    expect(good.calls).toBe(0);
  });

  it("names every route in the error when all of them fail", async () => {
    const a = scriptedModel({ id: "a1", turns: [new Error("e1")] });
    const b = scriptedModel({ id: "b1", turns: [new Error("e2")] });
    await expect(modelRouter({ id: "r", providers: [a, b] }).generate(req())).rejects.toThrow(/exhausted 2 route.*a1.*e1.*b1.*e2/s);
  });

  it("skips a route that cannot take the request's image input and uses one that can", async () => {
    const textOnly = scriptedModel({ id: "t", turns: ["text"] });
    const vision = scriptedModel({ id: "v", turns: ["saw it"], supports: ["text", "image"] });
    const router = modelRouter({ id: "r", providers: [textOnly, vision] });
    const r = req({ messages: [{ id: "1", role: "user", content: [{ type: "image", url: "https://x/y.png" }] } as never] });
    const res = await router.generate(r);
    expect(res.content).toBe("saw it");
    expect(textOnly.calls).toBe(0);
  });

  it("refuses an empty provider list at construction", () => {
    expect(() => modelRouter({ providers: [] })).toThrow(/requires at least one provider/);
  });
});
