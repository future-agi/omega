// A user-scoped working-memory block needs "user" in scopes: the policy that lists it is offered
// update_working_memory, and the same policy with only "session" is offered no block tool.
import assert from "node:assert/strict";
import { test } from "node:test";
import { withReplay } from "@omega/core/testing";
import { answer } from "../../replies.ts";
import { main } from "./working-memory.ts";

test("the user block's scope must be in scopes", async () => {
  const exchanges = [answer("01", "Review the draft."), answer("02", "Review the draft.")];
  const { requests } = await withReplay({ exchanges }, main);
  assert.ok(requests[0]!.view.tools.includes("update_working_memory"));
  assert.ok(!requests[1]!.view.tools.includes("update_working_memory"));
});
