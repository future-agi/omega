// mode: off captures nothing; candidate (the default) and supervised record candidates; automatic
// approves, promotes and writes each item to memory with no person involved.
import assert from "node:assert/strict";
import { test } from "node:test";
import { withReplay } from "@omega/core/testing";
import { twoToolReplies } from "../../replies.ts";
import { main } from "./mode.ts";
import { runWithPolicy } from "./run-with-policy.ts";

test("each mode's items and memory writes", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  await withReplay({ exchanges: ["1", "2", "3", "4"].flatMap(twoToolReplies) }, main);
  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), [
    "unset (candidate)           failure candidate (agent), success candidate (agent); 0 memory records",
    "off                         no items; 0 memory records",
    "supervised                  failure candidate (agent), success candidate (agent); 0 memory records",
    "automatic                   failure promoted (agent), success promoted (agent); 2 memory records"
  ]);
});

test("automatic mode writes the item's text to memory, including the tool's error", async () => {
  const { result } = await withReplay({ exchanges: twoToolReplies("5") }, () => runWithPolicy({ mode: "automatic" }));
  assert.deepEqual(result.memories, [
    "agent: Tool search_kb failed with error: knowledge base timed out.",
    "agent: Tool lookup_order succeeded for arguments linked to call order_5."
  ]);
});
