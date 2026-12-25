---
"@omega/cli": patch
---

Fixed: when your provider ended your sign-in while a second message waited, "Not now" in the full-screen chat gives back both messages, in their order. The second one stayed in the queue and was sent after the first.
