---
"@omega/core": patch
"@omega/cli": patch
---

Fixed: when ripgrep is installed but does not run on the machine (no permission to start it, built for another processor, a missing library or a damaged file), the `grep` tool now searches with `grep` instead of returning an error. `find_files` now also searches with `find` when ripgrep crashes, where it used to report that no file matched. The note in the `grep` result says "ripgrep is installed but does not run here" and gives the reason; it says "ripgrep is not installed" only when no ripgrep is found.

Upgrade: nothing to do. In `@omega/core`, a `grep` result that had `engine: "ripgrep"` and exit code 126, 132, 134, 135 or 139 now has `engine: "grep"` and the matches.
