---
"@omega/cli": patch
---

Fixed: in the full-screen chat, Enter runs a command name typed in full also when the menu does not offer it. This covers the skills, project commands and saved workflows of your session, and built-in names such as `/tree`, which turned into `/task-tree`. They are no longer taken for the beginning of another command, and the chat no longer says that there is no such command.
