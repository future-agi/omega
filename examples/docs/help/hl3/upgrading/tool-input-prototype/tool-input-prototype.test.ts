// The upgrade pair for a tool's input objects: a validating registry runs execute on a copy whose objects have
// no prototype. before.ts calls input.hasOwnProperty, which is undefined there; after.ts calls Object.hasOwn.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main as after } from "./after.ts";
import { main as before } from "./before.ts";
import { cityModel } from "./city-model.ts";

test("before.ts: input.hasOwnProperty is not a function, so the call fails", async () => {
  const [call] = await before(cityModel());
  assert.equal(call!.ok, false);
  assert.match(String(call!.error), /hasOwnProperty is not a function/);
});

test("after.ts: Object.hasOwn answers on the same input", async () => {
  const [call] = await after(cityModel());
  assert.equal(call!.ok, true);
  assert.deepEqual(call!.content, { hasCity: true });
});
