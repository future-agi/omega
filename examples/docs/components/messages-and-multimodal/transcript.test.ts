// The first run's transcript holds the system message, the user turn, the tool call, its result and
// the answer. Replayed as history, the tool turn reaches OpenAI as a function_call item and its
// function_call_output. The system message is rebuilt from the agent on every run, so a history that
// keeps it sends the instructions twice.
import assert from "node:assert/strict";
import { test } from "node:test";
import { runAgent } from "@omega/core";
import { MODELS } from "../../_shared/models.ts";
import { replyExchange, withReplay } from "@omega/core/testing";
import { recorded, run } from "./transcript-output.ts";
import { main } from "./transcript.ts";

const INSTRUCTIONS = "Look up orders and answer briefly.";

test("the transcript, and the history that continues it", async () => {
  const { lines, requests, answer } = await run();
  assert.deepEqual(lines, [
    `system     ${INSTRUCTIONS}`,
    "user       Where is order A-1001?",
    'assistant  toolCalls: look_up_order {"orderId":"A-1001"} (id call_01)',
    'tool       look_up_order, toolCallId call_01: {"orderId":"A-1001","status":"shipped"}',
    "assistant  Order A-1001 has shipped."
  ]);
  assert.equal(answer, "Yes: it has shipped, so it has left the warehouse.");

  const continued = requests[2]!;
  assert.equal(continued.body.instructions, INSTRUCTIONS);
  const input = continued.body.input as { type?: string; role?: string; call_id?: string }[];
  assert.deepEqual(
    input.map((item) => item.type === "message" || item.role !== undefined ? `message:${item.role}` : `${item.type}:${item.call_id}`),
    ["message:user", "function_call:call_01", "function_call_output:call_01", "message:assistant", "message:user"]
  );
  assert.deepEqual(continued.view.messages.at(-1), { role: "user", text: "Has it left the warehouse?" });
});

test("keeping the system message in history sends the instructions twice", async () => {
  const exchanges = [replyExchange(MODELS.openai, { text: "Yes." })];
  const { requests } = await withReplay({ exchanges }, () =>
    runAgent(
      { name: "Support", instructions: INSTRUCTIONS, model: MODELS.openai },
      { input: "Has it shipped?", history: [{ role: "system", content: INSTRUCTIONS }] }
    )
  );
  assert.equal(requests[0]!.body.instructions, `${INSTRUCTIONS}\n\n${INSTRUCTIONS}`);
});

test("main() returns both runs", async () => {
  const { result } = await withReplay({ exchanges: recorded() }, () => main());
  assert.equal(result.first.content, "Order A-1001 has shipped.");
  assert.equal(result.first.toolResults[0]!.ok, true);
  assert.equal(result.second.messages.at(-1)!.role, "assistant");
});
