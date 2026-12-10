// plan and stats write nothing. sweep needs --agent-id, and rewrites the two legacy copies into one
// agent-scoped lesson with demoted importance and an expiry, leaving the human-written rule and the
// ambiguous note alone. purge-expired is a dry run until --apply.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./lessons.ts";

test("stats, plan, sweep and purge-expired", async (t) => {
  t.mock.method(console, "log", () => {});
  const { runs, afterSweep, store } = await main();
  const shown = runs.filter((run) => run.args[0] === "lessons");
  assert.deepEqual(shown.map((run) => run.status), [0, 0, 1, 0, 0, 0, 0]);

  const lessons = afterSweep.records.filter((record) => record.metadata?.operationalLessonProtocol !== undefined);
  assert.equal(lessons.length, 1, "two identical legacy lessons collapse into one");
  const [lesson] = lessons;
  assert.equal(lesson?.scope, "agent");
  assert.equal(lesson?.agentId, "support-bot");
  assert.ok((lesson?.importance ?? 1) <= 0.5, "demoted out of the taught-policy band");
  assert.equal(typeof lesson?.metadata?.expiresAt, "string", "the lesson now expires");
  assert.deepEqual(
    afterSweep.records.filter((record) => record !== lesson).map((record) => record.content),
    ["AVOID: force-pushing to main.", "AVOID: the old VPN."],
    "the human-written rule and the ambiguous note are untouched"
  );

  assert.match(shown[5]!.stdout, /^memory lessons purge-expired \(dry run, nothing written\): 1 expired lesson/);
  assert.match(shown[6]!.stdout, /^memory lessons purge-expired: removed 1 of 1 expired lesson/);
  assert.equal(store.records.some((record) => record.content.includes("flaky upload")), false);
  assert.equal(store.records.length, 3);
});
