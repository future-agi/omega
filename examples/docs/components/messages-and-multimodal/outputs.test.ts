// Pins the lines the Messages and multimodal page's new output blocks show.
import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { ANSWER, main as history } from "./history-output.ts";
import { main as toolMedia } from "./tool-media-output.ts";

function logged(t: TestContext): () => string[] {
  const log = t.mock.method(console, "log", () => {});
  return () => log.mock.calls.map((call) => String(call.arguments[0]));
}

test("history-output.ts", async (t) => {
  const lines = logged(t);
  await history();
  assert.deepEqual(lines(), [
    ANSWER,
    'openai instructions: "Help with account problems.\\n\\nThe customer is on the Pro plan."',
    "openai input:        user: My export failed.",
    "openai input:        assistant: Which format were you exporting to?",
    "openai input:        user: CSV, about 2 GB.",
    ANSWER,
    "gemini messages:     system: Help with account problems.",
    "gemini messages:     system: The customer is on the Pro plan.",
    "gemini messages:     user: My export failed.",
    "gemini messages:     assistant: Which format were you exporting to?",
    "gemini messages:     user: CSV, about 2 GB."
  ]);
});

test("tool-media-output.ts", async (t) => {
  const lines = logged(t);
  await toolMedia();
  assert.deepEqual(lines(), [
    "Yes, up 12%.",
    'tool returned: {"shown":true}, media: 1 image',
    'sent to the model: input_text {"shown":true}',
    "sent to the model: input_image data:image/png;base64,iVBORw0KGg..."
  ]);
});
