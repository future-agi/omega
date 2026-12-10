// The run waits on the person's decision, and a run can be cancelled while it waits.
import assert from "node:assert/strict";
import { test } from "node:test";
import type { ToolApprovalRequest } from "@omega/core";
import { replyExchange, withReplay } from "@omega/core/testing";
import { createReviewQueue, main } from "./ask-a-person.ts";

const MODEL = "openai:gpt-4o-mini";
const CALL = replyExchange(MODEL, {
  id: "01",
  toolCalls: [{ id: "call_01", name: "wire_money", arguments: { supplier: "Acme", amountUsd: 1200 } }]
});

test("nothing runs until the person decides; then the call goes ahead", async () => {
  const asked: ToolApprovalRequest[] = [];
  let settled = false;
  const queue = createReviewQueue((request) => asked.push(request));
  const { result } = await withReplay(
    { exchanges: [CALL, replyExchange(MODEL, { id: "02", text: "Paid Acme $1,200." })] },
    async () => {
      const run = main(queue).finally(() => {
        settled = true;
      });
      while (asked.length === 0) await new Promise((resolve) => setTimeout(resolve, 5));
      await new Promise((resolve) => setTimeout(resolve, 20));
      assert.equal(settled, false, "the run is still waiting on the person");
      queue.decide(asked[0]!.id, { approved: true, reviewerId: "controller-on-duty" });
      return run;
    }
  );
  assert.deepEqual(result.toolResults[0]!.content, { supplier: "Acme", paidUsd: 1200 });
  assert.equal(asked[0]!.reason, "Tool risk is critical; approval threshold is high.");
});

test("aborting the run while the approval is pending rejects the run; the call never runs", async () => {
  const controller = new AbortController();
  const queue = createReviewQueue(() => controller.abort());
  await assert.rejects(withReplay({ exchanges: [CALL] }, () => main(queue, controller.signal)));
});
