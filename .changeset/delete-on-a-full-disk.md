---
"@omega/cli": patch
---

Fixed: `/delete confirm` works on a full disk, and no longer ends the chat there.

The chat stopped with `ENOSPC: no space left on device` and the session stayed saved. The session is now removed, which also frees some room, and the chat goes on. When a session cannot be removed for another reason, such as a folder that cannot be written to, the chat goes on too and the command says why.
