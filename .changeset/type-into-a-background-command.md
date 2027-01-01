---
"@omega/core": minor
"@omega/cli": minor
---

Added: A background command in the full-screen chat can take input: the agent starts it with `stdin`, or with `tty` for a program that needs a terminal, and types into it with `shell_input`. You are asked about each text, at every permission level. Nothing is typed where your company's settings, a deny rule for commands or a hook on commands is in force, because typed text cannot be checked against them. In core this is `backgroundInput: true` of `createBaselineBashTools`, off by default. Under `/processes`, "Go on while it runs" lets a command that the answer waits for run on beside the chat.

<!-- api-compatible: @omega/core/framework#RunShellJobs.write - only a table made by createRunShellJobs has ever worked, since every shell tool refuses another object, and it has this method -->
<!-- api-compatible: @omega/core/framework#RunShellJobs.foreground - only a table made by createRunShellJobs has ever worked, since every shell tool refuses another object, and it has this method -->
<!-- api-compatible: @omega/core/framework#RunShellJobs.moveToBackground - only a table made by createRunShellJobs has ever worked, since every shell tool refuses another object, and it has this method -->
