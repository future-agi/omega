---
"@omega/cli": patch
---

Changed: a message that runs for thousands of steps writes far less to your disk. Each step is written once when it begins and once when it has ended; the whole saved chat only when the message has twice as many steps as before, and at the end. The same goes for long outputs, which are files of their own. When the program ends in the middle of a message, the chat still knows how far it was, and the newest steps with what they gave.
