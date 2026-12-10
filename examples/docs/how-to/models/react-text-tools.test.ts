// Pins what the "Check that it works" command prints on the text-tool-calling how-to
// (docs/public-docs/how-to/models/use-tools-with-models-without-tool-calling.md).
import assert from "node:assert/strict";
import { test } from "node:test";
import { withTextToolCalling } from "@omega/core";
import { main, scriptedLocalModel } from "./react-text-tools.ts";

test("the scripted model calls the tool as text and the run ends with the answer", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const result = await main();
  assert.equal(result.content, "One widget costs $10.");
  assert.deepEqual(log.mock.calls.map((call) => call.arguments), [["One widget costs $10."]]);
});

test("a reply with no ReAct labels fails with a code, after the retries", async () => {
  const model = withTextToolCalling(scriptedLocalModel(["hello", "hello", "hello"]));
  const request = { agent: {}, messages: [{ role: "user", content: "hi" }], tools: [{ name: "lookup_price", description: "d", inputSchema: {} }], modalities: ["text"] };
  await assert.rejects(() => model.generate(request as never), (error: Error & { code?: string }) => error.name === "ReActParseError" && error.code === "no_action_or_final");
});
