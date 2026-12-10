// Each preset passes a clean two-agent team run defined under it, governed-deliberation with all 16 judges.
// A team not defined under governed-deliberation records no deliberation, so the five judges that read
// commitments and society records fail. Fields next to a preset override it, and id renames the judges.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./preset.ts";

test("governed-deliberation passes a clean team run, and overrides", async () => {
  assert.deepEqual(await main(), {
    presets: {
      compact: "6 judges, 0 failed",
      "handoff-review": "10 judges, 0 failed",
      "governed-deliberation": "16 judges, 0 failed",
      "governed-deliberation, team not governed":
        "16 judges, 5 failed: commitments, society_membership, deliberation, society_quorum, society_resolution"
    },
    tuned: { id: "changelog", maxFanout: 1, minHandoffs: 1 },
    bare: { id: "team-protocol", fields: ["id", "maxMessages"] }
  });
});
