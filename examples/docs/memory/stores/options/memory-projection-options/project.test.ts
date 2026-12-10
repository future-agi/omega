// Each projection option narrows what project() draws as the page says; a link is drawn only when
// both ends are shown; includeOperations: false keeps only the record and block items.
import assert from "node:assert/strict";
import { test } from "node:test";
import { InMemoryMemoryStore } from "@omega/memory";
import { main } from "./project.ts";

const RECORDS = ["Acme", "Globex", "Hours", "Seat maps", "Bob"];
const BLOCKS = ["travel-tone", "billing-tone"];

test("each option narrows the projection as documented", async () => {
  const result = await main();
  assert.deepEqual(result.all, { shown: [...RECORDS, ...BLOCKS], linkDrawn: true, operations: 8 });
  assert.deepEqual(result.acme, {
    shown: ["Acme", "Hours", "Seat maps", "Bob", ...BLOCKS],
    linkDrawn: true,
    operations: 8
  });
  assert.deepEqual(result.ada.shown, ["Acme", "Globex", "Hours", "Seat maps", ...BLOCKS]);
  assert.deepEqual(result.billingHelper.shown, ["Acme", "Globex", "Hours", "Bob", "billing-tone"]);
  assert.deepEqual(result.workspaceScope, {
    shown: ["Acme", "Globex", "travel-tone"],
    linkDrawn: false,
    operations: 8
  });
  assert.deepEqual(result.travel.shown, [...RECORDS, "travel-tone"], "namespace filters blocks only");
  assert.deepEqual(result.noLog, { shown: [...RECORDS, ...BLOCKS], linkDrawn: true, operations: 0 });
});

test("includeOperations: false drops only the operation items from the timeline", async () => {
  const store = new InMemoryMemoryStore();
  await store.put({ scope: "global", content: "x", tags: [], importance: 0.5 });
  await store.createBlock({ label: "b", content: "y", scope: "global" });
  const kinds = async (includeOperations?: boolean) =>
    (await store.project(includeOperations === undefined ? {} : { includeOperations }))
      .timeline.map((item) => item.kind).sort();
  assert.deepEqual(await kinds(), ["block.create", "block.updated", "record.created", "record.put"]);
  assert.deepEqual(await kinds(true), await kinds());
  assert.deepEqual(await kinds(false), ["block.updated", "record.created"]);
});

test("the timeline carries at most the latest 100 operations", async () => {
  const store = new InMemoryMemoryStore();
  for (let i = 0; i < 105; i += 1) {
    await store.put({ scope: "global", content: `fact ${i}`, tags: [], importance: 0.5 });
  }
  const projection = await store.project();
  assert.equal(projection.stats.operations, 100);
  assert.equal(projection.timeline.filter((item) => item.kind === "record.put").length, 100);
});

test("the timeline's operations are the whole log's, whatever the other options", async () => {
  const store = new InMemoryMemoryStore();
  await store.put({ scope: "workspace", workspaceId: "acme", content: "Acme", tags: [], importance: 0.5 });
  await store.put({ scope: "workspace", workspaceId: "globex", content: "Globex", tags: [], importance: 0.5 });
  const contents = async (includeOperations: boolean) =>
    (await store.project({ workspaceId: "acme", includeOperations })).timeline.map((item) =>
      JSON.stringify(item.metadata ?? {}).includes('"Globex"'));
  assert.equal((await contents(true)).some(Boolean), true, "a globex put entry is on acme's timeline");
  assert.equal((await contents(false)).some(Boolean), false);
});
