---
"@omega/cli": patch
"@omega/core": patch
---

Changed: Omega takes its own helper programs, such as `git`, `npm`, `docker` or `xdg-open`, from the programs installed on this computer and not from the project you have open, on macOS and Linux as on Windows. One that is only in the project, such as the `git` of its own environment, is used once you trust the folder; until then Omega works without it, and one line says which one and where it was found. Commands that you or the agent run find their programs as before, also in an active Python environment.

Upgrade: write the folders in your `PATH` in full. Omega does not look for its helpers in one that depends on where you are, such as `.` or `node_modules/.bin`.
