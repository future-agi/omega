---
"@omega/core": patch
---

Fixed: `failureMemoryFromToolResult` gives no lesson for a call whose arguments the tool refused (`Invalid input for …`), so one bad call no longer tells later turns to avoid a core tool that works.
