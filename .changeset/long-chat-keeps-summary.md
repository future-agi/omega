---
"@omega/core": patch
"@omega/cli": patch
---

Fixed: a long chat keeps the summary that `/compact` or an automatic compaction wrote. When the chat grew too long to send whole, the summary was left out first, and the model no longer knew what it covered until the next compaction. The summary now counts toward what a request may hold.
