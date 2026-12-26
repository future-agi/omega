---
"@omega/cli": patch
---

Fixed: a chat that you open again with `--continue`, `--session` or `/resume` goes on with the provider and model it ran on, paid the same way, by a key, a sign-in or the gateway. It went to whatever your last chat had used, so another account could be charged for it. In the line chat (`--no-tui`), `/resume` cannot change the provider of the running chat; it says which one the chat ran on and the command that goes on there. When it cannot go on there, because the key is gone, somebody else would pay, your company's settings do not allow it or the chat was not yours (it came with the project), the chat says why and which model it goes on with. `--model`, `--backend`, scripts and new chats work as before, and opening an old chat does not change what new chats start on. Chats saved by an older version have no model kept with them; they get one with their next answer.
