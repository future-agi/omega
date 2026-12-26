---
"@omega/cli": patch
---

Fixed: the row that stays after the work now sees tests that run in one command with a script or behind a semicolon, for example `node <<'JS' … JS` and `npm test` in the next line; before, it named only the script. In a narrow window it keeps the changed files rather than the name of another command.
