---
"@omega/cli": patch
---

Fixed: leaving a full-screen chat while an answer runs keeps your question, the answer so far and the messages that still wait. So does closing the terminal window. They were lost, and during the first answer `omega chat --continue` found no session although the chat had said "session saved". That line is now printed only when the session was really written; otherwise the chat says that writing it did not finish.
