// Pins what each route sends for imageDetail: Responses sends a level only when the part sets one and
// sends "original" as "auto" unless the model or the route supports it; Chat Completions sends nothing without
// imageDetailPolicy, and "standard" maps "original" to "auto"; Anthropic never sends one.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./image-detail.ts";

test("the detail each route puts on the wire", async () => {
  assert.deepEqual(await main(), [
    "imageDetail:                                                  (unset)   high      original",
    "openai:gpt-6-luna                                             none      high      original",
    "structuredResponsesModel, supportsOriginalImageDetail: true   none      high      original",
    "chatCompletionsModel                                          none      none      none",
    "chatCompletionsModel, imageDetailPolicy: \"standard\"           none      high      auto",
    "chatCompletionsModel, imageDetailPolicy: \"original\"           none      high      original",
    "anthropic:claude-sonnet-4-6                                   none      none      none"
  ]);
});
