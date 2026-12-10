import assert from "node:assert/strict";
import { test } from "node:test";
import { lines } from "./lines.mjs";

test("flags the line that does not add up", () => {
  assert.match(lines()[1], /not 12\.00/);
});
