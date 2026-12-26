---
"@omega/cli": patch
---

Changed: the row that stays after the work is one short row that says how it ended: `✓ 2m 10s · changed login.ts, session.ts · tests pass`. `tests pass`, `tests fail: 2 of 14` and `not tested` come from the commands that ran and from what the test program printed, never from what the model says. A step that failed and was done right later is no longer counted; what still fails at the end is named, with the reason when its output has one: `✗ npm test failed · 2 of 14 tests`, `✗ npm run build failed: Cannot find module './cart'`.

Fixed: the rows about the work no longer show options, patterns and names of arguments: `Searched for "refund" and "total"`, `Looking at the changes` in place of `git diff --stat`. The time that Omega waited for your answer is no longer counted as writing a command.
