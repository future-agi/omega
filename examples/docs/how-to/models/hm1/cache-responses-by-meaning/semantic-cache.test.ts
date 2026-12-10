// Tests for the semantic-cache how-to: a reworded question is answered from the cache, and a request
// with other tools is not. No key and no network: the model is a stand-in.
import assert from "node:assert/strict";
import { test } from "node:test";
import { ask, cachedSupport, countingModel, currentUser, embedder, main } from "./semantic-cache.ts";

test("a reworded question hits the cache and a different tool set misses", async (t) => {
  t.mock.method(console, "log", () => {});
  const model = countingModel();
  const { first, reworded, otherTools } = await main(model);
  assert.equal(first.content, "answer 1 from the model");
  assert.equal(reworded.content, first.content);
  assert.equal(otherTools.content, "answer 2 from the model");
  assert.equal(model.calls, 2);
});

test("the stand-in embedder gives paraphrases the same vector", () => {
  assert.deepEqual(embedder.embed("How do I reset my password?"), embedder.embed("how can i change my passcode"));
  assert.deepEqual(embedder.embed("refund money"), [0, 0, 2, 0]);
});

test("an unrelated question reaches the model", async () => {
  const model = countingModel();
  const support = cachedSupport(model);
  await currentUser.run("user-1", async () => {
    await support.generate(ask("reset password"));
    await support.generate(ask("send me the invoice"));
  });
  assert.equal(model.calls, 2);
});

test("two signed-in users asking the same question each reach the model", async () => {
  const model = countingModel();
  const support = cachedSupport(model);
  const forUser1 = await currentUser.run("user-1", () => support.generate(ask("How do I reset my password?")));
  const forUser2 = await currentUser.run("user-2", () => support.generate(ask("How do I reset my password?")));
  const again = await currentUser.run("user-1", () => support.generate(ask("how can i change my passcode")));
  assert.equal(model.calls, 2);
  assert.notEqual(forUser2.content, forUser1.content);
  assert.equal(again.content, forUser1.content);
});
