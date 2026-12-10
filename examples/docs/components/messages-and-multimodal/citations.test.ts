// A search_result part reaches Anthropic as a search_result block with citations on, both in the user's
// message and inside a tool result; the output script prints both blocks as sent.
import assert from "node:assert/strict";
import { test } from "node:test";
import { MODELS } from "../../_shared/models.ts";
import { replyExchange, withReplay } from "@omega/core/testing";
import { ANSWER, main as output } from "./citations-output.ts";
import { main } from "./citations.ts";

const BLOCK = {
  type: "search_result",
  source: "https://example.com/refunds",
  title: "Refund policy",
  content: [{ type: "text", text: "Refunds are paid within 14 days." }],
  citations: { enabled: true }
};

test("the search_result goes out as a block in the user message and in the tool result", async (t) => {
  t.mock.method(console, "log", () => {});
  const { result, requests } = await withReplay({
    exchanges: [
      replyExchange(MODELS.anthropic, { toolCalls: [{ id: "toolu_01", name: "lookup", arguments: {} }] }),
      replyExchange(MODELS.anthropic, { text: ANSWER })
    ]
  }, () => main());
  assert.equal(result.content, ANSWER);
  const messages = requests[1]!.body.messages as { role: string; content: { type: string; content?: unknown }[] }[];
  assert.deepEqual(messages[0]!.content[1], BLOCK);
  assert.deepEqual(messages[2]!.content[0]!.content, [{ type: "text", text: "{\"found\":1}" }, BLOCK]);
});

test("the output script prints the answer and both blocks", async () => {
  const lines = await output();
  assert.equal(lines[0], `answer: ${ANSWER}`);
  assert.equal(lines.filter((line) => line.includes('"type": "search_result"')).length, 2);
});
