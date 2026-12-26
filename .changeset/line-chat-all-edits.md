---
"@omega/cli": patch
---

Fixed: in the chat without the full screen (`omega chat --no-tui`) you can end the questions about edits. The question now has the same answer as the card on the full screen: type `s` for "yes, and all edits in shop in this chat", where `shop` is your folder. It covers edits, new files and renames in that folder until the chat ends. Deleting a file, a command that writes over one, and settings files still ask. `/mode default` or `/approve revoke edits` takes it back. `y` and `o` allow one edit, as before. A question about a settings file says why it asks each time.
