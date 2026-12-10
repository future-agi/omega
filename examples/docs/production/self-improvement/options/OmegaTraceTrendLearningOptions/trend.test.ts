// minOccurrences, maxGroups, generatedAt and includePassedCases: which repeated failures form a
// group, how many groups are kept, and the trend's timestamp. One item is captured per group.
import assert from "node:assert/strict";
import { test } from "node:test";
import { withReplay } from "@omega/core/testing";
import { twoToolReplies } from "../../replies.ts";
import { main } from "./trend.ts";

test("groups repeat across traces; each option narrows or widens them", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  await withReplay({ exchanges: ["1", "2", "3"].flatMap(twoToolReplies) }, main);
  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), [
    "defaults            contract:support-bot:degraded x3 critical, tool:search-kb:knowledge-base-timed-out x3 warning; 2 items",
    "minOccurrences: 4   no groups; 0 items",
    "includePassedCases  contract:support-bot:degraded x3 critical, tool:search-kb:knowledge-base-timed-out x3 warning, tool:lookup-order:unknown x3 info; 3 items",
    "maxGroups: 1        contract:support-bot:degraded x3 critical; 1 items",
    "generatedAt         2026-09-25T06:00:00.000Z"
  ]);
});
