import { describe, expect, expectTypeOf, it } from "vitest";
import { z } from "zod/v4";
import { z as zodClassic } from "zod/v3";
import {
  agent,
  createOmega,
  structuredOutput,
  type ModelProvider,
  type ModelRequest,
  type ModelResponse,
  type OmegaStandardSchemaV1
} from "./index.js";

class ScriptedModel implements ModelProvider {
  readonly supports = ["text"] as const;
  readonly requests: ModelRequest[] = [];
  constructor(readonly id: string, private readonly replies: readonly string[]) {}
  async generate(request: ModelRequest): Promise<ModelResponse> {
    this.requests.push(request);
    const reply = this.replies[this.requests.length - 1];
    if (reply === undefined) throw new Error(`no reply #${this.requests.length}`);
    return { content: reply };
  }
}

function appWith(model: ScriptedModel) {
  return createOmega({
    providers: [model],
    agents: [agent({ id: "extract", name: "Extract", instructions: "Extract the ticket.", model: model.id, tools: [] })]
  });
}

function lastUserText(request: ModelRequest): string {
  return String([...request.messages].reverse().find((message) => message.role === "user")?.content);
}

function systemText(request: ModelRequest): string {
  return String(request.messages.find((message) => message.role === "system")?.content);
}

const Ticket = z.object({
  category: z.enum(["billing", "bug", "other"]),
  priority: z.number().int().min(1).max(3)
});
const TICKET_JSON_SCHEMA = {
  type: "object",
  properties: {
    category: { type: "string", enum: ["billing", "bug", "other"] },
    priority: { type: "integer", minimum: 1, maximum: 3 }
  },
  required: ["category", "priority"],
  additionalProperties: false
};

describe("Standard Schema output contracts", () => {
  it("takes a Zod schema with its JSON Schema, shows the model the JSON Schema and types the value", async () => {
    const model = new ScriptedModel("zod-ok", ['{"category":"bug","priority":2}']);
    const result = await appWith(model).runJson("Export is broken.", {
      output: structuredOutput(Ticket, { jsonSchema: z.toJSONSchema(Ticket) })
    });

    expect(result.value).toEqual({ category: "bug", priority: 2 });
    expectTypeOf(result.value).toEqualTypeOf<{ category: "billing" | "bug" | "other"; priority: number }>();
    expect(systemText(model.requests[0]!)).toContain(JSON.stringify(TICKET_JSON_SCHEMA));
    expect(model.requests[0]!.responseFormat?.schema).toEqual(TICKET_JSON_SCHEMA);
  });

  it("checks the reply with the schema's own validate, so a refinement failure gets a repair turn", async () => {
    const Invoice = z.object({ lines: z.array(z.number()), total: z.number() })
      .refine((invoice) => invoice.lines.reduce((sum, line) => sum + line, 0) === invoice.total, { message: "total must equal the sum of lines", path: ["total"] });
    const model = new ScriptedModel("zod-refine", ['{"lines":[2,3],"total":6}', '{"lines":[2,3],"total":5}']);
    const result = await appWith(model).runJson("Invoice: 2 + 3.", {
      output: structuredOutput(Invoice, { jsonSchema: z.toJSONSchema(Invoice) })
    });

    expect(result.value).toEqual({ lines: [2, 3], total: 5 });
    expect(result.repairs).toBe(1);
    expect(lastUserText(model.requests[1]!)).toContain("Structured output failed validation: $.total: total must equal the sum of lines");
  });

  it("returns the value the schema produces, such as a transform's", async () => {
    const Amount = zodClassic.object({ cents: zodClassic.number().int() }).transform((value) => ({ usd: value.cents / 100 }));
    const model = new ScriptedModel("zod-transform", ['{"cents":4250}']);
    const result = await appWith(model).runJson("Refund 42.50.", {
      output: structuredOutput(Amount, { jsonSchema: { type: "object", properties: { cents: { type: "integer" } }, required: ["cents"], additionalProperties: false } })
    });
    expect(result.value).toEqual({ usd: 42.5 });
    expect(result.json).toEqual({ cents: 4250 });
    expectTypeOf(result.value).toEqualTypeOf<{ usd: number }>();
  });

  it("derives the JSON Schema from a library's Standard JSON Schema support, given straight as output", async () => {
    const calls: string[] = [];
    const schema = {
      "~standard": {
        version: 1 as const,
        vendor: "example",
        validate: async (value: unknown) => typeof (value as { city?: unknown }).city === "string"
          ? { value: value as { city: string } }
          : { issues: [{ message: "Expected a string", path: [{ key: "city" }] }] },
        jsonSchema: {
          input: () => ({}),
          output: (options: { target: string }) => {
            calls.push(options.target);
            return { $schema: "https://json-schema.org/draft/2020-12/schema", type: "object", properties: { city: { type: "string" } }, required: ["city"], additionalProperties: false };
          }
        }
      }
    };
    const model = new ScriptedModel("standard-json", ['{"city":7}', '{"city":"Paris"}']);
    const app = createOmega({
      providers: [model],
      agents: [agent({ id: "place", name: "Place", instructions: "Name the city.", model: model.id, tools: [], output: schema })]
    });
    const result = await app.runJson("Where is the Louvre?");

    expect(result.value).toEqual({ city: "Paris" });
    expect(calls[0]).toBe("draft-2020-12");
    expect(lastUserText(model.requests[1]!)).toContain("Structured output failed validation: $.city");
    expect(systemText(model.requests[0]!)).not.toContain("$schema");
  });

  it("refuses a schema it cannot turn into JSON Schema before any model call, naming the fix", async () => {
    const ClassicTicket = zodClassic.object({
      category: zodClassic.enum(["billing", "bug", "other"]),
      priority: zodClassic.number().int().min(1).max(3)
    });
    const model = new ScriptedModel("zod-no-json", ['{"category":"bug","priority":2}']);
    await expect(appWith(model).runJson("Ticket.", { output: ClassicTicket })).rejects.toThrow(
      "Cannot derive a JSON Schema from this zod schema: the model needs one to see the output contract. Pass it yourself with structuredOutput(schema, { jsonSchema }), " +
      'for example jsonSchema: z.toJSONSchema(schema), or z.toJSONSchema(schema, { io: "input" }) for a schema with a .transform().'
    );
    expect(() => agent({ name: "Ticket", instructions: "x", output: ClassicTicket })).toThrow(TypeError);
    expect(model.requests).toHaveLength(0);
  });

  it("falls back to the library's input JSON Schema when the output one throws, as Zod 4's does for a transform", async () => {
    const Amount = z.object({ cents: z.number().int() }).transform((value) => ({ usd: value.cents / 100 }));
    // Zod 4.x's own ~standard.jsonSchema, built from this Zod's z.toJSONSchema: the output side throws
    // "Transforms cannot be represented in JSON Schema", the input side describes the reply.
    const zod4Like = {
      "~standard": {
        ...Amount["~standard"],
        jsonSchema: {
          output: (options: { target: string }) => z.toJSONSchema(Amount, { target: options.target as "draft-2020-12" }),
          input: (options: { target: string }) => z.toJSONSchema(Amount, { target: options.target as "draft-2020-12", io: "input" })
        }
      }
    } as OmegaStandardSchemaV1<unknown, { usd: number }>;
    expect(() => z.toJSONSchema(Amount)).toThrow("Transforms cannot be represented in JSON Schema");
    const model = new ScriptedModel("zod-input-schema", ['{"cents":4250}']);
    const result = await appWith(model).runJson("Refund 42.50.", { output: zod4Like });

    expect(result.value).toEqual({ usd: 42.5 });
    const { $schema: _dialect, ...inputSchema } = z.toJSONSchema(Amount, { io: "input" }) as Record<string, unknown>;
    expect(model.requests[0]!.responseFormat?.schema).toEqual(inputSchema);
  });

  it("puts the library's own error in the TypeError when neither side of its JSON Schema support works", () => {
    const refusing = {
      "~standard": {
        version: 1 as const,
        vendor: "zod",
        validate: (value: unknown) => ({ value }),
        jsonSchema: {
          output: () => { throw new Error("Transforms cannot be represented in JSON Schema"); },
          input: () => { throw new Error("Custom types cannot be represented in JSON Schema"); }
        }
      }
    };
    expect(() => structuredOutput(refusing)).toThrow(
      "Cannot derive a JSON Schema from this zod schema (zod: Transforms cannot be represented in JSON Schema): the model needs one"
    );
    expect(() => structuredOutput(refusing)).toThrow(TypeError);
  });

  it("takes the input JSON Schema the TypeError suggests for a Zod transform", async () => {
    const Amount = z.object({ cents: z.number().int() }).transform((value) => ({ usd: value.cents / 100 }));
    const model = new ScriptedModel("zod-io-input", ['{"cents":4250}']);
    const result = await appWith(model).runJson("Refund 42.50.", {
      output: structuredOutput(Amount, { jsonSchema: z.toJSONSchema(Amount, { io: "input" }) })
    });
    expect(result.value).toEqual({ usd: 42.5 });
    expectTypeOf(result.value).toEqualTypeOf<{ usd: number }>();
  });

  it("accepts any object with a ~standard property as OmegaStandardSchemaV1", () => {
    const schema: OmegaStandardSchemaV1<unknown, { ok: boolean }> = Ticket.transform(() => ({ ok: true }));
    expect(typeof schema["~standard"].validate).toBe("function");
  });
});
