// args reach the program with no shell; cwd and env shape where and with what it runs; allowedTools
// and memoryScope reach the trace only; description and metadata stay on the profile; the runtime is
// inferred from the command's file name.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./profile.ts";

test("where each profile field shows up", async () => {
  const result = await main();
  assert.equal(result.printed, "repo terse $HOME a b", "no shell expands $HOME, and 'a b' stays one argument");
  assert.deepEqual(result.run, {
    profileId: "reviewer", profileName: "Code reviewer CLI", runtime: "review-agent",
    cwd: "repo", timeoutMs: 10000, metadata: null
  });
  assert.deepEqual(result.traced, { allowedTools: ["read_file"], memoryScope: { namespace: "reviews", tags: ["pr-512"] } });
  assert.deepEqual(result.inferred, {
    id: "subagent_review-agent", name: "review-agent subagent", runtime: "review-agent",
    command: "/usr/local/bin/review-agent"
  });
});
