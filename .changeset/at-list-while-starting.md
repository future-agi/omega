---
"@omega/cli": patch
---

Fixed: `@` typed while the chat is still starting now gets its file list as soon as the folder can be read. The list used to stay away until you left the word and typed `@` again. When a list takes a moment to load, an Enter or Tab you pressed before you could see it no longer picks a file from it.

Upgrade: nothing to do.
