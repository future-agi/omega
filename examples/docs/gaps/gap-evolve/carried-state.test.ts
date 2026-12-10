// The carried-state example: pure, keyless, model-free.
import assert from "node:assert/strict";
import { test } from "node:test";
import { createConsciousnessSchema } from "@omega/core";
import { main } from "./carried-state.ts";

export const EXPECTED = [
  'migrated v0 to v2: identity "desk", generation 7',
  'learnings: [{"text":"retry once on 429","from":"v1"}]',
  "newer file: consciousness is from a NEWER engine (v3 > current v2) — refusing to downgrade the mind",
  "missing step: no consciousness migration from v0 → v1 (need v2) — refusing to silently drop the mind (fail-closed)"
];

test("an old file migrates step by step; a newer file and a missing step are refused", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const value = await main();
  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), EXPECTED);
  assert.deepEqual(value.memory, ["prefers short replies"], "fields ride along through migration");
  assert.equal(value.name, "desk", "unknown fields are kept");
});

test("a non-string identity, the shape the improvement loops carry, becomes an empty string", () => {
  const schema = createConsciousnessSchema({ currentVersion: 0 });
  const { value } = schema.migrate({ memory: [], learnings: [], identity: { island: "a" }, generation: 3 });
  assert.equal(value.identity, "");
  assert.equal(value.generation, 3);
});

test("register adds a step after the schema is built", () => {
  const schema = createConsciousnessSchema({ currentVersion: 1 });
  assert.throws(() => schema.migrate({}), /no consciousness migration from v0/);
  schema.register(0, (v0) => ({ ...v0, identity: "restored" }));
  assert.equal(schema.migrate({}).value.identity, "restored");
});
