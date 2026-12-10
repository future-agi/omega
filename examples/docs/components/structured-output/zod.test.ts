// A Zod schema as the contract: its JSON Schema reaches the model, and Zod's own check (a refinement
// the JSON Schema cannot express) sends a reply back for repair. Given straight to `output`, the
// repository's Zod 3.25 schema is refused before any model call, because it gives no JSON Schema.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { agent, createOmega } from "@omega/core";
import { z } from "zod/v4";
import { withReplay } from "@omega/core/testing";
import { reply } from "./replies.ts";
import { main } from "./zod.ts";

test("the reply passes the JSON Schema, Zod's refinement refuses it, and the repaired reply is returned", async () => {
  const exchanges = [
    reply('{"orderId":"A-1042","lines":[1250,3000],"totalCents":4000}', "01"),
    reply('{"orderId":"A-1042","lines":[1250,3000],"totalCents":4250}', "02")
  ];
  const { result, requests } = await withReplay({ exchanges }, main);

  assert.deepEqual(result, { refund: { orderId: "A-1042", lines: [1250, 3000], totalCents: 4250 }, repairs: 1 });
  assert.match(requests[0]!.view.system, /Description: The refund to issue, in US cents\./);
  assert.match(requests[0]!.view.system, /"orderId":\{"type":"string","pattern":"\^A-\\\\d\+\$"\}/, "Zod's JSON Schema is the contract");
  assert.doesNotMatch(requests[0]!.view.system, /\$schema/);
  assert.equal(
    requests[1]!.view.messages.at(-1)!.text.split("\n")[0],
    "Your last reply was rejected: Structured output failed validation: $.totalCents: totalCents must equal the sum of lines"
  );
  const format = (requests[0]!.body.text as { format: { strict: boolean; schema: { properties: Record<string, unknown> } } }).format;
  assert.equal(format.strict, true, "the closed, all-required object goes out in strict mode");
  assert.deepEqual(format.schema.properties.lines, { type: "array", items: { type: "integer", exclusiveMinimum: 0, maximum: 9007199254740991 } });
});

test("Zod 4.6 gives a Standard JSON Schema, so straight to output works; a schema without one is refused, as the page says", async () => {
  const Refund = z.object({ orderId: z.string(), totalCents: z.number().int() });
  const standard = Refund["~standard"] as unknown as Record<string, unknown>;
  assert.ok(standard.jsonSchema !== undefined, "Standard JSON Schema is present on Zod 4.6");

  const withoutJsonSchema = {
    "~standard": {
      version: 1 as const,
      vendor: "zod",
      validate: (value: unknown) => ({ value })
    }
  };

  let calls = 0;
  const provider = {
    id: "openai:gpt-4o-mini",
    supports: ["text" as const],
    async generate() {
      calls += 1;
      return { content: '{"orderId":"A-1","totalCents":1}' };
    }
  };
  const refusal = /^Cannot derive a JSON Schema from this zod schema: the model needs one to see the output contract\. Pass it yourself with structuredOutput\(schema, \{ jsonSchema \}\)/;
  const app = createOmega({ providers: [provider], agents: [agent({ name: "Refunds", instructions: "Read the refund request.", model: provider.id })] });
  await assert.rejects(app.runJson("Refund order A-1.", { output: withoutJsonSchema }), (error: Error) => error instanceof TypeError && refusal.test(error.message));
  assert.throws(() => agent({ name: "Refunds", instructions: "x", model: provider.id, output: withoutJsonSchema }), TypeError);
  assert.equal(calls, 0, "refused before any model call");

  const direct = await app.runJson("Refund order A-1.", { output: Refund });
  assert.deepEqual(direct.value, { orderId: "A-1", totalCents: 1 });
  assert.equal(calls, 1);

  // The page states that boundary: straight to output needs the library's own JSON Schema, and Zod 3.25 needs jsonSchema.
  const page = readFileSync(new URL("../../../../docs/public-docs/components/structured-output.md", import.meta.url), "utf8");
  const start = page.indexOf("\n## Zod and Standard Schema");
  const straight = page.slice(start, page.indexOf("<!-- include:", start)).split("\n").find((line) => line.includes("straight to `output`")) ?? "";
  assert.match(straight, /Zod 4\.5/, "the page names a Zod release that works straight");
  assert.match(straight, /Zod 3\.25 does not/, "and says Zod 3.25 does not");
});
