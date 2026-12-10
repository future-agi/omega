import { describe, expect, it } from "vitest";
import * as framework from "./framework.js";
import { scriptedModel } from "./testing/scripted-model.js";
import type { ModelProvider, ModelStreamEvent } from "./types.js";
import type { ModelRoutePolicyRecord, ModelRoutePolicyStore } from "./model-route-policies.js";

// Existing-module imports only: BASE collects every test; missing behavior fails assertions.
type PartialValue = { readonly value: unknown; readonly complete: false };
type PartialOptions = Omit<framework.OmegaAppStructuredRunOptions, "includeRaw"> & {
  readonly includeRaw?: false;
  readonly onStructuredPartial?: (partial: PartialValue) => void;
};

function chunked(turns: readonly (readonly string[])[], afterChunk?: (turn: number, chunk: number) => void) {
  const model = scriptedModel({ id: "partial-json", turns: turns.map((chunks) => chunks.join("")) });
  model.stream = async function* (request) {
    const turn = model.calls;
    const response = await model.generate(request);
    const chunks = turns[turn];
    if (!chunks) throw new Error("Unexpected extra model turn");
    for (const [index, content] of chunks.entries()) {
      yield { kind: "model.stream.delta", content };
      afterChunk?.(turn, index);
    }
    yield { kind: "model.stream.completed", response };
  };
  return model;
}

function eventsModel(events: readonly ModelStreamEvent[], content: string) {
  const model = scriptedModel({ id: "partial-events", turns: [content] });
  model.stream = async function* (request) {
    const response = await model.generate(request);
    yield* events;
    yield { kind: "model.stream.completed", response };
  };
  return model;
}

function appFor(model: ModelProvider, options: Omit<framework.OmegaAppOptions, "providers" | "agents"> = {}) {
  return framework.createOmega({
    ...options,
    providers: [model],
    agents: [{ id: "json", name: "JSON", instructions: "Return JSON.", model: model.id }]
  });
}

function routedApp(defaultModel: ModelProvider, selected: ModelProvider, hold = false) {
  // Like runtime-route-policy.test.ts, stub only the store operation the runtime consumes.
  const promoted = {
    id: "partial-policy-record", policyId: "partial-policy", version: 1,
    routerId: defaultModel.id, status: "promoted",
    routePriorities: [{ providerId: selected.id, priority: 10 }]
  } as unknown as ModelRoutePolicyRecord;
  const routePolicyStore = {
    latest: async (filter: unknown) => {
      expect(filter).toEqual({ routerId: defaultModel.id, status: "promoted" });
      return promoted;
    }
  } as unknown as ModelRoutePolicyStore;
  return framework.createOmega({
    providers: [defaultModel, selected], routePolicyStore,
    agents: [framework.agent({
      name: "JSON", instructions: "Return JSON.", model: defaultModel.id,
      ...(hold ? { guardrails: [{
        id: "pass", description: "Check the output.", severity: "warn" as const, stages: ["output" as const],
        check: () => ({ action: "pass" as const })
      }] } : {})
    })]
  });
}

function checkedRouterApp(model: ModelProvider) {
  return framework.createOmega({
    providers: [model],
    agents: [framework.agent({
      name: "JSON", instructions: "Return JSON.", model: model.id,
      guardrails: [{
        id: "pass", description: "Check the output.", severity: "warn", stages: ["output"],
        check: () => ({ action: "pass" })
      }]
    })]
  });
}

const collect = (partials: PartialValue[]): PartialOptions => ({
  onStructuredPartial: (partial) => { partials.push(partial); }
});
const values = (partials: readonly PartialValue[]) => partials.map((partial) => partial.value);

describe("runJson structured partials", () => {
  it("emits each completed object property before the final response, never a half number or nested object", async () => {
    const partials: PartialValue[] = [];
    const counts = [0, 1, 1, 1, 2, 2, 3];
    const chunks = ['{"name":"Ad', 'a"', ',"score":1', '2e', '+2,', '"meta":{"ok":tr', 'ue}}'];
    const model = chunked([chunks], (_turn, index) => {
      expect(partials).toHaveLength(counts[index]!);
    });
    const result = await appFor(model).runJson("Report.", { ...collect(partials), maxRepairs: 0 });
    expect(partials).toEqual([
      { value: { name: "Ada" }, complete: false },
      { value: { name: "Ada", score: 1200 }, complete: false },
      { value: { name: "Ada", score: 1200, meta: { ok: true } }, complete: false }
    ]);
    expect(result.value).toEqual({ name: "Ada", score: 1200, meta: { ok: true } });
    expect(result.validation.passed).toBe(true);
  });

  it("keeps escaped quotes, backslashes and braces inside strings across single-character chunks", async () => {
    const partials: PartialValue[] = [];
    const text = ['quote "', "}, ] { [", "\\\\", "\\"].join(" ");
    const content = JSON.stringify({ text, tail: "ok" });
    const result = await appFor(chunked([Array.from(content)])).runJson("Report.", { ...collect(partials), maxRepairs: 0 });
    expect(values(partials)).toEqual([{ text }, { text, tail: "ok" }]);
    expect(result.value).toEqual({ text, tail: "ok" });
  });

  it("emits completed array items without partial strings, exponents or nested arrays", async () => {
    const partials: PartialValue[] = [];
    const counts = [0, 1, 1, 1, 2, 2, 3, 4];
    const model = chunked([['["ab', 'c",', '1', '.5', 'e+2,', '{"x":[tr', 'ue,false]},', 'null]']], (_turn, index) => {
      expect(partials).toHaveLength(counts[index]!);
    });
    const result = await appFor(model).runJson("Report.", { ...collect(partials), maxRepairs: 0 });
    expect(values(partials)).toEqual([
      ["abc"], ["abc", 150], ["abc", 150, { x: [true, false] }], ["abc", 150, { x: [true, false] }, null]
    ]);
    expect(result.value).toEqual(["abc", 150, { x: [true, false] }, null]);
  });

  it("starts repair-round partials afresh and still validates the final reply", async () => {
    const partials: PartialValue[] = [];
    const model = chunked([['{"stale":true,', '"count":"bad"}'], ['{"count":2}']]);
    const result = await appFor(model).runJson("Report.", {
      ...collect(partials),
      output: { type: "object", properties: { count: { type: "number" } }, required: ["count"] },
      maxRepairs: 1
    });
    expect(values(partials)).toEqual([{ stale: true }, { stale: true, count: "bad" }, { count: 2 }]);
    expect(result.value).toEqual({ count: 2 });
    expect(result.repairs).toBe(1);
    expect(model.calls).toBe(2);
    expect(JSON.stringify(model.requests[1]?.messages.at(-1)?.content)).toContain("count");
  });

  it("starts a fresh snapshot on the model turn after a tool call", async () => {
    const partials: PartialValue[] = [];
    const model = scriptedModel({
      stream: true,
      turns: [
        { content: '{"draft":true,', toolCalls: [{ id: "call", name: "lookup", arguments: {} }] },
        '{"done":true}'
      ]
    });
    const lookup = framework.tool({ name: "lookup", description: "Read a value.", inputSchema: {}, execute: () => "ok" });
    const app = framework.createOmega({
      providers: [model],
      agents: [framework.agent({ name: "JSON", instructions: "Return JSON.", model: model.id, tools: [lookup] })]
    });
    const result = await app.runJson("Report.", { ...collect(partials), maxRepairs: 0 });
    expect(values(partials)).toEqual([{ draft: true }, { done: true }]);
    expect(result.value).toEqual({ done: true });
    expect(model.calls).toBe(2);
    expect(result.run.toolResults).toHaveLength(1);
  });

  it("discards a retracted prefix before another candidate in the same turn", async () => {
    const partials: PartialValue[] = [];
    const events: ModelStreamEvent[] = [
      { kind: "model.stream.delta", content: '{"old":1,' },
      { kind: "model.stream.retracted", metadata: { reason: "retry" } },
      { kind: "model.stream.delta", content: '{"new":2}' }
    ];
    const delivered: string[] = [];
    const result = await appFor(eventsModel(events, '{"new":2}')).runJson("Report.", {
      ...collect(partials), maxRepairs: 0,
      onModelStreamEvent: (event) => { delivered.push(event.kind); }
    });
    expect(values(partials)).toEqual([{ old: 1 }, { new: 2 }]);
    expect(result.value).toEqual({ new: 2 });
    expect(delivered).toContain("model.stream.retracted");
  });

  it("recognizes an app options object containing only onStructuredPartial", async () => {
    const partials: PartialValue[] = [];
    await expect(appFor(chunked([['{"ok":true}']])).runJson("Report.", collect(partials))).resolves.toMatchObject({ value: { ok: true } });
    expect(values(partials)).toEqual([{ ok: true }]);
  });

  it("forwards callback-only options through session.runJson", async () => {
    const partials: PartialValue[] = [];
    await expect(appFor(chunked([['{"ok":true}']])).session().runJson("Report.", collect(partials))).resolves.toMatchObject({ value: { ok: true } });
    expect(values(partials)).toEqual([{ ok: true }]);
  });

  it("leaves results and awaited text callbacks unchanged when partials are unset", async () => {
    const chunks = ['{"ok":true,', '"count":2}'];
    const deltas: string[] = [];
    const plain = await appFor(chunked([chunks])).runJson("Report.", {
      maxRepairs: 0,
      onModelStreamEvent: async (event) => {
        await Promise.resolve();
        if (event.kind === "model.stream.delta" && typeof event.content === "string") deltas.push(event.content);
      }
    });
    const partials: PartialValue[] = [];
    const withPartialsDeltas: string[] = [];
    const enabled = await appFor(chunked([chunks])).runJson("Report.", {
      ...collect(partials), maxRepairs: 0,
      onModelStreamEvent: async (event) => {
        await Promise.resolve();
        if (event.kind === "model.stream.delta" && typeof event.content === "string") withPartialsDeltas.push(event.content);
      }
    });
    expect(values(partials)).toEqual([{ ok: true }, { ok: true, count: 2 }]);
    expect(enabled.value).toEqual(plain.value);
    expect(enabled.json).toEqual(plain.json);
    expect(enabled.validation).toEqual(plain.validation);
    expect(enabled.repairs).toBe(plain.repairs);
    expect(enabled.run.content).toEqual(plain.run.content);
    expect(deltas).toEqual(chunks);
    expect(withPartialsDeltas).toEqual(deltas);
  });

  it("does not fabricate partials for a non-streaming provider's synthetic events", async () => {
    const partials: PartialValue[] = [];
    const events: ModelStreamEvent[] = [];
    const result = await appFor(scriptedModel({ turns: ['{"ok":true}'] })).runJson("Report.", {
      ...collect(partials), maxRepairs: 0,
      onModelStreamEvent: (event) => { events.push(event); }
    });
    expect(partials).toEqual([]);
    expect(events.some((event) => event.kind === "model.stream.delta" && event.metadata?.synthetic === true)).toBe(true);
    expect(result.value).toEqual({ ok: true });
  });

  it("does not emit partials when runtime streaming is off", async () => {
    const partials: PartialValue[] = [];
    const result = await appFor(chunked([['{"ok":true}']]), { streaming: "off" }).runJson("Report.", {
      ...collect(partials), maxRepairs: 0
    });
    expect(partials).toEqual([]);
    expect(result.value).toEqual({ ok: true });
  });

  it("keeps includeRaw validation failures unchanged while exposing advisory partials", async () => {
    const partials: PartialValue[] = [];
    const result = await appFor(chunked([['{"count":"bad"}']])).runJson("Report.", {
      ...collect(partials), includeRaw: true, maxRepairs: 0,
      output: framework.jsonObjectOutput({ count: "number" })
    });
    expect(values(partials)).toEqual([{ count: "bad" }]);
    expect(result.parsed).toBeNull();
    expect(result.parsingError).toMatchObject({ kind: "validation", repairs: 0 });
    expect(result.raw.content).toBe('{"count":"bad"}');
  });

  it("feeds partials only the text published after output checks", async () => {
    const partials: PartialValue[] = [];
    const model = chunked([['{"private":', 'true}']], () => { expect(partials).toEqual([]); });
    const app = framework.createOmega({
      providers: [model],
      agents: [framework.agent({
        name: "JSON", instructions: "Return JSON.", model: model.id,
        guardrails: [{
          id: "project", description: "Publish the projected answer.", severity: "warn", stages: ["output"],
          check: () => ({ action: "redact", text: '{"safe":true}' })
        }]
      })]
    });
    const result = await app.runJson("Report.", { ...collect(partials), maxRepairs: 0 });
    expect(values(partials)).toEqual([{ safe: true }]);
    expect(result.value).toEqual({ safe: true });
  });

  it("does not turn held non-streaming output into structured partials", async () => {
    const partials: PartialValue[] = [];
    const model = scriptedModel({ turns: ['{"ok":true}'] });
    const app = framework.createOmega({
      providers: [model],
      agents: [framework.agent({
        name: "JSON", instructions: "Return JSON.", model: model.id,
        guardrails: [{
          id: "pass", description: "Check the output.", severity: "warn", stages: ["output"],
          check: () => ({ action: "pass" })
        }]
      })]
    });
    const result = await app.runJson("Report.", { ...collect(partials), maxRepairs: 0 });
    expect(partials).toEqual([]);
    expect(result.value).toEqual({ ok: true });
  });

  it("detaches snapshots from later snapshots and the validated result", async () => {
    const observed: unknown[] = [];
    const options: PartialOptions = {
      maxRepairs: 0,
      onStructuredPartial: ({ value }) => {
        observed.push(structuredClone(value));
        if (observed.length === 1) (value as { nested: { n: number } }).nested.n = 99;
      }
    };
    const result = await appFor(chunked([['{"nested":{"n":1}', ',"tail":true}']])).runJson("Report.", options);
    expect(observed).toEqual([{ nested: { n: 1 } }, { nested: { n: 1 }, tail: true }]);
    expect(result.value).toEqual({ nested: { n: 1 }, tail: true });
  });

  it("uses text parts but ignores reasoning, raw data and tool argument deltas", async () => {
    const partials: PartialValue[] = [];
    const model = eventsModel([
      { kind: "model.stream.reasoning", content: '{"wrong":true}' },
      { kind: "model.stream.raw", raw: '{"wrong":true}' },
      { kind: "model.stream.tool_call_delta", toolCallDelta: { index: 0, argumentsDelta: '{"wrong":true}' } },
      { kind: "model.stream.delta", content: [{ type: "text", text: '{"x":1,' }, { type: "text", text: '"y":2}' }] }
    ], '{"x":1,"y":2}');
    const result = await appFor(model).runJson("Report.", { ...collect(partials), maxRepairs: 0 });
    expect(values(partials)).toEqual([{ x: 1 }, { x: 1, y: 2 }]);
    expect(result.value).toEqual({ x: 1, y: 2 });
  });

  it("emits empty containers only after they close, not on opening whitespace", async () => {
    for (const [open, close, value] of [["{", "}", {}], ["[", "]", []]] as const) {
      const partials: PartialValue[] = [];
      const model = chunked([[open, " \n", close]], (_turn, index) => {
        expect(partials).toHaveLength(index === 2 ? 1 : 0);
      });
      const result = await appFor(model).runJson("Report.", { ...collect(partials), maxRepairs: 0 });
      expect(values(partials)).toEqual([value]);
      expect(result.value).toEqual(value);
    }
  });

  it("supports a Markdown JSON fence split across chunks", async () => {
    const partials: PartialValue[] = [];
    const model = chunked([["`", "``j", "son\n", '{\n  "first":1,', '\n  "last":true\n}', "\n```"]]);
    const result = await appFor(model).runJson("Report.", { ...collect(partials), maxRepairs: 0 });
    expect(values(partials)).toEqual([{ first: 1 }, { first: 1, last: true }]);
    expect(result.value).toEqual({ first: 1, last: true });
  });

  it("does not treat braces inside a top-level JSON string as a structured root", async () => {
    const partials: PartialValue[] = [];
    const text = 'text with {"not":"an object root"}';
    const result = await appFor(chunked([Array.from(JSON.stringify(text))])).runJson("Report.", {
      ...collect(partials), maxRepairs: 0
    });
    expect(partials).toEqual([]);
    expect(result.value).toBe(text);
  });

  it("does not swallow an exception from the partial callback", async () => {
    const failure = new Error("partial consumer stopped");
    const options: PartialOptions = { maxRepairs: 0, onStructuredPartial: () => { throw failure; } };
    await expect(appFor(chunked([['{"ok":true}']])).runJson("Report.", options)).rejects.toBe(failure);
  });

  it("streams partials from a promoted streaming route despite a generate-only default", async () => {
    const partials: PartialValue[] = [];
    const fallback = scriptedModel({ id: "default-json", turns: ['{"unused":true}'] });
    const selected = chunked([['{"first":1,', '"last":true}']], (_turn, index) => {
      expect(partials).toHaveLength(index + 1);
    });
    const result = await routedApp(fallback, selected).runJson("Report.", { ...collect(partials), maxRepairs: 0 });
    expect(values(partials)).toEqual([{ first: 1 }, { first: 1, last: true }]);
    expect(result.value).toEqual({ first: 1, last: true });
    expect(fallback.calls).toBe(0);
    expect(selected.calls).toBe(1);
  });

  it("retains promoted streaming provenance through an output hold", async () => {
    const partials: PartialValue[] = [];
    const fallback = scriptedModel({ id: "default-json", turns: ['{"unused":true}'] });
    const selected = chunked([['{"first":1,', '"last":true}']], () => { expect(partials).toEqual([]); });
    const result = await routedApp(fallback, selected, true).runJson("Report.", { ...collect(partials), maxRepairs: 0 });
    expect(values(partials)).toEqual([{ first: 1 }, { first: 1, last: true }]);
    expect(result.value).toEqual({ first: 1, last: true });
    expect(fallback.calls).toBe(0);
    expect(selected.calls).toBe(1);
  });

  it("does not invent partials for a promoted generate-only route under an output hold", async () => {
    const partials: PartialValue[] = [];
    const events: ModelStreamEvent[] = [];
    const fallback = chunked([['{"unused":true}']]);
    const selected = scriptedModel({ id: "selected-json", turns: ['{"ok":true}'] });
    const result = await routedApp(fallback, selected, true).runJson("Report.", {
      ...collect(partials), maxRepairs: 0,
      onModelStreamEvent: (event) => { events.push(event); }
    });
    expect(partials).toEqual([]);
    expect(result.value).toEqual({ ok: true });
    expect(events.filter((event) => event.kind === "model.stream.delta")).toEqual([
      { kind: "model.stream.delta", content: '{"ok":true}' }
    ]);
    expect(events.every((event) => event.metadata === undefined)).toBe(true);
    expect(fallback.calls).toBe(0);
    expect(selected.calls).toBe(1);
  });

  it("preserves prototype partial callback methods equally through app and session", async () => {
    for (const useSession of [false, true]) {
      const partials: PartialValue[] = [];
      class Options implements PartialOptions {
        onStructuredPartial(partial: PartialValue) { partials.push(partial); }
      }
      const options = new Options();
      const app = appFor(chunked([['{"ok":true}']]));
      const result = useSession ? await app.session().runJson("Report.", options) : await app.runJson("Report.", options);
      expect(result.value).toEqual({ ok: true });
      expect(values(partials)).toEqual([{ ok: true }]);
    }
  });

  it("preserves non-enumerable partial callback getters equally through app and session", async () => {
    for (const useSession of [false, true]) {
      const partials: PartialValue[] = [];
      let reads = 0;
      const options: PartialOptions = {};
      Object.defineProperty(options, "onStructuredPartial", {
        enumerable: false,
        get: () => { reads += 1; return (partial: PartialValue) => { partials.push(partial); }; }
      });
      const app = appFor(chunked([['{"ok":true}']]));
      const result = useSession ? await app.session().runJson("Report.", options) : await app.runJson("Report.", options);
      expect(result.value).toEqual({ ok: true });
      expect(values(partials)).toEqual([{ ok: true }]);
      expect(reads).toBe(1);
    }
  });

  it("does not invent partials for a built-in generate-only router with or without an output hold", async () => {
    for (const hold of [false, true]) {
      const partials: PartialValue[] = [];
      const events: ModelStreamEvent[] = [];
      const selected = scriptedModel({ id: "generated-json", turns: ['{"ok":true}'] });
      const router = framework.modelRouter({ id: "partial-router", providers: [selected] });
      const app = hold ? checkedRouterApp(router) : appFor(router);
      const result = await app.runJson("Report.", {
        ...collect(partials), maxRepairs: 0,
        onModelStreamEvent: (event) => { events.push(event); }
      });
      expect(result.value).toEqual({ ok: true });
      expect(result.validation.passed).toBe(true);
      expect(selected.calls).toBe(1);
      if (hold) {
        expect(events.filter((event) => event.kind === "model.stream.delta")).toEqual([
          { kind: "model.stream.delta", content: '{"ok":true}' }
        ]);
        expect(events.every((event) => event.metadata === undefined)).toBe(true);
      }
      expect(partials).toEqual([]);
    }
  });

  it("preserves generate-only provenance through nested buffered and live routers under an output hold", async () => {
    for (const innerLive of [false, true]) for (const outerLive of [false, true]) {
      const partials: PartialValue[] = [];
      const selected = scriptedModel({ id: "generated-json", turns: ['{"ok":true}'] });
      const inner = framework.modelRouter({ id: "inner-router", providers: [selected], streamLive: innerLive });
      const outer = framework.modelRouter({ id: "outer-router", providers: [inner], streamLive: outerLive });
      const result = await checkedRouterApp(outer).runJson("Report.", { ...collect(partials), maxRepairs: 0 });
      expect(result.value).toEqual({ ok: true });
      expect(result.validation.passed).toBe(true);
      expect(selected.calls).toBe(1);
      expect(partials).toEqual([]);
    }
  });

  it("replaces failed live-route provenance when a router falls back to generate-only under an output hold", async () => {
    const partials: PartialValue[] = [];
    const failing = scriptedModel({ id: "failed-json", turns: ['{"stale":true,'] });
    failing.stream = async function* (request) {
      const response = await failing.generate(request);
      yield { kind: "model.stream.delta", content: response.content };
      throw new Error("try the generate-only route");
    };
    const selected = scriptedModel({ id: "generated-json", turns: ['{"ok":true}'] });
    const router = framework.modelRouter({ id: "fallback-router", providers: [failing, selected], streamLive: true });
    const result = await checkedRouterApp(router).runJson("Report.", { ...collect(partials), maxRepairs: 0 });
    expect(result.value).toEqual({ ok: true });
    expect(result.validation.passed).toBe(true);
    expect(failing.calls).toBe(1);
    expect(selected.calls).toBe(1);
    expect(partials).toEqual([]);
  });

  it("retains actual streaming partials through nested buffered and live routers under an output hold", async () => {
    for (const innerLive of [false, true]) for (const outerLive of [false, true]) {
      const partials: PartialValue[] = [];
      const selected = chunked([['{"first":1,', '"last":true}']], () => { expect(partials).toEqual([]); });
      const inner = framework.modelRouter({ id: "inner-router", providers: [selected], streamLive: innerLive });
      const outer = framework.modelRouter({ id: "outer-router", providers: [inner], streamLive: outerLive });
      const result = await checkedRouterApp(outer).runJson("Report.", { ...collect(partials), maxRepairs: 0 });
      expect(result.value).toEqual({ first: 1, last: true });
      expect(result.validation.passed).toBe(true);
      expect(selected.calls).toBe(1);
      expect(values(partials)).toEqual([{ first: 1 }, { first: 1, last: true }]);
    }
  });
});
