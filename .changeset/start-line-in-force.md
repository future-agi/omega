---
"@omega/cli": patch
---

Fixed: the `Sandbox:` line at the start of a chat, and in `omega doctor sandbox`, says what is in force on a Linux host without user namespaces. Where shell commands can write only in the workspace it says so, and that they can still read your other files. Where the sandbox refuses every command, it says that instead of `every command asks first`, and in full access and plan mode it promises no question.
