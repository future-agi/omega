---
"@omega/cli": patch
---

Changed: from the start of a chat to its first answer, no key waits for 50 ms any more. The chat held its own work in pieces of up to 180 ms, and what was typed meanwhile came in one burst. The chat is also ready about half a second sooner.
