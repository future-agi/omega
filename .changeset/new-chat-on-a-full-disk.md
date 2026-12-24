---
"@omega/cli": patch
---

Fixed: `/new` and `/clear` on a full disk no longer put the new chat in the place of the one before it.

When no record could be made for the new chat, its turns were saved over the saved chat as soon as there was room again, although the command had said that no session record was changed. The new chat now has a place of its own: it is saved with the first turn after there is room, the chat before it stays as it was, and the command names it with the `/resume` that returns to it. `/resume` still opens the earlier chats from there, and a chat that starts on a full disk goes on answering.
