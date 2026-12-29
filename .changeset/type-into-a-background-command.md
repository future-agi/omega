---
"@omega/core": minor
---

Added: with `backgroundInput: true`, `createBaselineBashTools` lets a background shell job take input. Start it with `stdin`, or with `tty` for a program that needs a terminal, and `shell_input` types into it. It is off by default: a shell runs what it is sent, so your rules, hooks and approval have to read that text too. A host with a persistent job table can move a running foreground command to the background (`moveToBackground`).

<!-- api-compatible: @omega/core/framework#RunShellJobs.write - only a table made by createRunShellJobs has ever worked, since every shell tool refuses another object, and it has this method -->
<!-- api-compatible: @omega/core/framework#RunShellJobs.foreground - only a table made by createRunShellJobs has ever worked, since every shell tool refuses another object, and it has this method -->
<!-- api-compatible: @omega/core/framework#RunShellJobs.moveToBackground - only a table made by createRunShellJobs has ever worked, since every shell tool refuses another object, and it has this method -->
