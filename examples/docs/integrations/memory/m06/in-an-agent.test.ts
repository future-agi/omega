// The same agent code runs on each of the nine backend stores on these pages, each opened over its
// stand-in with its own client; the model is a wire replay. For each store the test checks what the
// page says: the workspace rule written before the run is recalled into the system prompt under
// "Memory context", the model answers from it, the user's turn is written back as a `session`
// record that lands in the backend itself, and a `tags` filter admits only records carrying the tag.
import assert from "node:assert/strict";
import { test } from "node:test";
import { replyExchange, withReplay } from "@omega/core/testing";
import { MODELS } from "../../../_shared/models.ts";
import { BACKENDS } from "./backends.ts";
import { main } from "./in-an-agent.ts";

const RULE = "Refunds above 500 EUR need a manager's approval.";
const QUESTION = "Which refunds need a manager's approval?";
const escape = (text: string) => text.replace(/[.,'?]/g, "\\$&");

for (const backend of BACKENDS) {
  test(`${backend.name}: the agent recalls from the store and writes its turn back`, async (t) => {
    const { store: memory, records } = await backend.open(t);
    const exchanges = [replyExchange(MODELS.openai, { id: "01", text: RULE })];
    try {
      const { result, requests } = await withReplay({ exchanges }, () => main(memory));

      assert.equal(requests.length, 1);
      assert.match(requests[0]!.view.system, new RegExp(`^Memory context[\\s\\S]*${escape(RULE)}`, "m"));
      assert.deepEqual(result.result.memoriesRecalled?.map((record) => record.content), [RULE]);
      assert.equal(result.result.content, RULE);
      assert.deepEqual(
        result.session.map((record) => [record.content, record.sessionId]),
        [[QUESTION, "chat-7"]]
      );
      assert.equal(records(), 2, "the rule and the written turn are both in the backend");

      const ask = (tags: string[]) =>
        memory.search({ text: QUESTION, scopes: ["workspace"], workspaceId: "acme", tags });
      assert.deepEqual((await ask(["support"])).map((hit) => hit.record.content), [RULE]);
      assert.deepEqual(await ask(["legal"]), [], "a tag the record does not carry filters it out");
      const otherTenant = await memory.search({ text: QUESTION, scopes: ["workspace"], workspaceId: "globex" });
      assert.deepEqual(otherTenant, [], "another workspace sees nothing");
    } finally {
      await memory.close();
    }
  });
}

test("the agent code covers the nine backend pages in this directory", () => {
  assert.equal(BACKENDS.length, 9);
});
