// Diagnostics add signals and change nothing else: same score, same reason.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./diagnostics.ts";

test("includeDiagnostics adds the score parts without changing the score", async (t) => {
  t.mock.method(console, "log", () => {});
  const { plain, diagnosed } = await main();
  assert.equal(plain?.signals, undefined);
  assert.deepEqual(diagnosed?.signals, {
    mode: "keyword", matchedTokens: ["refund", "approv"], keywordOverlap: 2, importance: 0.5, recency: 1
  });
  assert.equal(plain?.score, diagnosed?.score);
  assert.equal(plain?.reason, diagnosed?.reason);
});
