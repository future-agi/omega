import { expect, it } from "vitest";
import { createAgentTool, tool } from "./index.js";
import { runAgent } from "./framework.js";
import { scriptedModel } from "./testing/scripted-model.js";
import type { JsonObject, ToolExecutionContext } from "./types.js";

const specialist = (inputSchema: JsonObject) => {
  const model = scriptedModel({ id: "price-model", turns: ["One answer."] });
  return createAgentTool({
    name: "pricing",
    description: "Knows the prices.",
    inputSchema,
    agent: { name: "Pricing", model: model.id, instructions: "Answer.", memory: false },
    options: { providers: [model], autoTracing: false },
    mapInput: (input) => String(input.question ?? "nothing asked"),
    selectOutput: (output) => String(output.content),
  });
};
const call = (inputSchema: JsonObject, args: JsonObject) =>
  specialist(inputSchema).execute(args, {} as ToolExecutionContext);

it("shows the model the parameters of a short schema", async () => {
  const pricing = specialist({ question: "string" });
  const lead = scriptedModel({
    id: "lead-model",
    turns: [
      { toolCalls: [{ id: "c1", name: "pricing", arguments: { question: "How much?" } }] },
      "done",
    ],
  });
  const output = await runAgent({ name: "Lead", model: lead.id, tools: [pricing] }, "Ask.", {
    providers: [lead],
    autoTracing: false,
  });
  expect(lead.requests[0]!.tools![0]!.inputSchema).toEqual({
    type: "object",
    properties: { question: { type: "string" } },
    required: ["question"],
    additionalProperties: false,
  });
  expect(output.toolResults).toMatchObject([{ ok: true, content: "One answer." }]);
});

it.each<JsonObject>([
  { question: "string" },
  { question: "string", limit: "integer", tags: ["string"] },
  { question: { text: "string" } },
  { question: { type: "string", minLength: 1 } },
  { title: "string", description: "string" },
  { required: "boolean", contains: "string" },
  { $params: { type: "string", items: ["string"] } },
])("reads a parameter map as tool() does (%#)", (inputSchema) => {
  expect(specialist(inputSchema).inputSchema).toEqual(
    tool({ name: "same", description: "Same.", inputSchema, execute: () => "ok" }).inputSchema,
  );
});

// Each of these is a schema that accepted `{ question }` in 1.9.0.
const question: JsonObject = {
  type: "object",
  properties: { question: { type: "string" } },
  required: ["question"],
};
it.each<JsonObject>([
  {},
  { description: "What to ask" },
  { title: "Ask", $schema: "https://json-schema.org/draft/2020-12/schema" },
  { $ref: "#/$defs/ask", $defs: { ask: question } },
  { required: ["question"] },
  { additionalProperties: true },
  { additionalProperties: { type: "string" } },
  { patternProperties: { "^q": { type: "string" } } },
  { not: { type: "object", required: ["answer"] } },
  { if: { type: "object" }, then: question, else: { type: "null" } },
  { definitions: { ask: question } },
  { dependentSchemas: { other: question } },
  { dependentRequired: { other: ["question"] } },
  { propertyNames: { type: "string" } },
  { contains: { type: "string" } },
  { prefixItems: [{ type: "string" }] },
  { minProperties: 1 },
  { anyOf: [question] },
  question,
])("keeps a JSON Schema as it is (%#)", async (inputSchema) => {
  expect(specialist(inputSchema).inputSchema).toBe(inputSchema);
  expect(await call(inputSchema, { question: "How much?" })).toBe("One answer.");
});
