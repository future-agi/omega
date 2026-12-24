---
"@omega/memory": patch
---

Fixed: `verifiablyDeleteMemory`, and with it `/forget` in chat, works on a `FileMemoryStore` on Windows. The erase kept the memory file open while it replaced it, which Windows refuses, so nothing was forgotten and the answer was `EPERM: operation not permitted, rename`.
