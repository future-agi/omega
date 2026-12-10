import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./block-policy.ts";

test("each block-policy field decides whether its hazard class refuses the write", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const rows = await main();

  assert.deepEqual(rows["defaults"], {
    secret: "blocked by secret.github-token",
    poison: "allowed",
    contradiction: "allowed",
    unscannable: "blocked by custom.ticket-parser"
  });
  assert.deepEqual(rows["poison and contradictions on"], {
    secret: "blocked by secret.github-token",
    poison: "blocked by poison.future-instruction.from-now-on",
    contradiction: "blocked by contradiction",
    unscannable: "blocked by custom.ticket-parser"
  });
  assert.deepEqual(Object.values(rows["secrets and detector errors off"]!), ["allowed", "allowed", "allowed", "allowed"]);
  assert.equal(log.mock.calls.length, 15);
});
