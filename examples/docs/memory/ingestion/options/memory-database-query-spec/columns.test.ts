import assert from "node:assert/strict";
import { test } from "node:test";
import { parseDatabaseRows } from "@omega/memory";
import { main } from "./columns.ts";

test("params filter, keys label every part, excluded columns never land, wide rows split", async () => {
  const lines = await main();
  assert.deepEqual(lines, [
    "open_tickets row 1 [id=T-1] part 1/2 => id: T-1 | status: open",
    "open_tickets row 1 [id=T-1] part 2/2 => id: T-1 | summary: Printer on floor 2 jams on A3 paper.",
    "open_tickets row 2 [id=T-3] part 1/2 => id: T-3 | status: open",
    "open_tickets row 2 [id=T-3] part 2/2 => id: T-3 | summary: Badge reader at the loading dock " +
      "rejects new badges since the update."
  ]);
  assert.ok(!lines.join(" ").includes("s1"), "the excluded column is not stored");
});

test("with no keyColumns rows cite by ordinal and the parse warns", () => {
  const parse = parseDatabaseRows({ rows: [{ a: "x" }] }, { name: "t", sql: "select a from t" }, "sqlite");
  assert.equal(parse.segments[0]!.unit.key, undefined);
  assert.match(parse.warnings[0]!, /declares no keyColumns/);
});
