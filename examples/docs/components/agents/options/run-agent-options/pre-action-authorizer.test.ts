// `preActionAuthorizer`: asked before an unannotated tool; a denial blocks it and tells the model.
import assert from "node:assert/strict";
import { test } from "node:test";
import { withReplay } from "@omega/core/testing";
import { answer, callTools } from "../../replies.ts";
import { main } from "./pre-action-authorizer.ts";

test("the authorizer sees the call and its context, and a denial becomes a blocked tool result", async () => {
  const exchanges = [callTools([{ id: "call_01", name: "lookup_order", arguments: { orderId: "B-7" } }]), answer("I cannot look that up.", "02")];
  const { result, requests } = await withReplay({ exchanges }, main);

  assert.deepEqual(result.seen, ["lookup_order for guest"]);
  assert.equal(result.result.toolResults[0]!.ok, false);
  assert.equal(result.result.toolResults[0]!.error, "guests cannot look up orders");
  assert.equal(
    requests[1]!.view.toolResults[0]!.output,
    '{"error":"pre-action authorization denied","reason":"guests cannot look up orders"}'
  );
});
