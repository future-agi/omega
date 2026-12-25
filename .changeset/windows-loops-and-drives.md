---
"@omega/cli": patch
"@omega/core": patch
---

Security: on Windows, the check of a command for protected files reads commands for cmd more closely. A loop that only shows names, such as `for %f in (*) do @echo %f`, runs again in a folder with a protected file.

Upgrade: recommended on Windows. With Git Bash, `omega chat` no longer asks about a path inside your project because it is written as `/c/work/app/...`.
