---
"@omega/core": patch
"@omega/cli": patch
---

Changed: a command that writes a file, such as `cp`, `tee` or `sed -i`, is asked about in the same way wherever it stands in the line: in `( )` and `{ }`, behind `if`, `then`, `do` and `!`, and behind `env`, `timeout`, `nice`, `command`, `xargs` and `exec`.

Upgrade: nothing to do.
