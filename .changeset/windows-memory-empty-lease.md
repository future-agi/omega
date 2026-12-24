---
"@omega/memory": patch
---

Fixed: on Windows a process that is killed while it takes the lease of the memory file no longer blocks every later save. It could leave an empty `….selection-dispatch.lock`, and each save after it waited for 30 seconds and failed until the file was removed by hand. Such a file is now not made any more, and one that is there is removed after 10 seconds.
