// The approval rules, in precedence order: a deny glob finds `git push` inside a bash line, a regex
// forces approval for npm publish, the risk limit catches a package install, and the allow list
// admits only what it names.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./rules.ts";

test("each rule decides in its precedence order", async (t) => {
  t.mock.method(console, "log", () => {});
  assert.deepEqual(await main(), [
    'npm test                       allowed            matched allow rule "npm test"',
    'npm run build                  allowed            matched allow rule "npm run *"',
    'git diff --stat                allowed            matched allow rule "git diff*"',
    'bash -lc git push origin main  denied             matched deny rule "*git push*"',
    'npm publish                    requires_approval  matched require-approval rule "re:^npm (publish|unpublish)\\b"',
    "npm install left-pad           requires_approval  risk moderate exceeds auto-approve max low",
    "make release                   denied             no allow rule matched; default denied"
  ]);
});
