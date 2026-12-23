---
"@omega/cli": patch
---

Fixed: on Windows, the command that `omega update` and `omega update rollback` ask you to run now starts with `npm.cmd` instead of `npm`. On a new Windows, PowerShell refuses plain `npm` with "running scripts is disabled on this system"; `npm.cmd` works in PowerShell, in cmd and in Git Bash.
