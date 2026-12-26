---
"@omega/cli": patch
---

Fixed: a message of many steps in the full-screen chat no longer gets slower with each step that prints a lot. The whole saved chat was written again at each such step, and it kept up to 32,000 characters of every one. The writes now take turns with the work, and the chat keeps the text of the newest 200 long outputs; the older ones are read from their files.
