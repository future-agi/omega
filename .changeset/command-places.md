---
"@omega/core": patch
---

Fixed: the check of a shell command line finds where each command starts as the shell does. A command denylist and protected paths hold for every command it finds.

Changed: a line that sets an array element whose index is a sum, or several elements at once by their index, or that has a pattern such as `@(a|b)`, also in a `case`, with Bash's `extglob` on, is read in two ways. A long script, from about 1,000 commands, counts as not checked to its end. The chat asks about it. Where nobody can be asked and a rule about commands or paths is in force, it is refused, and the answer says how to run it.

Upgrade: nothing to do for most scripts. `@omega/core` has no changed exports. If a script gets this answer, save the line as a script file and run that file, or split it into shorter commands.
