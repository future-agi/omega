---
"@omega/cli": patch
---

Fixed: `~/Desktop/shot.png` in a chat message now finds the file in your home folder, as the full path does. The same holds for `@~/...` in `omega chat "..."` and in the chat without the full screen, where the file still has to lie in the folder Omega may read.
