// The tools page, live: the failure example's tools on a real model. A throwing tool becomes an error
// result the model reads, and the run goes on. refund_order is registered on the run but not in the
// agent's tools list, so it is never offered: the model cannot run it.
//
//   OMEGA_DOCS_LIVE=1 OMEGA_VERTEX_CREDS=/abs/path/key.json \
//     node --import tsx --test examples/docs/components/tools/tools.live.test.ts
import assert from "node:assert/strict";
import { test } from "node:test";
import { modelProviderDeclaration, runAgent, type ModelProvider } from "@omega/core";
import { liveLog, liveModel, liveText } from "../../_shared/live-model.ts";
import { getOrder, refundOrder } from "./failure.ts";

const live = liveModel();

test("a real model reads a tool's error, carries on, and is never offered the unlisted tool", { skip: live.skip }, async () => {
  // A wrapper that records the tool names each model request offered, then passes the call on.
  const offered: string[][] = [];
  const inner = live.provider!;
  const provider: ModelProvider = {
    id: inner.id,
    supports: inner.supports,
    ...modelProviderDeclaration(inner),
    generate: (request) => {
      offered.push(request.tools.map((each) => each.name));
      return inner.generate(request);
    }
  };
  const result = await runAgent(
    {
      name: "Order desk",
      instructions: "Look orders up with get_order. Refund only orders that exist.",
      model: live.id!,
      tools: [getOrder]
    },
    "Check orders A-404 and A-1, and refund A-1.",
    { providers: [provider], tools: [refundOrder] }
  );

  liveLog(`model: ${live.label}`);
  for (const call of result.toolResults) {
    liveLog(`${call.id} ${call.name} ok=${call.ok}${call.ok ? "" : ` error=${call.error}`}`);
  }
  liveLog(`offered per request: ${offered.map((names) => `[${names.join(", ")}]`).join(" ")}`);
  liveLog(`answer: ${result.content}`);
  const failed = result.toolResults.find((call) => call.name === "get_order" && !call.ok);
  assert.ok(failed, "the lookup of A-404 failed");
  assert.match(String(failed.error), /Order A-404 not found/);
  assert.ok(result.toolResults.some((call) => call.name === "get_order" && call.ok));
  assert.ok(offered.length >= 2, "at least the tool turn and the answer turn went to the model");
  assert.ok(offered.every((names) => names.includes("get_order") && !names.includes("refund_order")), "refund_order was never offered");
  assert.ok(!result.toolResults.some((call) => call.name === "refund_order" && call.ok), "refund_order never ran");
  assert.match(liveText(result.content), /A-404/);
});
