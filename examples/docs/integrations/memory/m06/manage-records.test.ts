// The record-management code runs on each of the nine backend stores on these pages, each over its
// stand-in. For each store the test checks what the page says: `putExact` with a stored id replaces
// that record in the backend instead of adding one, `tags` and `kinds` filter the search, `delete`
// removes the record from the backend and says whether it existed, and `list` returns the scope.
import assert from "node:assert/strict";
import { test } from "node:test";
import { BACKENDS } from "./backends.ts";
import { main } from "./manage-records.ts";

const RAISED = "Refunds above 1,000 EUR need a manager's approval.";
const NOTE = "Refunds for the March outage were approved late.";

for (const backend of BACKENDS) {
  test(`${backend.name}: replace, filter, delete and list`, async (t) => {
    const { store, records } = await backend.open(t);
    try {
      let afterReplace = -1;
      let given: unknown;
      const putExact = store.putExact.bind(store);
      store.putExact = async (record) => {
        given = record;
        const written = await putExact(record);
        afterReplace = records();
        return written;
      };
      const { rules, removed, left } = await main(store);

      assert.equal(afterReplace, 2, "putExact with a stored id replaced the record in the backend");
      assert.deepEqual(rules.map((hit) => hit.record.content), [RAISED], "the new text, and only the procedural record");
      assert.equal(JSON.stringify(rules[0]?.record), JSON.stringify(given), "stored exactly as given, updatedAt included");
      const unfiltered = await store.search({ text: "refunds approval", scopes: ["workspace"], workspaceId: "acme" });
      assert.deepEqual(unfiltered.map((hit) => hit.record.content), [NOTE], "without `kinds` the episodic note matches");
      assert.equal(removed, true);
      assert.equal(records(), 1, "delete removed the record from the backend");
      assert.deepEqual(left.map((record) => record.content), [NOTE]);
      assert.equal(await store.delete(rules[0]!.record.id), false, "a second delete finds nothing");
    } finally {
      await store.close();
    }
  });
}
