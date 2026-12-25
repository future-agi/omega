---
"@omega/cli": patch
---

Fixed: a long text pasted into the full-screen chat that starts with a command, such as `/remember` or `/steer`, now runs that command with all of its text, as a short one does. A long paste that starts with a path or another word that is no command is still sent as a message.
