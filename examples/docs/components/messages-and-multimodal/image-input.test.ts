// The image part reaches OpenAI's Responses API as an input_image with its URL and detail, after the
// text part, in the same user message.
import assert from "node:assert/strict";
import { test } from "node:test";
import { MODELS } from "../../_shared/models.ts";
import { replyExchange, withReplay } from "@omega/core/testing";
import { ANSWER, main as output } from "./image-input-output.ts";
import { main } from "./image-input.ts";

test("text and image parts become one user message with two parts", async (t) => {
  t.mock.method(console, "log", () => {});
  const { result, requests } = await withReplay({ exchanges: [replyExchange(MODELS.openai, { text: ANSWER })] }, () => main());
  assert.equal(result.content, ANSWER);
  assert.equal(requests[0]!.body.instructions, "Answer from the image only.");
  assert.deepEqual(requests[0]!.body.input, [{
    role: "user",
    content: [
      { type: "input_text", text: "What is the total on this receipt?" },
      { type: "input_image", image_url: "https://example.com/receipt.png", detail: "high" }
    ]
  }]);
});

test("the output script prints the answer and the message as sent", async () => {
  assert.deepEqual(await output(), [
    `answer: ${ANSWER}`,
    "input sent to https://api.openai.com/v1/responses:",
    "[",
    "  {",
    '    "role": "user",',
    '    "content": [',
    "      {",
    '        "type": "input_text",',
    '        "text": "What is the total on this receipt?"',
    "      },",
    "      {",
    '        "type": "input_image",',
    '        "image_url": "https://example.com/receipt.png",',
    '        "detail": "high"',
    "      }",
    "    ]",
    "  }",
    "]"
  ]);
});
