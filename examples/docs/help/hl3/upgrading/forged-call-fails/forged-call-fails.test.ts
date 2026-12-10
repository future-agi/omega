// The upgrade pair for "A failing forged call fails, and improve_tool needs a forge that can repair": a forged
// tool's call whose body throws (or returns { ok: false } or a set error) is a ToolResult with ok: false and that
// error, where it was ok: true with { ok: false, error } as its content, so before.ts's content check misses it.
// Every tool the forge holds is offered from the first request, and improve_tool only with selfHeal, health and a
// store: before.ts's forge has no selfHeal, after.ts's has.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main as after } from "./after.ts";
import { main as before } from "./before.ts";

test("before.ts: the call failed, but the old content check sees no failure, and there is no improve_tool", async () => {
  const { call, failed, offered } = await before();
  assert.equal(call.ok, false);
  assert.equal(call.content, null);
  assert.equal(failed, false);
  assert.deepEqual(offered, ["forge_tool", "parse_duration"]);
});

test("after.ts: ok false with the body's error, and the model is offered improve_tool", async () => {
  const { call, failed, offered } = await after();
  assert.equal(failed, true);
  assert.equal(call.error, 'forged tool "parse_duration" failed: unsupported unit: 1h30m');
  assert.deepEqual(offered, ["forge_tool", "improve_tool", "parse_duration"]);
});
