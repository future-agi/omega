---
"@omega/cli": patch
---

Changed: while a saved chat is being prepared after opening, a long message with invisible characters no longer holds up typing for a moment. The first save prepares it instead. The saved file has the same content.
