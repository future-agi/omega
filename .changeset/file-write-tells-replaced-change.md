---
"@omega/core": patch
"@omega/cli": patch
---

Changed: when `file_write` replaces a local file that something else changed after the process last read or wrote it, its result now has `changedSinceRead: true`, a `warning`, and, for text, the replaced lines in `replacedDiff`, so the model can put the other change back. An open `omega chat`, full-screen or `--no-tui`, says so under the card; a script's output does not change. The write itself goes through as before.

Upgrade: nothing to change. The fields are added only in that case; code that compares a whole `file_write` result should allow them.
