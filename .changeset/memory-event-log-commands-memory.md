---
"@omega/cli": patch
---

Fixed: `omega memory event-log verify --store` and `omega memory event-log repair` no longer read a whole event log into memory before they open it, to see whether it is an old memory file. In a small container the command was killed there for a log of some hundred megabytes. For a `.jsonl` log they now need no more memory than `omega memory event-log verify <file>`.
