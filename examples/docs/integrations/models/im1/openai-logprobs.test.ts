// The "Logprobs and included results" section of the OpenAI page, against a fake Responses server.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./openai-logprobs.ts";

test("openai logprobs: the page's call reads logprobs and file_search results", async () => {
  let body: Record<string, unknown> = {};
  const result = await main(async (_url, init) => {
    body = JSON.parse(String(init?.body)) as Record<string, unknown>;
    return Response.json({
      id: "resp_1", object: "response", status: "completed", model: "gpt-5.4-mini",
      output: [
        { type: "file_search_call", id: "fs_1", status: "completed", queries: ["rotate key"], results: [{ file_id: "file-1", filename: "keys.md", score: 0.82, text: "Rotate a key from Settings." }] },
        { type: "message", id: "msg_1", role: "assistant", status: "completed", content: [{
          type: "output_text", text: "From Settings.", annotations: [],
          logprobs: [{ token: "From", logprob: -0.05, bytes: [70], top_logprobs: [] }, { token: " Settings.", logprob: -0.3, bytes: [32], top_logprobs: [] }]
        }] }
      ]
    });
  });
  assert.deepEqual(body.include, ["message.output_text.logprobs", "file_search_call.results"]);
  assert.equal(result.text, "From Settings.");
  assert.deepEqual(result.tokens, [{ token: "From", logprob: -0.05, topLogprobs: [] }, { token: " Settings.", logprob: -0.3, topLogprobs: [] }]);
  assert.deepEqual(result.results, [{ fileId: "file-1", filename: "keys.md", score: 0.82, textPreview: "Rotate a key from Settings." }]);
});
