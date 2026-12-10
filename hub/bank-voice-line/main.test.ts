// The keyless test `omega hub check` runs: a balance is read aloud, a block needs the spoken yes, and an
// interruption cancels the turn before the card is touched.
import assert from "node:assert/strict";
import { test } from "node:test";
import { accountState, takeCall } from "./main.ts";

test("the balance is spoken back", async () => {
  const call = await takeCall("What is my balance?");
  assert.equal(call.said, "Your balance is $1284.50.");
  assert.deepEqual(call.spoken, [call.said]);
});

test("a block without a yes leaves the card alone; with a yes it blocks it", async () => {
  const declined = await takeCall("Block my card.", { confirms: "no thanks" });
  assert.match(declined.said, /left your card as it is/);
  assert.equal(accountState().cardBlocked, false);
  const confirmed = await takeCall("Block my card.", { confirms: "yes please" });
  assert.match(confirmed.said, /Your card is blocked/);
  assert.equal(accountState().cardBlocked, true);
});

test("a caller who talks over the assistant cancels the turn and nothing is spoken", async () => {
  const call = await takeCall("What is my balance?", { interruptAfterHearing: true });
  assert.equal(call.cancelled, true);
  assert.deepEqual(call.spoken, []);
});
