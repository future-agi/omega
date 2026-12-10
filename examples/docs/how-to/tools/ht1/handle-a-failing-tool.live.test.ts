// Handle a failing tool, live: the page's get_order on a real model. "1001" is not an order id, so
// the tool throws with a hint; the model reads the error, calls again with "A-1001", and answers.
// The failed call stays in result.toolResults for your code to log.
//
//   OMEGA_DOCS_LIVE=1 OMEGA_VERTEX_CREDS=/abs/key.json \
//     node --import tsx --test examples/docs/how-to/tools/ht1/handle-a-failing-tool.live.test.ts
import assert from "node:assert/strict";
import { test } from "node:test";
import { runAgent } from "@omega/core";
import { liveLog, liveModel, liveText } from "../../../_shared/live-model.ts";
import { getOrder } from "./handle-a-failing-tool.ts";

const live = liveModel();

test("a real model recovers from the tool's error and the failure is on record", { skip: live.skip }, async () => {
  const result = await runAgent(
    { name: "Order desk", instructions: "Look orders up with get_order, then answer in one sentence.", model: live.id!, tools: [getOrder] },
    "Where is order 1001?",
    { providers: [live.provider!] }
  );
  liveLog(`model: ${live.label}`);
  for (const call of result.toolResults) liveLog(`${call.ok ? "ok" : "failed"}: ${call.name} -> ${call.ok ? JSON.stringify(call.content) : call.error}`);
  liveLog(`answer: ${liveText(result.content)}`);
  const failed = result.toolResults.filter((call) => !call.ok);
  assert.ok(failed.length >= 1, "the first call failed");
  assert.match(String(failed[0]!.error), /No order 1001/);
  assert.ok(result.toolResults.some((call) => call.ok), "a later call succeeded");
  assert.match(liveText(result.content), /shipped/i);
});
