// `skills`: named skills' instructions join the system message; an agent with no `skills` key gets them all; `skills: []` gets none.
import assert from "node:assert/strict";
import { test } from "node:test";
import { withReplay } from "@omega/core/testing";
import { answer } from "../../replies.ts";
import { main } from "./skills.ts";

test("a named skill's instructions follow the agent's; no `skills` key adds every registered skill; [] adds none", async () => {
  const exchanges = [answer("Yes.", "01"), answer("Yes.", "02"), answer("Yes.", "03")];
  const { requests } = await withReplay({ exchanges }, main);
  const all = "Decide refund requests.\n\nRefunds are allowed within 30 days of delivery.\n\nBe brief and friendly.";

  assert.equal(requests[0]!.view.system, "Decide refund requests.\n\nRefunds are allowed within 30 days of delivery.");
  assert.equal(requests[1]!.view.system, all);
  assert.equal(requests[2]!.view.system, "Decide refund requests.");
});
