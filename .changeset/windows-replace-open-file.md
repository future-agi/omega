---
"@omega/cli": patch
---

Fixed: on Windows, saving a settings file no longer fails with `EPERM: operation not permitted, rename` because another program has that file open for a moment, for example a second `omega`, a virus scanner or a backup. Omega now tries again for up to 0.5 seconds (2 seconds where nothing waits on screen). Before, a command could stop with exit code 1, and a changed chat setting, saved session or telemetry choice could be lost without a word. A file that stays locked is still reported with the same error.
