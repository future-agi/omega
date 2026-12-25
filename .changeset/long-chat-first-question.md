---
"@omega/cli": patch
---

Changed: in the full-screen chat, the first question after opening a long saved chat is sent sooner. Omega masks keys in the old messages while the chat is open and nothing runs, and no longer leaves all of it to the first save. It stops when you send a question, and the save masks what is left. The saved file has the same content.
