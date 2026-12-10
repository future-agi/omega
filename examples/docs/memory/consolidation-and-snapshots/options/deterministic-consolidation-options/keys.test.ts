import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./keys.ts";

test("contentKeyOf merges near-copies, subjectKeyOf finds a conflict, now stamps the report", async () => {
  assert.deepEqual(await main(), {
    exact: 0,
    folded: [2],
    byTag: { conflicts: 1, startedAt: "2026-09-25T03:00:00.000Z" }
  });
});
