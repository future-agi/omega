// The structured-output page, live: runJson on a real model. The schema is sent as the vendor's native
// JSON-schema format, the reply is parsed and checked, and the value comes back typed.
//
//   OMEGA_DOCS_LIVE=1 OMEGA_VERTEX_CREDS=/abs/path/key.json \
//     node --import tsx --test examples/docs/components/structured-output/structured-output.live.test.ts
import assert from "node:assert/strict";
import { test } from "node:test";
import { agent, createOmega, jsonObjectOutput } from "@omega/core";
import { liveLog, liveModel } from "../../_shared/live-model.ts";

const live = liveModel();

test("a real model's reply passes the schema check and comes back as a value", { skip: live.skip }, async () => {
  const app = createOmega({
    providers: [live.provider!],
    agents: [
      agent({
        name: "Ticket triage",
        instructions: "Classify the support ticket. Priority 1 is the most urgent.",
        model: live.id!,
        output: jsonObjectOutput({
          category: { type: "string", enum: ["billing", "bug", "other"] },
          priority: { type: "integer", minimum: 1, maximum: 3 },
          summary: { type: "string", maxLength: 80 }
        })
      })
    ]
  });

  const result = await app.runJson("I was charged twice for order A-1042. Please refund one.");
  const value = result.value as { category: string; priority: number; summary: string };

  liveLog(`model: ${live.label}`);
  liveLog(`value: ${JSON.stringify(value)}`);
  liveLog(`repairs: ${result.repairs}`);
  assert.equal(value.category, "billing");
  assert.ok(Number.isInteger(value.priority) && value.priority >= 1 && value.priority <= 3);
  assert.ok(value.summary.length > 0 && value.summary.length <= 80);
  assert.deepEqual(Object.keys(value).sort(), ["category", "priority", "summary"]);
});
