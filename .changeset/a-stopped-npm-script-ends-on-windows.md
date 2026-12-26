---
"@omega/core": patch
"@omega/cli": patch
---

Fixed: on Windows, everything a command started ends when Omega stops it: at its time limit, with Esc, or as a background job at the end of the chat. A server started by `npm run dev` went on without anybody seeing it, and kept its port. The agent also learns that a server which met the limit of a command belongs into the background.
