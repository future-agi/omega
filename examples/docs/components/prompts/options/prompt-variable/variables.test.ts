// Declared and inferred variables, coercion, defaults, and the two render errors.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main, namedValues } from "./variables.ts";

test("variables are declared or inferred, rendered with coercion and defaults, and checked", async () => {
  const { variables, rendered, missing, badNumber } = await main();

  assert.deepEqual(variables, [
    { name: "context", type: "json", required: false },
    { name: "plan", type: "string", required: false, description: "The customer's billing plan", defaultValue: "free" },
    { name: "seats", type: "number", required: true },
    { name: "ticket", type: "string", required: true },
    { name: "urgent", type: "boolean", required: false }
  ]);
  assert.equal(rendered.rendered, 'free plan, 12 seats, urgent: true. {"orderId":"A-1042"}\nWhere is my invoice?');
  assert.deepEqual(rendered.values, { context: { orderId: "A-1042" }, plan: "free", seats: 12, ticket: "Where is my invoice?", urgent: true });
  assert.deepEqual(rendered.defaultedVariables, ["plan"]);
  assert.equal(missing, "Missing required prompt variables: ticket");
  assert.equal(badNumber, "Prompt variable 'seats' must be a number.");
});

test("a plain map whose only key is `values` is read as a PromptRenderInput", async () => {
  const { lost, kept } = await namedValues();
  assert.equal(lost, "Missing required prompt variables: values", "the string is not taken as the variable");
  assert.equal(kept, "Our values: speed, care");
});
