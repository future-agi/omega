// A rendered `user` template is the run's input: the model receives exactly the rendered text, and
// the version pinned by tag is the newest one carrying `prod`, not the newest version.
import assert from "node:assert/strict";
import { test } from "node:test";
import { withReplay } from "@omega/core/testing";
import { reply } from "./replies.ts";
import { main } from "./message-template.ts";

test("the pinned user template is rendered and sent as the user message", async () => {
  const { result, requests } = await withReplay({ exchanges: [reply("billing")] }, main);

  assert.equal(result.pinned.version, 1, "the prod-tagged version, although version 2 is newer");
  assert.deepEqual(result.pinned.tags, ["prod"]);
  assert.equal(result.message.rendered, "Ticket from a team customer:\nI was charged twice.");
  assert.equal(requests[0]!.view.system, "Classify the ticket. Reply with one word: billing, bug or other.");
  assert.deepEqual(
    requests[0]!.view.messages.map((message) => [message.role, message.text]),
    [["user", "Ticket from a team customer:\nI was charged twice."]]
  );
  assert.equal(result.result.content, "billing");
});
