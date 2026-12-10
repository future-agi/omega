// reviewRequiredFor: a tag listed here keeps a signal a candidate in automatic mode. Tool-result
// signals carry the tags tool, the tool's name, and success or failure.
import assert from "node:assert/strict";
import { test } from "node:test";
import { withReplay } from "@omega/core/testing";
import { twoToolReplies } from "../../replies.ts";
import { main } from "./review-required-for.ts";

test("only the signals whose tags are listed wait for review", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  await withReplay({ exchanges: ["1", "2", "3"].flatMap(twoToolReplies) }, main);
  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), [
    "default [safety, procedure] failure promoted (agent), success promoted (agent); 2 memory records",
    "[failure]                   failure candidate (agent), success promoted (agent); 1 memory records",
    "[tool]                      failure candidate (agent), success candidate (agent); 0 memory records"
  ]);
});
