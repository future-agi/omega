---
"@omega/cli": patch
---

Fixed: two messages to a finished background task that were sent in the same moment no longer lose one of them. The first one starts the task again, and the second one reaches it while it works.
