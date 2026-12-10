// Define a validated tool, live: the page's quote desk on a real model. "Widgets" is not in the
// sku enum, so a real model either sends "widget" or is refused by the schema and calls again;
// either way the tool runs once with valid arguments and the price is right.
//
//   OMEGA_DOCS_LIVE=1 OMEGA_VERTEX_CREDS=/abs/key.json \
//     node --import tsx --test examples/docs/how-to/tools/ht1/define-a-validated-tool.live.test.ts
import assert from "node:assert/strict";
import { test } from "node:test";
import { runAgent } from "@omega/core";
import { liveLog, liveModel, liveText } from "../../../_shared/live-model.ts";
import { quoteDesk } from "./define-a-validated-tool.ts";

const live = liveModel();

test("a real model's call passes the schema, and the quote is 37.5", { skip: live.skip }, async () => {
  const desk = { ...quoteDesk, spec: { ...quoteDesk.spec, model: live.id! } };
  const result = await runAgent(desk, "What do 3 Widgets cost?", { providers: [live.provider!] });
  liveLog(`model: ${live.label}`);
  for (const call of result.toolResults) liveLog(`${call.name} ok=${call.ok} -> ${call.ok ? JSON.stringify(call.content) : call.error}`);
  liveLog(`answer: ${liveText(result.content)}`);
  const ran = result.toolResults.filter((call) => call.ok);
  assert.equal(ran.length, 1);
  assert.deepEqual(ran[0]!.content, { sku: "widget", quantity: 3, totalUsd: 37.5 });
  assert.match(liveText(result.content), /37\.5/);
});
