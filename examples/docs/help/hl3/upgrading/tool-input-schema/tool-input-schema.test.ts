// The upgrade pair for the inputSchema check: a tool object whose schema sits under `parameters`
// (the OpenAI style) is now refused when the app registers it. before.ts is such a tool; after.ts
// renames the field and defines the tool with tool(). The last test is the JavaScript hazard:
// tool() with `parameters` registers, with a schema that allows no arguments at all.
import assert from "node:assert/strict";
import { test } from "node:test";
import { agent, createOmega, tool } from "@omega/core";
import { main as after } from "./after.ts";
import { main as before } from "./before.ts";
import { orderModel } from "./order-model.ts";

test("before.ts: createOmega throws at registration, before any model call", async () => {
  const model = orderModel();
  await assert.rejects(before(model), {
    message: "Tool lookup_order has no inputSchema (did you mean inputSchema instead of parameters?)"
  });
  assert.deepEqual(model.requests, [], "the model was never called");
});

test("after.ts: the tool registers, the model's call is validated and runs", async () => {
  const model = orderModel();
  const { answer, calls } = await after(model);
  assert.equal(calls.length, 1);
  assert.equal(calls[0]!.name, "lookup_order");
  assert.equal(calls[0]!.ok, true);
  assert.deepEqual(calls[0]!.content, { id: "A-42", status: "shipped" });
  assert.equal(answer, "Order A-42 has shipped.");
  assert.deepEqual(model.requests, [1, 2]);
});

test("tool() with parameters instead of inputSchema registers, and every argument is refused", async () => {
  const ran: unknown[] = [];
  const lookupOrder = tool({
    name: "lookup_order",
    description: "Look up an order by id.",
    parameters: { type: "object", properties: { id: { type: "string" } }, required: ["id"] },
    execute: (input: { id: string }) => (ran.push(input), { id: input.id, status: "shipped" })
  } as never); // what JavaScript code passes; TypeScript refuses the unknown `parameters` key
  assert.deepEqual(lookupOrder.inputSchema, { type: "object", properties: {}, additionalProperties: false });

  const model = orderModel();
  const support = agent({ id: "support", name: "Support", instructions: "Look the order up.", model: model.id });
  const app = createOmega({ providers: [model], tools: [lookupOrder], agents: [support] });
  const result = await app.run("support", "Where is order A-42?").catch((error: unknown) => error);

  assert.ok(!(result instanceof Error), "registration does not throw");
  const calls = (result as Awaited<ReturnType<typeof app.run>>).toolResults;
  assert.equal(calls[0]!.ok, false);
  assert.equal(
    calls[0]!.error,
    "Invalid input for lookup_order: input.id is not an allowed property. The tool takes no fields. Fix the arguments and call the tool again."
  );
  assert.deepEqual(ran, [], "the tool body never ran");
});
