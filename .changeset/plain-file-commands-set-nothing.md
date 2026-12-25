---
"@omega/core": patch
---

Fixed: with `commandAllowlist` set, a sandbox refused plain file commands such as `ls /usr/local ${HOME}` or `grep -rn read docs/PATH.md`, as if they set `HOME` or `PATH`. One plain command of `cat`, `chmod`, `cp`, `du`, `grep`, `head`, `ln`, `ls`, `mkdir`, `mv`, `stat`, `tail`, `touch` or `wc` no longer counts as setting a variable because of the words in it. Every other line is judged as before.

Upgrade: nothing to do. `@omega/core` has no changed exports.
