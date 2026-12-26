---
"@omega/cli": patch
---

Fixed: a process that opens many chats no longer gets slower with each one. Each chat left several async stores switched on after it had ended.
