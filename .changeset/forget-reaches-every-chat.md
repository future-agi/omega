---
"@omega/cli": patch
---

Fixed: a memory that you erase is gone from every chat of the project. `/forget`, the chat's own forget tool and `omega memory delete` take out the fact and its copies in what memory keeps of messages in other chats, also the ones that are in your memory file already; what you wrote yourself in these messages stays. `/forget` says it is confirmed only after it has looked in every chat of the project. When something with the same words is left, it says what, and what to do.

- One `/forget` works for up to 20 seconds. With very many messages it says how many are left, and the same `/forget` goes on with them.
- A message in which you wrote the fact yourself goes from memory with it, and `/forget undo` brings both back. Your chats keep it.

Upgrade: did you erase something before the update? Run the same `/forget <words>` once more: it looks in more places now. An earlier Omega that is still open in the same project can write such a copy again, so close it first.
