// Provider portability page: the same agent runs on three vendors. Each vendor receives its own wire
// format at its own URL, and every request carries the same instructions and the same tool.
import assert from "node:assert/strict";
import { test } from "node:test";
import { withReplay } from "@omega/core/testing";
import { main } from "./portability.ts";
import { ANSWER, PORTABILITY_EXCHANGES, VENDORS } from "./portability-replies.ts";

test("one agent, three vendors: only the model string changes", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const { result, requests } = await withReplay({ exchanges: PORTABILITY_EXCHANGES }, main);

  // Three wire formats, three hosts, one agent.
  assert.deepEqual(
    requests.filter((_, index) => index % 2 === 0).map((request) => [new URL(request.url).host, request.view.wire]),
    [
      ["api.openai.com", "responses"],
      ["api.anthropic.com", "anthropic-messages"],
      ["api.groq.com", "chat-completions"]
    ]
  );
  // The vendor receives the bare model name, not the `vendor:` prefix.
  assert.deepEqual(
    requests.filter((_, index) => index % 2 === 0).map((request) => request.view.model),
    ["gpt-4o-mini", "claude-sonnet-4-6", "openai/gpt-oss-120b"]
  );
  // The tool ran in-process on every vendor, with the same result.
  for (const run of result) {
    assert.equal(run.content, ANSWER);
    assert.deepEqual(run.toolResults.map((r) => [r.name, r.ok]), [["lookup_order", true]]);
  }
  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), VENDORS.map((model) => `${model}: ${ANSWER}`));
});
