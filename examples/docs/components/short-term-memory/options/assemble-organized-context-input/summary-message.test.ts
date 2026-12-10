// The effect of each AssembleOrganizedContextInput field on the messages it returns.
import assert from "node:assert/strict";
import { test } from "node:test";
import { ORGANIZED_COMPACTION_SUMMARY_HEADER } from "@omega/core";
import { main } from "./summary-message.ts";

test("anchor, summary, pointers, role and header each shape the result", async () => {
  const { plain, custom, blank } = await main();

  // Defaults: a user message with the default header, pinned, then the recent turns.
  assert.deepEqual(plain, [
    {
      role: "user",
      content: `${ORGANIZED_COMPACTION_SUMMARY_HEADER}\n\nFlight TP123 leaves at 07:40.`,
      metadata: { omegaContextPinned: true }
    },
    { role: "user", content: "Where am I staying?" }
  ]);
  // anchor first, then the summary in the chosen role, header and pointer block, then recent.
  assert.deepEqual(custom.map((m) => m.role), ["system", "assistant", "user"]);
  assert.equal(
    custom[1]!.content,
    "Earlier in this chat:\n\nFlight TP123 leaves at 07:40.\n\n[DURABLE MEMORY — recall for detail]\n- mem:hotel-booking"
  );
  // A blank summary adds no message: anchor and recent only.
  assert.deepEqual(blank, [{ role: "user", content: "Where am I staying?" }]);
});
