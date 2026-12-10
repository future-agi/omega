// The skills' effect on the system prompt, and on a name that no skill has.
import assert from "node:assert/strict";
import { test } from "node:test";
import { replyExchange, withReplay } from "@omega/core/testing";
import { main } from "./skills.ts";

test("listed skills are appended; an agent with no skills key gets every registered skill; [] gets none", async () => {
  const exchanges = ["01", "02", "03"].map((id) =>
    replyExchange("openai:gpt-4o-mini", { id, text: "About 2 hours and 40 minutes." })
  );
  const { result, requests } = await withReplay({ exchanges }, main);
  const both = "You answer travel questions.\n\nAnswer in at most two sentences.\n\nName the source of every figure you give.";

  assert.equal(requests[0]!.view.system, "You answer travel questions.\n\nAnswer in at most two sentences.");
  assert.equal(requests[1]!.view.system, both, "no skills key: every registered skill");
  assert.equal(requests[2]!.view.system, "You answer travel questions.", "skills: [] means no skills");
  // An unknown skill name stops the run before any request (3 requests, not 4).
  assert.equal(result.typo, "Agent contract blocked:\n$.skills[0]: No skill is registered for 'consise'.");
  assert.equal(requests.length, 3);
});
