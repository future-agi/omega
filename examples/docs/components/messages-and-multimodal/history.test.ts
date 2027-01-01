// History goes between the system prompt and the new turn. Each vendor route sends the developer
// message with the instructions: in Responses `instructions`, as a Chat Completions system message,
// and in Anthropic's top-level `system`, where the default prompt caching marks it with cache_control.
import assert from "node:assert/strict";
import { test } from "node:test";
import { MODELS } from "../../_shared/models.ts";
import { replyExchange, withReplay } from "@omega/core/testing";
import { main } from "./history.ts";

const ANSWER = "Pro exports over 1 GB run in the background; check your email for the file.";

test("the transcript, in order, on each wire", async (t) => {
  t.mock.method(console, "log", () => {});
  const views = [];
  for (const vendor of ["openai", "google", "anthropic"] as const) {
    const { result, requests } = await withReplay(
      { exchanges: [replyExchange(MODELS[vendor], { text: ANSWER })] },
      () => main(MODELS[vendor]),
    );
    assert.equal(result.content, ANSWER);
    views.push(requests[0]!);
  }
  const [responses, chat, anthropic] = views;
  assert.equal(
    responses!.body.instructions,
    "Help with account problems.\n\nThe customer is on the Pro plan.",
  );
  assert.deepEqual(
    (responses!.body.input as { role: string }[]).map((m) => m.role),
    ["user", "assistant", "user"],
  );
  assert.deepEqual(
    (chat!.body.messages as { role: string; content: string }[]).map(
      (m) => `${m.role}: ${m.content}`,
    ),
    [
      "system: Help with account problems.",
      "system: The customer is on the Pro plan.",
      "user: My export failed.",
      "assistant: Which format were you exporting to?",
      "user: CSV, about 2 GB.",
    ],
  );
  assert.deepEqual(anthropic!.body.system, [
    {
      type: "text",
      text: "Help with account problems.\n\nThe customer is on the Pro plan.",
      cache_control: { type: "ephemeral", ttl: "5m" },
    },
  ]);
  assert.deepEqual(
    anthropic!.view.messages.map((m) => m.role),
    ["user", "assistant", "user"],
  );
});
