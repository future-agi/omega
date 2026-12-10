import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./evidence.ts";

test("pattern beats cue, declaration order breaks a tie, surface kinds gate, cues need the window", async () => {
  assert.deepEqual(await main(), {
    pattern: "service (pattern)",
    cueServiceFirst: "service (cue)",
    cueTeamFirst: "team (cue)",
    path: "file",
    noEvidence: "untyped",
    outsideWindow: "untyped"
  });
});
