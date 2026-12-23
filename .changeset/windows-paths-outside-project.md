---
"@omega/cli": patch
---

Fixed: on Windows `omega chat` and `omega web` read the paths in a command as Windows does. `..\x`, `~\x`, `$HOME\x`, `"C:\x"`, `D:x` and a Git Bash path such as `/c/Users` count as outside the project the way `../x` and `~/x` do: `omega chat` says so on the approval card and `omega web` refuses the command. Linux and macOS read paths as before.
