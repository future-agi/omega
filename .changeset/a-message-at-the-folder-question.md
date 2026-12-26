---
"@omega/cli": patch
---

Fixed: when Omega asks whether you trust the folder and you type a message instead, Enter sends it and the chat opens. Omega then asks before each step, says so in one line, and asks about the folder again at the next start. Until now the question stayed until you answered it, and the chat without the full screen dropped the message.

Changed: at the question about the folder a number only moves the mark, and so does a typed "yes"; Enter answers. While words of yours stand in the message line, Enter sends them.
