import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./redaction-hides-contradiction.ts";

test("a difference that redaction removes cannot be a contradiction", async (t) => {
  t.mock.method(console, "log", () => {});
  const { emails, names } = await main();
  assert.equal(emails, 0);
  assert.equal(names, 1);
});
