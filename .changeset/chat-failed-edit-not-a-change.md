---
"@omega/cli": patch
---

Fixed: the chat's check after a turn no longer counts an edit that failed as a changed file. When tests failed and a later edit did not go through, the line `Couldn't verify this answer` was missing; it is shown now. `/verify status` no longer says that code was modified, or that no check ran after the last edit, because of an edit that changed nothing. `/trajectdb` and the chat's memory of past tasks no longer list the file of such an edit.
