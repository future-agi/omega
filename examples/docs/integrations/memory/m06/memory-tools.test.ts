// The framework-neutral tools bind the user id at construction: each user recalls only their own
// facts, whatever the question says.
import assert from "node:assert/strict";
import { test } from "node:test";
import { InMemoryMemoryStore } from "@omega/memory";
import { main, memoryTools } from "./memory-tools.ts";

test("each user's tools see only that user's memories", async (t) => {
  t.mock.method(console, "log", () => {});
  assert.deepEqual(await main(), {
    ana: ["Ana prefers dark mode in every app."],
    ben: ["Ben prefers light mode in every app."]
  });
});

test("a question naming another user still recalls only the caller's records", async () => {
  const store = new InMemoryMemoryStore();
  await memoryTools(store, "ana").remember("Ana's badge number is 4411.");
  const mallory = memoryTools(store, "mallory");
  assert.deepEqual(await mallory.recall("What is Ana's badge number?"), []);
  const saved = (await store.list("user"))[0]!;
  assert.equal(saved.ownerId, "ana");
});
