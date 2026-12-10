// The same question, the same stored fact, two stores: keyword recall finds nothing, because the
// question shares no word with the fact; with an embedder the fact is recalled and shown to the model.
import assert from "node:assert/strict";
import { test } from "node:test";
import { InMemoryMemoryStore } from "@omega/memory";
import { replyExchange, withReplay } from "@omega/core/testing";
import { askAboutLunch, main, topics } from "./recall-by-meaning.ts";

const MODEL = "openai:gpt-4o-mini";
const FACT = "Meal preference: vegetarian meals only.";

test("keyword recall misses a fact that shares no word with the question", async () => {
  const exchanges = [replyExchange(MODEL, { id: "01", text: "Any lunch on the menu will do." })];
  const keywordOnly = new InMemoryMemoryStore({ embedder: null });
  const { result, requests } = await withReplay({ exchanges }, () => askAboutLunch(keywordOnly));
  assert.deepEqual(result.memoriesRecalled ?? [], []);
  assert.doesNotMatch(requests[0]!.view.system, /vegetarian/);
});

test("with an embedder, the same question recalls the fact, and the model is shown it", async () => {
  const exchanges = [
    replyExchange(MODEL, { id: "01", text: "Order the vegetarian lunch." }, { userIncludes: ["lunch"] })
  ];
  const { result, requests } = await withReplay({ exchanges }, () => main());
  assert.deepEqual(result.memoriesRecalled?.map((record) => record.content), [FACT]);
  assert.match(requests[0]!.view.system, /Meal preference: vegetarian meals only\./);
  assert.equal(result.content, "Order the vegetarian lunch.");
});

test("the fact is found by meaning alone: the embedding leg is what admits it", async () => {
  const text = "What should I order for lunch on the train?";
  const query = { text, scopes: ["user" as const], ownerId: "alice", retrieval: { includeDiagnostics: true } };
  const keyword = new InMemoryMemoryStore({ embedder: null });
  const semantic = new InMemoryMemoryStore({ embedder: topics });
  for (const store of [keyword, semantic]) {
    await store.put({ scope: "user", ownerId: "alice", tags: [], importance: 0.8, content: FACT });
  }
  assert.deepEqual(await keyword.search(query), []);
  const [hit] = await semantic.search(query);
  assert.equal(hit?.record.content, FACT);
  assert.equal(hit?.signals?.embeddingCosine, 1);
  // Another user's store entry is still out of reach: the embedder never widens the tenant rule.
  assert.deepEqual(await semantic.search({ ...query, ownerId: "bob" }), []);
});
