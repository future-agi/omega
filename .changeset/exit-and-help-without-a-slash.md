---
"@omega/cli": patch
---

Fixed: `exit`, `quit` and `help`, typed alone in the full-screen chat, went to the model as a message and cost a request. `exit` and `quit` now leave the chat, as `/exit` does, and `help` opens the `/` menu. With other words beside them they are a message as before.
