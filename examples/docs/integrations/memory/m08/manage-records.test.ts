// The record-management code runs on every backend store on these pages, each over its stand-in.
// For each store the test checks the effects the page names: `putExact` with a stored id replaces
// that record in the backend instead of adding one, `tags` and `kinds` filter the search, `delete`
// removes the record from the backend and says whether it existed, and `list` returns the scope.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./manage-records.ts";
import { BACKENDS } from "./stand-ins-backends.ts";

const LOWERED = "Invoices above 25,000 USD need a second signature.";
const CATERER = "Invoices from the offsite caterer arrived late.";

for (const backend of BACKENDS) {
  test(`${backend.name}: replace, filter, delete and list`, async (t) => {
    const { store, records } = await backend.open(t);
    try {
      let afterReplace = -1;
      const putExact = store.putExact.bind(store);
      store.putExact = async (record) => {
        const written = await putExact(record);
        afterReplace = await records();
        return written;
      };
      const { rules, removed, left } = await main(store);

      assert.equal(afterReplace, 2, "putExact with a stored id replaced the record in the backend");
      assert.deepEqual(rules.map((hit) => hit.record.content), [LOWERED], "the new text, and only the procedural record");
      const unfiltered = await store.search({ text: "invoices signature", scopes: ["workspace"], workspaceId: "acme", tags: ["finance"] });
      assert.deepEqual(unfiltered.map((hit) => hit.record.content), [CATERER], "without `kinds` the caterer note matches");
      assert.equal(removed, true);
      assert.equal(await records(), 1, "delete removed the record from the backend");
      assert.deepEqual(left.map((record) => record.content), [CATERER]);
      assert.equal(await store.delete(rules[0]!.record.id), false, "a second delete finds nothing");
    } finally {
      await store.close();
    }
  });
}
