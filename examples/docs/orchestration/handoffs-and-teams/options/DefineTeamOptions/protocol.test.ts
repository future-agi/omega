// The stored protocol: handoff-review for two or more agents, compact for one, the preset or profile
// you pass, communicationProfile only when protocol is unset, and nothing for false.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./protocol.ts";

test("which protocol a team stores", async () => {
  assert.deepEqual(await main(), {
    twoAgents: "changelog-team-team-protocol, 31 fields, handoff checks",
    oneAgent: "changelog-team-team-protocol, 20 fields, no handoff checks",
    preset: "changelog-team-team-protocol, 20 fields, no handoff checks",
    profile: "changelog-rules, 2 fields, no handoff checks",
    alias: "changelog-team-team-protocol, 54 fields, commitments and society checks",
    both: "changelog-team-team-protocol, 20 fields, no handoff checks",
    none: "(none)"
  });
});
