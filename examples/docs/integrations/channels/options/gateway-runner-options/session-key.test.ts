import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./session-key.ts";

test("by default a DM is one session and each group member gets their own; threads split further", async () => {
  const { byDefault, built } = await main();
  assert.deepEqual(byDefault, [
    "telegram:dm:42",
    "telegram:group:-100200:u:7",
    "telegram:group:-100200:u:8",
    "telegram:group:-100200:u:7:t:topic%3A9"
  ]);
  assert.deepEqual(built, byDefault, "the default is buildSessionKey(event.source)");
});

test("a custom sessionKey puts the whole group in one session", async () => {
  const { perGroup } = await main();
  assert.deepEqual(perGroup, ["telegram:42", "telegram:-100200", "telegram:-100200", "telegram:-100200"]);
});
