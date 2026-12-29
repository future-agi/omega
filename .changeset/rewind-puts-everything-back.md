---
"@omega/cli": patch
---

Fixed: when `/rewind` or its `/redo` fails half way, every file it had changed is put back, and the message names a file that could not be. `/rewind` also lists the commands, MCP tools and calls of other services since the checkpoint: what they did beside files stays done.
