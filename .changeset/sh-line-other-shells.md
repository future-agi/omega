---
"@omega/core": patch
"@omega/cli": patch
---

Security: a command that `sh` runs, such as the command of a scheduled monitor, is now also checked as a plain `sh` reads it. On Debian and Ubuntu `sh` is dash, which does not know `[[ ]]`, `(( ))`, `&>` or `$'...'` and can run what stands after them as a command of its own. When that command is one you denied, or its name is known only when the line runs, Omega refuses the line or asks, and says how to run it. Lines without such signs run as before. Nothing changes where `bash` runs the line, or where `sh` is Bash, as on macOS. In a container and on Windows, Omega does not know which `sh` runs the line and checks both readings.

**Upgrade:** if Omega now refuses or asks about a line that ran before, run it with `bash -c`, or write it without the signs only Bash knows, for example `[ "$x" = 1 ] && [ "$y" = 2 ]` in place of `[[ $x == 1 && $y == 2 ]]`.
