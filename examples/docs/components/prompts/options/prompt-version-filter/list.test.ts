// listVersions filters: promptId (or a string), tag, tags, limit.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./list.ts";

test("each filter selects the versions the page describes", async () => {
  assert.deepEqual(await main(), {
    all: ["support-triage v1", "support-triage v2", "support-triage v3", "ticket-message v1"],
    oneprompt: ["support-triage v1", "support-triage v2", "support-triage v3"],
    tagged: ["support-triage v1", "support-triage v3", "ticket-message v1"],
    allTags: ["ticket-message v1"],
    lastTwo: ["support-triage v2", "support-triage v3"],
    limitZero: []
  }, "limit: 0 returns no versions");
});
