// The ported Zod schema: the model receives it as JSON Schema, a call with a wrong type is refused
// before execute runs and the model reads why, and an optional field can be left out.
import assert from "node:assert/strict";
import { test } from "node:test";
import { withReplay } from "@omega/core/testing";
import { SEARCH } from "./replies.ts";
import { main as output } from "./search-schema-output.ts";
import { main, searchDatabase } from "./search-schema.ts";

test("a call with limit as a string never reaches execute; the retry without it succeeds", async (t) => {
  t.mock.method(console, "log", () => {});
  const calls: { query: string; limit?: number }[] = [];
  const original = searchDatabase.execute;
  t.mock.method(searchDatabase, "execute", (input: { query: string; limit?: number }, context: never) => {
    calls.push(input);
    return original(input, context);
  });
  const { result, requests } = await withReplay({ exchanges: SEARCH }, main);

  assert.equal(calls.length, 1, "only the valid call ran");
  assert.equal(calls[0]!.query, "Ada");
  assert.equal(calls[0]!.limit, undefined);
  assert.equal(result.toolResults[0]!.ok, false);
  assert.match(result.toolResults[0]!.error ?? "", /^Invalid input for search_database: .*limit.*Fix the arguments and call the tool again\.$/);
  assert.equal(result.toolResults[1]!.content, "Found 10 results for 'Ada'");
  assert.match(requests[1]!.view.toolResults[0]!.output, /Invalid input for search_database/);
});

test("the model receives the schema as written: descriptions, one required key, no extra keys", async (t) => {
  t.mock.method(console, "log", () => {});
  const { requests } = await withReplay({ exchanges: SEARCH }, main);
  const tool = (requests[0]!.body.tools as { name: string; parameters: Record<string, unknown> }[])[0]!;
  assert.equal(tool.name, "search_database");
  assert.deepEqual(tool.parameters.required, ["query"]);
  assert.equal(tool.parameters.additionalProperties, false);
  assert.deepEqual(tool.parameters.properties, {
    query: { type: "string", description: "Search terms to look for" },
    limit: { type: "integer", description: "Maximum number of results to return" }
  });
});

test("the output script prints the refusal, then the result", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  await output();
  assert.deepEqual(log.mock.calls.map((call) => call.arguments), [
    [
      "search_database ok=false Invalid input for search_database: input.limit must be a integer. " +
        "Fix the arguments and call the tool again."
    ],
    ["search_database ok=true Found 10 results for 'Ada'"]
  ]);
});
