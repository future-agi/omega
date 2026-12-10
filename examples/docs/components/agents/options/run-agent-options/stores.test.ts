// RunAgentOptions `memory` and `learning` as stores: the run writes into the stores you pass.
import assert from "node:assert/strict";
import { test } from "node:test";
import { withReplay } from "@omega/core/testing";
import { answer, callTools } from "../../replies.ts";
import { main } from "./stores.ts";

test("conversation memory and learning items go to the stores passed to runAgent", async () => {
  const exchanges = [callTools([{ id: "call_01", name: "lookup_order", arguments: { orderId: "A-1042" } }]), answer("It has shipped.", "02")];
  const { result } = await withReplay({ exchanges }, main);

  assert.deepEqual(result.memories.map((record) => record.content), ["Where is order A-1042?", "It has shipped."]);
  assert.deepEqual(result.items.map((item) => item.content), ["Tool lookup_order succeeded for arguments linked to call call_01."]);
});
