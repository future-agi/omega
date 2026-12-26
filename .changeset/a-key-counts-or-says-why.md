---
"@omega/cli": patch
---

Fixed: in the full-screen chat an Enter behind the answer to a question works again. When a message waited in the box, Enter within a second behind the answer did nothing, without a word, and every further press started that second again. Now it sends the message a third of a second after the answer. Only the second tap of a double press and an Enter that is held down do not send, and then the chat says so. When you begin a message while `/undo` asks, Enter sends that message, and `/undo` takes "yeah" and "yep" for a yes as the other questions do. The questions about an expensive model, about deleting an entry, about sign-in terms and `/migrate`, the login menu and the first guide say "press Enter again" when a key came before they could be read, and that next press counts.
