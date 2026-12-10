// A governed agent process around one model call, against an inline OpenAI reply.
import assert from "node:assert/strict";
import { test } from "node:test";
import { MODELS } from "../../_shared/models.ts";
import { replyExchange, withReplay } from "@omega/core/testing";
import { main } from "./agent-process.ts";

test("the process runs main, charges the model's tokens to its budget, and stops", async (t) => {
  t.mock.method(console, "log", () => {});
  const report = "Closed 39 of 42 new tickets.";
  const fixture = {
    exchanges: [
      replyExchange(MODELS.openai, { text: report, usage: { input: 30, output: 10 } }, { userIncludes: ["Tickets opened: 42"] })
    ]
  };
  const { result } = await withReplay(fixture, main);

  assert.equal(result.record.status, "stopped");
  assert.equal(result.value, report);
  assert.equal(result.record.spend.tokens, 40);
  assert.equal(result.error, undefined);
});
