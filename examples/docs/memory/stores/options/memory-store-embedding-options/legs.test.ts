// lexical re-ranks by term rarity (and reports a BM25 signal); graph adds the record reachable
// through the shared entity "Project Falcon".
import assert from "node:assert/strict";
import { test } from "node:test";
import { main as graph } from "./graph.ts";
import { main as lexical } from "./lexical.ts";

test("without BM25 every one-word match ties; with it, the rare word wins", async () => {
  const result = await lexical();
  assert.equal(result.keyword!.length, 3);
  assert.ok(result.keyword!.every((row) => row.startsWith("3.50 ")), "keyword matching ties all three");
  assert.match(result.bm25![0]!, /^\d+\.\d\d The deploy runbook is in the wiki\.$/);
  const [top, next] = result.bm25!.map((row) => Number(row.split(" ")[0]));
  assert.ok(top! > next!, "the rare word scores higher than the common one");
});

test("the graph leg recalls the record joined through a shared entity", async () => {
  const result = await graph();
  assert.deepEqual(result.plain, ["Ada Lovelace leads Project Falcon. via=-"]);
  assert.deepEqual(result.graph, [
    "Ada Lovelace leads Project Falcon. via=ent:proper:ada lovelace",
    "Project Falcon launches in March. via=ent:proper:project falcon"
  ]);
});
