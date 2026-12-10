import { describe, expect, it, vi } from "vitest";
import { agent, createOmega, jsonObjectOutput } from "./framework.js";
import { scriptedModel, type ScriptedTurn } from "./testing.js";
import type { JsonValue, ModelRequest } from "./types.js";

const instructions = "Answer the request.\n\nKeep the user-authored note.";
const registeredOutput = jsonObjectOutput({ category: "string" }, { description: "One category label." });
const metadata = {
  marker: "root-note",
  omega: { marker: "omega-note", framework: { marker: "framework-note" } }
};

function fixture(turns: readonly ScriptedTurn[], userInstructions = instructions) {
  const model = scriptedModel({ id: "schemaless-override-fixture", turns });
  const registeredParse = vi.fn((json: JsonValue) => ({ registered: json }));
  const assistant = agent({
    name: "Triage",
    instructions: userInstructions,
    model: model.id,
    tools: [],
    memory: false,
    metadata,
    output: { ...registeredOutput, parse: registeredParse }
  });
  const app = createOmega({ providers: [model], agents: [assistant] });
  return { app, model, assistant, registeredParse };
}

function systemPrompt(request: ModelRequest): string {
  return request.messages.filter((message) => message.role === "system").map((message) => message.content).join("\n");
}

describe("schema-less call-level output overrides", () => {
  it("removes the generated contract from the model prompt for a parse-only override", async () => {
    const { app, model } = fixture(["42"]);

    await app.runJson("Return the JSON number 42.", { output: { parse: (json) => json }, maxRepairs: 0 });

    expect(model.requests).toHaveLength(1);
    const request = model.requests[0]!;
    expect(request.agent.instructions).toBe(instructions);
    expect(systemPrompt(request)).toContain(instructions);
    expect(systemPrompt(request)).not.toContain("Structured output contract:");
    expect(systemPrompt(request)).not.toContain("One category label.");
    expect(systemPrompt(request)).not.toContain(JSON.stringify(registeredOutput.schema));
  });

  it("omits the native response format and clears only the replaced output metadata", async () => {
    const { app, model } = fixture(["42"]);

    await app.runJson("Return the JSON number 42.", { output: { parse: (json) => json }, maxRepairs: 0 });

    expect(model.requests).toHaveLength(1);
    const request = model.requests[0]!;
    expect(request.responseFormat).toBeUndefined();
    expect(request).not.toHaveProperty("responseFormat");
    expect(request.agent.metadata).toMatchObject({
      marker: "root-note",
      omega: {
        marker: "omega-note",
        framework: { marker: "framework-note", output: { parser: "runtime" } }
      }
    });
    expect(request.agent.metadata).not.toHaveProperty("omega.framework.output.schema");
    expect(request.agent.metadata).not.toHaveProperty("omega.framework.output.description");
  });

  it("parses the scalar through the override without changing later ordinary calls", async () => {
    const { app, model, assistant, registeredParse } = fixture([
      "42",
      '{"category":"ordinary"}',
      '{"category":"validated"}'
    ]);
    const original = structuredClone(assistant.spec);
    const parse = vi.fn((json: JsonValue) => ({ override: json }));

    const result = await app.runJson("Return the JSON number 42.", { output: { parse }, maxRepairs: 0 });

    expect(result.json).toBe(42);
    expect(result.value).toEqual({ override: 42 });
    expect(result.validation).toEqual({ passed: true, errors: [] });
    expect(result.repairs).toBe(0);
    expect(parse).toHaveBeenCalledTimes(1);
    expect(parse).toHaveBeenCalledWith(42);
    expect(registeredParse).not.toHaveBeenCalled();
    expect(assistant.spec).toEqual(original);

    const ordinary = await app.run("Return a category.");
    expect(ordinary.content).toBe('{"category":"ordinary"}');
    const validated = await app.runJson("Return a category.", { maxRepairs: 0 });
    expect(validated.json).toEqual({ category: "validated" });
    expect(validated.value).toEqual({ registered: { category: "validated" } });
    expect(validated.validation.schema).toEqual(registeredOutput.schema);
    expect(registeredParse).toHaveBeenCalledTimes(1);
    expect(registeredParse).toHaveBeenCalledWith({ category: "validated" });
    expect(parse).toHaveBeenCalledTimes(1);
    expect(model.requests).toHaveLength(3);
    for (const request of model.requests.slice(1)) {
      expect(request.agent.instructions).toBe(original.instructions);
      expect(request.agent.metadata).toEqual(original.metadata);
      expect(systemPrompt(request)).toContain(JSON.stringify(registeredOutput.schema));
      expect(request.responseFormat).toMatchObject({
        type: "json_schema",
        schema: registeredOutput.schema,
        description: "One category label."
      });
    }
    expect(assistant.spec).toEqual(original);
  });

  it("preserves a user-authored contract heading that is not a generated block", async () => {
    const userInstructions = "Answer the request.\n\nStructured output contract:\nThis is a user note.\n\nKeep this paragraph.";
    const { app, model } = fixture(["42"], userInstructions);

    const result = await app.runJson("Return the JSON number 42.", { output: { parse: (json) => json }, maxRepairs: 0 });

    expect(result.value).toBe(42);
    expect(model.requests).toHaveLength(1);
    expect(model.requests[0]!.agent.instructions).toBe(userInstructions);
    expect(systemPrompt(model.requests[0]!)).toContain(userInstructions);
  });

  it("still replaces the prompt and native schema when the call supplies a schema", async () => {
    const { app, model, registeredParse } = fixture(['{"priority":2}']);
    const output = jsonObjectOutput({ priority: "number" });

    const result = await app.runJson("Return a priority.", { output, maxRepairs: 0 });

    expect(result.value).toEqual({ priority: 2 });
    expect(result.validation.schema).toEqual(output.schema);
    expect(registeredParse).not.toHaveBeenCalled();
    expect(model.requests).toHaveLength(1);
    const request = model.requests[0]!;
    expect(systemPrompt(request)).toContain(instructions);
    expect(systemPrompt(request)).toContain(JSON.stringify(output.schema));
    expect(systemPrompt(request)).not.toContain(JSON.stringify(registeredOutput.schema));
    expect(request.responseFormat?.schema).toEqual(output.schema);
  });
});
