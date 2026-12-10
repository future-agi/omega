// The helper the LearningPolicy examples share: with no policy, each tool result becomes a candidate
// item, and nothing reaches memory.
import assert from "node:assert/strict";
import { test } from "node:test";
import { withReplay } from "@omega/core/testing";
import { twoToolReplies } from "../../replies.ts";
import { main } from "./run-with-policy.ts";

test("an agent with no learning policy records candidates and writes no memory", async () => {
  const { result } = await withReplay({ exchanges: twoToolReplies("1") }, main);
  assert.deepEqual(result, { items: ["failure candidate (agent)", "success candidate (agent)"], memories: [] });
});
