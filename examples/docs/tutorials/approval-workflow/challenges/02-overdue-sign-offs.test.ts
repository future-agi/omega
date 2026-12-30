// Challenge 2's solution: a sign-off is overdue once it has waited longer than the limit.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { withReplay } from "@future-agi/omega-core/testing";
import { startRelease } from "../02-decide-later.ts";
import { RELEASE_2_4, draftExchange } from "../checkpoint.ts";
import { DAY_MS, main, overdueSignOffs } from "./02-overdue-sign-offs.ts";

test("a sign-off older than a day is overdue; a younger one is not", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const dir = mkdtempSync(join(tmpdir(), "omega-approval-challenge-2-"));
  try {
    const { result: record } = await withReplay({ exchanges: [draftExchange(RELEASE_2_4)] }, () =>
      startRelease(dir, RELEASE_2_4));
    const created = Date.parse(record.createdAt);
    assert.equal((await overdueSignOffs(dir, created + 60 * 60 * 1000)).length, 0);
    const overdue = await overdueSignOffs(dir, created + DAY_MS + 1);
    assert.deepEqual(overdue.map((signOff) => signOff.runId), [record.id]);
    await main(dir);
    assert.equal(log.mock.calls.length, 0, "nothing has waited a day yet");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
