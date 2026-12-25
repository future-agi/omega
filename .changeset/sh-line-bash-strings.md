---
"@omega/core": patch
"@omega/cli": patch
---

Changed: a command that `sh` runs, such as the command of a scheduled monitor, is now also checked as a plain `sh` reads it. On Debian and Ubuntu `sh` is dash, which does not know `[[ ]]`, `(( ))`, `&>` or `$'...'` and can run what stands after them as a command of its own. Omega asks about such a line. Lines that do nothing more under a plain `sh`, such as `[[ -f done ]] && echo ready` or `printf %s $'a\n'`, are not asked about. Nothing changes on macOS and on Linux systems where `sh` is Bash. In a container, on a remote machine and on Windows, Omega does not know which `sh` runs the line and asks as for a plain one. When it looks for `sh` on the PATH, it passes over a folder and a file that cannot be run, as a shell does.

**Upgrade:** a saved monitor with such a part, for example `(( n > 3 ))` or `[[ $x == 1 && $y == 2 ]]`, stops where `sh` is not Bash and says what it needs. Under dash these tests never worked: it runs `n`, or what `$y` holds, as a command. Write them as `[ "$n" -gt 3 ]` and `[ "$x" = 1 ] && [ "$y" = 2 ]`, or create the monitor again and confirm it once.
