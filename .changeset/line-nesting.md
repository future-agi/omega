---
"@omega/core": patch
---

Changed: a command line with more than 16 levels of `$(…)`, `<(…)` or `${…}` in one another counts as not checked to its end. The chat asks about it each time. Where nobody can be asked and a rule about commands or paths is in force, it is refused, and the answer names the reason and how to write the line instead. A command monitor with such a line is not scheduled, also where a person could confirm it before: save the line as a script file and let the monitor run that file.

Fixed: the command check reads long variable names, a redirect inside `${…}` and the end word of a here-document as the shell does.

Upgrade: nothing to do for most scripts. `@omega/core` has no changed exports. If a script gets this answer, save the line as a script file and run that file, or split it into shorter commands.
