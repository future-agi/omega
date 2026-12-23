---
"@omega/cli": patch
---

Fixed: `omega chat "hello"` names a next step for a 403, a server error, a broken-off answer and an empty answer, in place of "Fix the cause above". An error page in HTML is not printed any more, and the line for each retry shows the provider's words and not the start of its JSON.
