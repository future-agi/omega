// `validateToolInput`: on by default; `false` lets a call that breaks the schema reach `execute`.
import assert from "node:assert/strict";
import { test } from "node:test";
import { withReplay } from "@omega/core/testing";
import { answer, callTools } from "../../replies.ts";
import { main } from "./validate-tool-input.ts";

test("a numeric orderId is refused before execute by default, and reaches execute with validation off", async () => {
  const badCall = (id: string, reply: string) => callTools([{ id, name: "lookup_order", arguments: { orderId: 1042 } }], reply);
  const exchanges = [badCall("call_01", "01"), answer("Which order?", "02"), badCall("call_02", "03"), answer("It shipped.", "04")];
  const { result, requests } = await withReplay({ exchanges }, main);

  assert.equal(result.checked.toolResults[0]!.ok, false);
  assert.equal(
    result.checked.toolResults[0]!.error,
    "Invalid input for lookup_order: input.orderId must be a string. Fix the arguments and call the tool again."
  );
  assert.match(requests[1]!.view.toolResults[0]!.output, /input\.orderId must be a string/, "the model is told what to fix");
  assert.equal(result.unchecked.toolResults[0]!.ok, true);
  assert.deepEqual(result.received, [1042], "execute ran once, with the number, only when validation was off");
});
