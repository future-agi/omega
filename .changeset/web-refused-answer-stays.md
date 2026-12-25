---
"@omega/cli": patch
---

Changed: in `omega web`, a finished answer is no longer dropped when a second look sends Omega back to work. It stays in the conversation with one line that says what was found, and the last answer follows below it, as in the terminal. The model knows it too, and it is still there after a reload. `POST /api/chat` and `POST /api/chat/stream` answer as before.
