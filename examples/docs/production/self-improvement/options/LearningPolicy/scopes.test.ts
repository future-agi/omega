// scopes: items take the first scope; automatic promotion accepts agent and global only, and any
// other scope fails the whole run after the model has answered.
import assert from "node:assert/strict";
import { test } from "node:test";
import { withReplay } from "@omega/core/testing";
import { twoToolReplies } from "../../replies.ts";
import { runWithPolicy } from "./run-with-policy.ts";
import { main } from "./scopes.ts";

test("agent and global promote; user records candidates, and fails the run in automatic mode", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const { requests } = await withReplay({ exchanges: ["1", "2", "3", "4"].flatMap(twoToolReplies) }, main);
  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), [
    "automatic, default (agent)  failure promoted (agent), success promoted (agent); 2 memory records",
    "automatic, [global]         failure promoted (global), success promoted (global); 2 memory records",
    "candidate, [user]           failure candidate (user), success candidate (user); 0 memory records",
    'automatic, [user]           Learning policy scope "user" cannot be promo...'
  ]);
  assert.equal(requests.length, 8, "the failing run still made both model calls");
});

test("the refusal names the setting to change", async () => {
  await withReplay({ exchanges: twoToolReplies("5") }, () =>
    assert.rejects(runWithPolicy({ mode: "automatic", scopes: ["workspace", "agent"] }), /scope "workspace" cannot be promoted.*Use scopes: \["agent"\]/)
  );
});
