// The same agent code runs on every backend store on these pages. Each store is opened over its
// stand-in (stand-ins-backends.ts), with its own client and signing, and the model is a wire replay.
// For each store the test checks the effects the page names: the workspace rule written before the
// run is recalled into the system prompt, the model answers from it, the user's turn is written back
// as a `session` record that lands in the backend itself, and a `tags` filter admits only records
// carrying the tag.
import assert from "node:assert/strict";
import { test } from "node:test";
import { replyExchange, withReplay } from "@omega/core/testing";
import { main } from "./in-an-agent.ts";
import { BACKENDS } from "./stand-ins-backends.ts";

const MODEL = "openai:gpt-4o-mini";
const RULE = "Invoices above 50,000 USD need a second signature.";
const QUESTION = "Which invoices need a second signature?";

for (const backend of BACKENDS) {
  test(`${backend.name}: the agent recalls from and writes to the store`, async (t) => {
    const { store: memory, records } = await backend.open(t);
    const exchanges = [replyExchange(MODEL, { id: "01", text: RULE })];
    try {
      const { result, requests } = await withReplay({ exchanges }, () => main(memory));

      assert.equal(requests.length, 1);
      assert.match(requests[0]!.view.system, new RegExp(`Memory context[\\s\\S]*${RULE.replace(/[.,]/g, "\\$&")}`));
      assert.deepEqual(result.result.memoriesRecalled?.map((record) => record.content), [RULE]);
      assert.equal(result.result.content, RULE);
      assert.deepEqual(result.session.map((record) => [record.content, record.sessionId]), [[QUESTION, "desk-7"]]);
      assert.equal(await records(), 2, "the rule and the written turn are both in the backend");

      // The page's filter sentence: `tags` admits a record carrying any of them, on this store too.
      const ask = (tags: string[]) => memory.search({ text: QUESTION, scopes: ["workspace"], workspaceId: "acme", tags });
      assert.deepEqual((await ask(["finance"])).map((hit) => hit.record.content), [RULE]);
      assert.deepEqual(await ask(["legal"]), [], "a tag the record does not carry filters it out");
    } finally {
      await memory.close();
    }
  });
}

test("the page's agent code covers all ten backend pages", () => {
  assert.equal(BACKENDS.length, 10);
});
