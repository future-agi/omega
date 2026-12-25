---
"@omega/cli": patch
---

Fixed: `omega memory erase` also names what it leaves of the words typed in the full-screen chat: lines of the prompt history that hold an erased memory record or may be from an erased chat, and a message that was not sent in a chat of that name. An erase and `/delete` name a damaged line in a file of past turns by its number, because it can hold a record of an erased chat. `omega memory erase` exits with 3 only when the line still names the erased user or chat. A link to something that is no file, in the place of such a file, is named and not read. Until now an erase could wait there without an end.

Upgrade: if an erase names a damaged line, open the file while no chat runs, look at the line with that number, and delete it.
