// Every field of the request the handler receives.
import assert from "node:assert/strict";
import { test } from "node:test";
import { replyExchange, withReplay } from "@omega/core/testing";
import { main } from "./request.ts";

const MODEL = "openai:gpt-4o-mini";

test("the request names the call, carries the validated arguments, the reason, the risk and the annotations", async () => {
  const { result } = await withReplay(
    {
      exchanges: [
        replyExchange(MODEL, {
          id: "01",
          toolCalls: [{ id: "call_01", name: "refund", arguments: { orderId: "A-7", amountUsd: 30 } }]
        }),
        replyExchange(MODEL, { id: "02", text: "Refunded $30." })
      ]
    },
    main
  );
  const request = result[0]!;
  assert.match(request.id, /^approval/);
  assert.equal(request.toolName, "refund");
  assert.equal(request.callId, "call_01");
  assert.deepEqual(request.arguments, { orderId: "A-7", amountUsd: 30 });
  assert.equal(request.reason, "Tool risk is medium; approval threshold is medium.");
  assert.equal(request.risk, "medium");
  assert.deepEqual(request.annotations, { risk: "medium", approval: { mode: "on-risk" } });
});
