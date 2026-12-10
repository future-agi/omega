// Flat: two common words (3.2) beat one rare word (1.6), so the net45 record is not in the top 2.
// Specific: net45 weighs 1 and each common word ln(1 + 5/4) / ln(6), so the rare record leads.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./term-specificity.ts";

test("termSpecificity lets one rare word beat two common ones", async (t) => {
  t.mock.method(console, "log", () => {});
  const ranked = await main();
  assert.ok(ranked["termSpecificity: false"]!.every((line) => !line.includes("net45")));
  const on = ranked["termSpecificity: true"]!;
  assert.match(on[0]!, /^2\.7000  Invoices marked net45/);
  const common = Math.log(1 + 5 / 4) / Math.log(6);
  assert.match(on[1]!, new RegExp(`^${(2 * common * 1.6 + 1.1).toFixed(4)}  Payment terms`));
});
