// name is the scheduler id, the members' societyId and the work-id prefix; a second definition on the
// same rootDir reattaches the same member processes and continues the work ids; no members is refused.
import assert from "node:assert/strict";
import { rmSync } from "node:fs";
import { test } from "node:test";
import { main } from "./definition.ts";

test("SocietyDefinition fields", async () => {
  const { root, ...result } = await main();
  rmSync(root, { recursive: true, force: true });
  assert.deepEqual(result, {
    workIds: ["release-crew-work-1", "release-crew-work-2"],
    societyIds: ["release-crew", "release-crew"],
    rosterAfterReboot: 2,
    sameProcesses: true,
    refused: "invalid_member"
  });
});
