---
"@omega/cli": patch
---

Fixed: reloading the `omega web` page no longer empties it. The conversation comes back after a reload, in a second tab, and after the tab or the browser was closed, with every answer and every line below it, also while an answer is still being written: the answer goes on without the page. A Stop button ends a running answer, and "New conversation" starts another one. Conversations stay in the memory of the running server and end with it, as before.

Press Enter in the terminal that runs `omega web` for a new address. The printed one works once, and after that the only way in was a restart, which lost the chats. Opening it ends the login before it, and the next person sees no question of the one before. Without a terminal, `SIGUSR2` writes a new token to the `--token-file`. A page that is not signed in, or an address that was used before, now says so and what to do.

The page also says when something did not run because `omega web` cannot ask for a yes yet. The page keeps its login in the browser's storage for this address and port, for at most 8 hours. `POST /api/chat` and `POST /api/chat/stream` take and send the same as before.

Each session recalls its own earlier answers and no others. A script that sends no `sessionId` sees what it saw before; one that sends different ids and wants them to share what was said has to send the same id, or the text itself.
