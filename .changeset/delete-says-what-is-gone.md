---
"@omega/cli": patch
---

Fixed: `/delete confirm` works on a full disk too. What is to go makes the room that is needed: the long outputs and the messages go first, and the deletion is noted after that. When a saved chat cannot be changed for another reason, `/delete confirm` says that nothing was deleted, why, and in which file the messages still are, and the chat stays as it was. A write that does not fit on the disk leaves no part of a file behind.
