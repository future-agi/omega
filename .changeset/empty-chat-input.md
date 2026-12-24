---
"@omega/cli": patch
---

Fixed: `omega chat` with an empty input, such as `omega chat < /dev/null`, now says on stderr that no prompt was given and how to give one, and it no longer saves an empty session. The exit code (0) and stdout are as before. A session you name with `--session` is still created.
