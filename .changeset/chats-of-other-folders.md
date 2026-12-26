---
"@omega/cli": patch
---

Fixed: in a folder without chats, the list of saved chats said "no past sessions yet", although you had some in other folders. It now shows those, each with the name of its folder. In a folder with chats they stand behind the last line of the list, "Chats in other folders". A folder where you said no to the question about trust is left out.

Omega asks before it opens a chat of another folder, because it then works in that folder. This is a normal start there: the folder asks its own question about trust, and nothing you allowed in the first chat goes along, only a permission level that is stricter. When the first chat was started with an option that can hold something back, such as a spending limit, Omega shows the command to open the other one yourself.

What still runs in the background here ends first, and Omega says so before you decide. `/cd` ends it now too: a server that Omega had started stood still after `/cd` and kept its port until the new chat was closed.

Changed: `omega chat --resume` without a title starts with the list of chats. Before, it opened the last one; `--continue` still does, and so does `--resume` in a script.

The list has no frame any more. It says what each chat was about and when you last used it. Typing still searches, and the keys are the same.
