// The same agent on two vendors, each against its own recorded wire format.
import assert from "node:assert/strict";
import { test } from "node:test";
import { withDefaultServerTools, withReplay } from "../../_shared/replay-fetch.ts";
import { main } from "./switch-provider.ts";

test("changing only the model string moves the agent to another vendor's API", async (t) => {
  t.mock.method(console, "log", () => {});
  const { result, requests } = await withReplay([withDefaultServerTools("anthropic/tool-call"), "google/tool-call"], main);

  assert.equal(result.onAnthropic.content, "27 + 15 = 42.");
  assert.equal(result.onGemini.content, "27 + 15 = 42.");
  assert.deepEqual(
    requests.map((request) => request.url),
    [
      "https://api.anthropic.com/v1/messages",
      "https://api.anthropic.com/v1/messages",
      "https://generativelanguage.googleapis.com/v1beta/openai/chat/completions",
      "https://generativelanguage.googleapis.com/v1beta/openai/chat/completions"
    ]
  );
  assert.deepEqual(requests.map((request) => request.view.tools), [["add", "web_search", "web_fetch"], ["add", "web_search", "web_fetch"], ["add"], ["add"]]);
});
