---
"@omega/cli": patch
---

Fixed: the reason a chat gives for a refused `omega chat send` is right in two more places. A chat that waits for its first setup, or that has no working model, no longer says that it is still starting. A chat started in a folder inside the Omega home no longer says only that its folder holds that home. On Windows, where `omega chat send` does not reach an open chat, the command says so and names `omega sessions message`, which does.
