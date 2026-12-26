---
"@omega/core": patch
"@omega/cli": patch
---

Fixed: Wide Research says that it looks nothing up. The `wide_research` tool asks the model about each item of a list, without a search and without opening a page. Its description says so now, its report begins with it, so that an answer does not name sources as if they had been read, and the chat shows "answered from what the model knows, nothing was looked up" in place of "used Wide Research".
