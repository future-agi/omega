import { describe, expect, it, vi } from "vitest";
import { agent, createOmega } from "./framework.js";
import type { JsonObject, ModelProvider } from "./types.js";

const helper = {
  id: "helper",
  name: "Helper",
  instructions: "Return JSON.",
  model: "replacement-output-fixture",
  memory: false as const,
  tools: []
};
const oldSchema: JsonObject = {
  type: "object",
  properties: { old: { type: "string" } },
  required: ["old"],
  additionalProperties: false
};
const nextSchema: JsonObject = {
  type: "object",
  properties: { next: { type: "integer" } },
  required: ["next"],
  additionalProperties: false
};

function appWith(initial: ReturnType<typeof agent>) {
  const provider: ModelProvider = {
    id: helper.model,
    supports: ["text"],
    async generate() { return { content: '{"next":1}' }; }
  };
  return createOmega({ providers: [provider], agents: [initial] });
}

describe("J23-002 replacement agent output contracts", () => {
  it.each(["builder", "portable"] as const)(
    "J23-002 removes the old schema when the %s replacement has no output",
    async (form) => {
      const app = appWith(agent({ ...helper, output: oldSchema }));
      const replacement = agent(helper);
      expect(app.registerAgent(form === "builder" ? replacement : replacement.spec)).toBe(app);
      const result = await app.runJson("Return the next value.", { maxRepairs: 0 });
      expect(result.value).toEqual({ next: 1 });
      expect(result.validation).toEqual({ passed: true, errors: [] });
      expect(result.run.agentId).toBe(helper.id);
    }
  );

  it("J23-002 uses a portable replacement's metadata schema just like a fresh app", async () => {
    const app = appWith(agent({ ...helper, output: oldSchema }));
    const replacement = agent({ ...helper, output: nextSchema });
    app.registerAgent(replacement.spec);
    const fresh = appWith(agent(helper));
    fresh.registerAgent(replacement.spec);

    const expected = await fresh.runJson("Return the next value.", { maxRepairs: 0 });
    const actual = await app.runJson("Return the next value.", { maxRepairs: 0 });
    expect(actual.value).toEqual(expected.value);
    expect(actual.value).toEqual({ next: 1 });
    expect(actual.validation).toEqual(expected.validation);
    expect(actual.validation.schema).toEqual(nextSchema);
  });

  it("J23-002 releases the previous runtime parser when the output contract is removed", async () => {
    const parse = vi.fn(() => ({ stale: true }));
    const app = appWith(agent({ ...helper, output: { schema: {}, parse } }));
    expect((await app.runJson("Before replacement.", { maxRepairs: 0 })).value).toEqual({ stale: true });
    expect(parse).toHaveBeenCalledTimes(1);
    parse.mockClear();

    app.registerAgent(agent(helper));
    const result = await app.runJson("After replacement.", { maxRepairs: 0 });
    expect(result.value).toEqual({ next: 1 });
    expect(parse).not.toHaveBeenCalled();
  });

  it("keeps installing a replacement's explicit schema and parser", async () => {
    const oldParse = vi.fn(() => "old parser");
    const nextParse = vi.fn(() => "new parser");
    const app = appWith(agent({ ...helper, output: { schema: oldSchema, parse: oldParse } }));
    app.registerAgent(agent({ ...helper, output: { schema: nextSchema, parse: nextParse } }));

    const result = await app.runJson("Return the next value.", { maxRepairs: 0 });
    expect(result.json).toEqual({ next: 1 });
    expect(result.value).toBe("new parser");
    expect(result.validation.schema).toEqual(nextSchema);
    expect(oldParse).not.toHaveBeenCalled();
    expect(nextParse).toHaveBeenCalledWith({ next: 1 });
  });

  it("keeps call-level output overrides ahead of a registered contract", async () => {
    const oldParse = vi.fn(() => "old parser");
    const app = appWith(agent({ ...helper, output: { schema: oldSchema, parse: oldParse } }));
    const result = await app.runJson("Return the next value.", { output: nextSchema, maxRepairs: 0 });
    expect(result.value).toEqual({ next: 1 });
    expect(result.validation.schema).toEqual(nextSchema);
    expect(oldParse).not.toHaveBeenCalled();
  });
});
