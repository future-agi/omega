---
"@omega/cli": patch
---

Changed: `omega chat` asks before it sends a message that has what looks like an API key or another credential in it. The first Enter sends nothing and keeps the message in the composer, Enter again sends it as it is once the question has been on screen for a moment (a held Enter does not count), and `⌃S` asks the same way. The text of a collapsed paste is checked too. A key sent on purpose shows as `[redacted]` in your own row and in the queue, as it already did after a resume.
