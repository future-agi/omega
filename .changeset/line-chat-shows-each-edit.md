---
"@omega/cli": patch
---

Fixed: in the chat without the full screen (`omega chat --no-tui`) an edit that Omega makes without a question says what it changed, as `changed cart.js, +2 -1` with up to six of the changed lines, and no longer only `applied · 34 bytes`. That is so in auto-edit mode and after a yes to all edits. `/diff` shows up to 200 changed lines of each file, and `/diff cart.js` all lines of that file. In a pipe, with `--json` and with `/verbose` nothing changes.
