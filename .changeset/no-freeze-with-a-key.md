---
"@omega/core": patch
"@omega/cli": patch
---

Fixed: a chat opened in a shell that has a provider's key or a GitHub token in it no longer stands still for up to half a second before its first screen. Omega loaded most of itself there, only to find out whether it has to ask about the key. Now a few small files tell that, and where they do not, keys are read while the rest loads.

Fixed: a message sent while the chat still starts no longer holds the screen when it goes out, and on Linux without user namespaces, as on Ubuntu 24.04, the first message no longer waits for a second look at them.
