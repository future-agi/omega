// Template: a how-to test checks each step it can on its own, then the "Check that it works" run.
// The fixture is built inline with the wire builders, in the vendor's own wire format.
import assert from "node:assert/strict";
import { test } from "node:test";
import { MODELS } from "../../_shared/models.ts";
import { type ReplayFixture, replyExchange, withReplay } from "@omega/core/testing";
import { main, pricing } from "./steps.ts";

test("step 2: the agent carries the tool and the model id", () => {
  assert.deepEqual(pricing.tools.map((t) => t.name), ["lookup_price"]);
  assert.equal(pricing.spec.model, MODELS.openai);
});

test("check that it works: the agent looks the price up and reports it", async (t) => {
  t.mock.method(console, "log", () => {});
  const fixture: ReplayFixture = {
    exchanges: [
      replyExchange(MODELS.openai, {
        id: "01",
        toolCalls: [{ id: "call_1", name: "lookup_price", arguments: { item: "widget" } }]
      }, { tools: ["lookup_price"], userIncludes: ["one widget"] }),
      replyExchange(MODELS.openai, { id: "02", text: "One widget costs $10." }, {
        toolResultIncludes: ['"price":10']
      })
    ]
  };
  const { result } = await withReplay(fixture, main);
  assert.equal(result.content, "One widget costs $10.");
});
