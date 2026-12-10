import assert from "node:assert/strict";
import { test } from "node:test";
import { chunkMemoryDocument } from "@omega/memory";
import { code, json, main, prose, table } from "./chunkers.ts";

const binding = { scope: "workspace", workspaceId: "acme" } as const;
const provenance = { sourceUri: "file:///x", channel: "upload", actor: "ops" };

test("each structure gets its own chunker, picked from the file name", async () => {
  assert.deepEqual(prose(), ["notes.md#0 markdown/prose [Pricing]", "notes.md#1 markdown/prose [Pricing > Discounts]"]);
  assert.deepEqual(table(), ["plans.csv#0 csv/row []", "plans.csv#1 csv/row []", "plans.csv#2 csv/row []"]);
  assert.deepEqual(json(), ["plans.json#0 json/element []", "plans.json#1 json/element []"]);
  assert.deepEqual(code(), ["price.ts#0 code/definition [price.ts > function price]"]);
  assert.equal(Object.keys(await main()).length, 4);
});

test("a table chunk repeats the header; a JSON chunk stays parseable; code is tagged with its names", () => {
  const options = { targetTokens: 12, maxTokens: 40, overlapTokens: 0 };
  const csv = "plan,price\nBasic,10\nPro,30\n";
  const [row] = chunkMemoryDocument({ id: "p", fileName: "p.csv", text: csv, binding, provenance }, options);
  assert.equal(row!.text, "columns: plan, price\nrow: 1 of 2\nplan: Basic | price: 10");
  assert.equal(row!.rendered, true);
  const [element] = chunkMemoryDocument({ id: "j", fileName: "j.json", text: '[{"a":1},{"b":2}]', binding, provenance }, options);
  assert.deepEqual(JSON.parse(element!.text), { a: 1 });
  const [definition] = chunkMemoryDocument({ id: "c", fileName: "c.ts", text: "export function price() {\n  return 1;\n}\n", binding, provenance }, options);
  assert.ok(definition!.tags.includes("price"));
});
