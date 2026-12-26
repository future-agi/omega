---
"@omega/core": patch
"@omega/cli": patch
---

Fixed: the check of a command line finds the end of `${...}`, `$[...]`, `$((...))` and of a here-document as the shell does, and reads a sign, a name or a number that a `\` at the end of a line splits as one. It also reads `time` with an option of its own, such as `time -f %e make`, as the program that starts the command after it, and sees a `set` or `shift` that the line writes in parts. Omega asks about a line that shells read in different ways, such as `echo "${x:-'}'}"`. It also asks about a `trap ""` that stands after `command` or `builtin`.

**Upgrade:** a saved monitor with such a line stops and says so. Write the line in one way, for example with `\}` in place of `'}'`, or create the monitor again and confirm it once.
