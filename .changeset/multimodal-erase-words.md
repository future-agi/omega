---
"@omega/memory": patch
"@omega/cli": patch
---

Changed: `omega memory multimodal erase` prints `Erased <n> record(s) and their media files`, and its help says "erase". It said "cryptographically" before. The word means that data became unreadable because its key was destroyed. The command overwrites and removes the media files, and destroys no key. What it does, its `--json` answer and its exit codes are as before.

Upgrade: a script that searches the output of `omega memory multimodal erase` for the old line must read `allVerified` of `--json`, or the exit code, instead.
