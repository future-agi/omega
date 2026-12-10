// `now` decides `explainedAt`: the wall clock by default, the injected value when given.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./now.ts";

test("explainedAt is the wall clock by default and the injected clock when now is set", async (t) => {
  t.mock.method(console, "log", () => {});
  const before = Date.now();
  const { byDefault, pinned } = await main();
  const stamped = Date.parse(byDefault);
  assert.ok(stamped >= before - 1000 && stamped <= Date.now() + 1000, byDefault);
  assert.equal(pinned, "2026-01-15T09:00:00.000Z");
});
