---
"@omega/cli": patch
---

Fixed: when Omega asks right after you have sent a message, Enter takes the marked `Yes` once the question has stood there for 1.2 seconds. Until now an Enter within three seconds of your message did not count, and the question told you to press it again.
