---
"@omega/core": patch
---

Fixed: the check of a shell command line follows variables more closely. After a part of the line that may not have run, it looks at the value a variable had before as well as the new one, and it reads an empty word in double quotes the way the shell does.

Upgrade: nothing to change. A line whose variable can hold a value that a deny rule or a protected path covers is now refused, and it is asked about when the value from before is not known.
