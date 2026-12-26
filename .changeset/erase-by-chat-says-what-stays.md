---
"@omega/cli": patch
---

Fixed: `omega memory erase --sessions` said "not erased here: nothing" at the end when only the chosen chats had been erased. It now says that what the project remembers for all its chats stays, with the same words in its other chats, and how to erase that too.
