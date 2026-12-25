---
"@omega/cli": patch
---

Fixed: leaving a full-screen chat, or moving it with `/cd`, says how many waiting commands were not run. A command typed while the chat started can wait behind a message; it was dropped without a word. Leaving while the first screen still loads counts waiting messages too, because there is no session yet to keep them in. The line does not show the command, because it can carry a key, and it is still not saved with the session.
