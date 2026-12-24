---
"@omega/cli": patch
---

Fixed: The messages about a `connect.json` that is damaged or readable by others name a path that can be typed. A long path with digits in it was shown as `[redacted]` there; it is now written as `~/.omega/connect.json`, or through `$OMEGA_HOME`, so the `chmod 600` command can be pasted.
