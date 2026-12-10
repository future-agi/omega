// `learning`: unset records candidate items from tool results; "off" records none; presets expand.
import assert from "node:assert/strict";
import { test } from "node:test";
import { withReplay } from "@omega/core/testing";
import { answer, callTools } from "../../replies.ts";
import { main } from "./learning.ts";

test("with no learning policy a tool success becomes a candidate item; `off` records nothing", async () => {
  const lookup = (id: string, reply: string) => callTools([{ id, name: "lookup_order", arguments: { orderId: "A-1042" } }], reply);
  const exchanges = [lookup("call_01", "01"), answer("Shipped.", "02"), lookup("call_02", "03"), answer("Shipped.", "04")];
  const { result } = await withReplay({ exchanges }, main);

  assert.deepEqual(
    result.unset.learningItems.map((item) => [item.status, item.scope, item.content]),
    [["candidate", "agent", "Tool lookup_order succeeded for arguments linked to call call_01."]]
  );
  assert.deepEqual(result.off.learningItems, []);
  assert.deepEqual(result.reviewedPolicy, { mode: "supervised", minConfidence: 0.75, promoteAfter: 3, scopes: ["agent", "workspace"] });
});
