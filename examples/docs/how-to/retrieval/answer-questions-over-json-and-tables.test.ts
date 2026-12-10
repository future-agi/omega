// Questions over rows and JSON with no key and no network: a scripted model stands in for a real one.
import assert from "node:assert/strict";
import { scriptedModel } from "@omega/core/testing";
import { JsonQueryError } from "@omega/core";
import { askJson, createCityAnswerer, main } from "./answer-questions-over-json-and-tables.js";

const PLAN = '{"sortBy":[{"column":"people","order":"desc"}],"limit":1,"select":["city"]}';

/** The two replies a real model would give: the plan, then the answer. */
const replies = () => scriptedModel({ turns: [`\`\`\`json\n${PLAN}\n\`\`\``, "Tokyo has the most people."] });

async function example() {
  return main(replies());
}

if (process.argv.includes("--example")) {
  await example();
} else {
const { test } = await import("node:test");

const output = [
  `plan: ${PLAN}`,
  'rows: [["Tokyo"]]',
  "answer: Tokyo has the most people.",
  "attempts: 1",
];

test("the chain runs the model's plan over the rows and answers from them", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const result = await example();
  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), output);
  assert.deepEqual(result.columns, ["city"]);
  assert.equal(result.truncated, false);
});

test("a plan that names a column the table lacks is retried with a code only", async () => {
  const model = scriptedModel({ turns: ['{"select":["mayor"]}', '{"select":["city"],"limit":1}', "Tokyo."] });
  const result = await createCityAnswerer(model).ask("Name a city.");
  assert.equal(result.attempts, 2);
  assert.match(JSON.stringify(model.requests[1]?.messages), /refusal: unknown_column/);
});

test("a plan that stays refused ends as attempts_exhausted without the question", async () => {
  const model = scriptedModel({ turns: ['{"select":["mayor"]}', '{"select":["mayor"]}'] });
  await assert.rejects(createCityAnswerer(model).ask("Who is the mayor of Tokyo?"), (error: unknown) => {
    assert.ok(error instanceof JsonQueryError);
    assert.equal(error.code, "attempts_exhausted");
    assert.doesNotMatch(error.message, /mayor|Tokyo/);
    return true;
  });
});

test("a JSON question runs the model's JSONPath", async (t) => {
  t.mock.method(console, "log", () => {});
  const result = await askJson(scriptedModel({ turns: ['{"path":"$.store.bicycle.price"}', "19."] }));
  assert.equal(result.path, "$.store.bicycle.price");
  assert.deepEqual(result.matches, [19]);
});
}
