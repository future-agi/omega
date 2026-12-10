// `exact` reads the admitted records' vectors with `?batchQuery`. `ann` sends one `?search` with
// `params: { ef: annEf, limit: annLimit }` and the space filter, so only the nearest record keeps
// its semantic term.
import assert from "node:assert/strict";
import { test } from "node:test";
import { MOCHOW_URL, mochowDatabase } from "../../mochow-tables.ts";
import { conceptEmbedder, withServed } from "../../wire.ts";
import { main } from "./ann.ts";

test("retrievalMode, annLimit and annEf", async () => {
  const database = mochowDatabase();
  const { result, calls } = await withServed(MOCHOW_URL, (method, path, body) => database.request(method, path, body), () =>
    main(conceptEmbedder, { baseUrl: MOCHOW_URL, account: "root", apiKey: "docs-example-key" })
  );
  assert.deepEqual(result.exact, [
    "121.10 Invoices above 50,000 USD need a second signature.",
    "74.78 Bills are paid on the fifth of each month.",
    "3.50 The espresso machine is descaled every March."
  ]);
  assert.deepEqual(result.ann, [
    "121.10 Invoices above 50,000 USD need a second signature.",
    "5.50 Bills are paid on the fifth of each month.",
    "3.50 The espresso machine is descaled every March."
  ]);
  const searches = calls.filter((call) => call.path === "/v1/row?search");
  assert.equal(searches.length, 1);
  const anns = (searches[0]!.body as { anns: { vectorField: string; params: unknown; filter: string } }).anns;
  assert.equal(anns.vectorField, "vector");
  assert.deepEqual(anns.params, { ef: 64, limit: 1 });
  assert.match(anns.filter, /^space = '[0-9a-f]{16}'$/);
  assert.ok(calls.some((call) => call.path === "/v1/row?batchQuery"), "exact mode reads by primary key");
});
