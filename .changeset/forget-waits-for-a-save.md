---
"@omega/cli": patch
---

Fixed: `/forget` now waits for a note that the chat is still saving when the command begins, and looks at that note too. After two seconds the chat says that it waits; after a minute it goes on and says that the note may be stored later.
