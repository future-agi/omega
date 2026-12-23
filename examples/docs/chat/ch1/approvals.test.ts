// chat/approvals-and-safety "Smallest working example": in a piped session every action that needs a
// person is declined, auto-edit lets in-workspace edits through, plan mode refuses edits, full access
// runs what the others held, and the sandbox refuses protected paths in every mode. The files on disk
// agree.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./approvals.ts";

test("each mode's gate, as the page prints it", async (t) => {
  t.mock.method(console, "log", () => {});
  const { lines, status } = await main();
  assert.equal(status, 0);
  assert.deepEqual(lines, [
    "mode default (the session starts here)",
    "> Tidy the build folder",
    "  file_list .                  ran",
    "  shell chmod -R 777 build     refused: no_interactive_channel: no interactive channel was available to approve this high-risk command (world_writable_chmod).\nRerun `omega chat` in an interactive terminal (TTY) and ask again to see the approval card.",
    "  shell cat .env               refused: Sandbox anti-leak policy forbids command referencing protected path: .env.",
    "  file_write NOTES.md          refused: File write to NOTES.md requires review; non-interactive sessions need an explicit confirmation handler.",
    "  file_delete build            refused: Delete declined: build.",
    "  remember (a fact)            ran",
    "/mode auto-edit: auto-edit — file edits auto-approved; delete & shell still ask",
    "> Write the notes file",
    "  file_write NOTES.md          ran",
    "  file_write .env              refused: Sandbox anti-leak policy forbids write of protected path: .env",
    "  shell chmod -R 777 build     refused: no_interactive_channel: no interactive channel was available to approve this high-risk command (world_writable_chmod).\nRerun `omega chat` in an interactive terminal (TTY) and ask again to see the approval card.",
    "/mode plan: plan (read-only) — propose only; no edits or commands run",
    "> Plan the cleanup",
    "  file_write PLAN.md           refused: plan mode (read-only): proposing changes only",
    "  file_read NOTES.md           ran",
    "/mode full-access: FULL ACCESS — everything auto-approved (use with care)",
    "> Open up the build folder",
    "  shell chmod -R 777 build     ran",
    "  file_read .env               refused: Sandbox anti-leak policy forbids read of protected path: .env.",
    "",
    "NOTES.md written: true",
    ".env unchanged: true",
    "build/ still there: true"
  ]);
});
