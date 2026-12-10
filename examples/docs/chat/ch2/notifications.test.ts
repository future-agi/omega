// "Get told when work finishes": line mode saves the settings, and the full-screen terminal's router
// honours them: the turn event is off, a cancelled lane is silent, and a finished lane runs the hook with
// the notification JSON.
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { record } from "./notify-hook.ts";
import { describe, main } from "./notifications.ts";

test("the hook appends one line per notification", () => {
  const dir = mkdtempSync(join(tmpdir(), "omega-docs-notify-"));
  try {
    const log = join(dir, "notifications.log");
    const payload = { protocol: "omega-notify-event/v1", kind: "approval", message: "Omega needs approval: rm x", at: "2026-01-01T00:00:00.000Z" };
    assert.equal(record(log, JSON.stringify(payload)).kind, "approval");
    assert.equal(readFileSync(log, "utf8"), "approval\tOmega needs approval: rm x\n");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("saved settings: the finished turn is quiet, a cancelled lane is silent, the finished lane runs the hook", async () => {
  const run = await main();
  assert.equal(run.settings["protocol"], "omega-notify-settings/v1");
  assert.equal(run.turn, undefined);
  assert.equal(run.cancelled, undefined, "a lane you cancelled stays silent");
  assert.deepEqual(describe(run), [
    "/notifications off turn-complete: persisted true",
    "/notifications command ...: persisted true",
    '~/.omega/notify-settings.json: events {"turn-complete":false}, hook node notify-hook.ts notifications.log',
    "a turn completes: no notification",
    "lane bg-2 is cancelled: no notification",
    "lane bg-1 finishes: Omega — background bg-1 done: summarize README.md",
    "notifications.log: lane-settled | Omega — background bg-1 done: summarize README.md"
  ]);
});
