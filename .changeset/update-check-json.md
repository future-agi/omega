---
"@omega/cli": minor
---

Added: `omega update --check --json` prints the result of the check as one JSON object, for scripts: `status` (`up-to-date`, `update-available` or `not-checked`), the installed and the newest version, or in a source checkout the number of commits behind, and `reason` when it could not check. The exit code is the one of `omega update --check`, which prints what it did before. `omega update --json` alone stays an unknown option, and now says on standard error to run `omega update --check --json`.
