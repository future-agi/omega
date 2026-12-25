---
"@omega/core": patch
---

Changed: with Bash's `extglob` on, a command line with a file name pattern such as `!(a)` or `@(a|b)` that may find a protected path counts as not checked to its end. The chat asks about it each time. Where nobody can be asked, it is refused, and the answer names the reason. A command monitor with such a line is not scheduled, also where a person could confirm it before. A line whose patterns find no protected path runs as before. A pattern of up to 64 plain names finds just these; one with a wildcard, a bracket or another pattern in it counts as if it were a `*`.

Upgrade: nothing to do for most scripts. `@omega/core` has no changed exports. If a script gets this answer, write the file names out.
