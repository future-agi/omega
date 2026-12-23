---
"@omega/core": patch
---

Fixed: on Windows, Omega decides faster whether a command may run. It looked up the same few folders on the disk hundreds of times for every command. Each check now looks up a path once, and once more before it lets the command through.
