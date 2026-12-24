---
"@omega/core": patch
---

Changed: a bracket expression in a file name pattern that shells may read in different ways, such as `[[=a=]]`, counts as any name when a command line is checked. A line with one is refused when the rest of the pattern fits a protected path, and the refusal says what to write instead. Checking a line with a very long pattern is faster, and `[[:name:]]` is read the same however long the name in it is.

Upgrade: `@omega/core` has no changed exports. If a script's command line is refused for such an expression, write its characters one by one, as in `[abc]`, or give the names of the files.
