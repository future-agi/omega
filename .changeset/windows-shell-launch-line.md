---
"@omega/cli": patch
---

Fixed: on Windows, and on macOS without `sandbox-exec`, the first launch of `omega chat` now says that the shell tool runs without filesystem isolation, so a command can change files outside the workspace.
