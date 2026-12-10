// `journal`: a retried run with the same runId replays the journaled tool call instead of repeating it.
import assert from "node:assert/strict";
import { test } from "node:test";
import { withReplay, type ReplayExchange } from "@omega/core/testing";
import { answer, callTools } from "../../replies.ts";
import { main } from "./journal.ts";

test("the card is charged once: the retry replays the journaled result", async () => {
  const vendorError: ReplayExchange = {
    request: { url: "https://api.openai.com/v1/responses" },
    response: { status: 400, json: { error: { message: "bad request", type: "invalid_request_error" } } }
  };
  const charge = (reply: string) => callTools([{ id: "call_01", name: "charge_card", arguments: { amountUsd: 20 } }], reply);
  const exchanges = [charge("01"), vendorError, charge("03"), answer("Charged 20 dollars.", "04")];
  const { result } = await withReplay({ exchanges }, main);

  assert.match(String(result.firstTry), /^Error: Model provider openai:gpt-4o-mini failed: 400 /);
  assert.equal(result.retry.content, "Charged 20 dollars.");
  assert.equal(result.charges, 1);
  assert.equal(result.retry.toolResults[0]!.metadata?.replayed, true);
});
