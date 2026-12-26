---
"@omega/studio": patch
---

Fixed: `omega dev` no longer loads your project again after every message when the agent keeps its memory or data in a file of the project. A SQLite database or a `FileMemoryStore` outside `.omega` started a reload with each write, which dropped what the code held in memory. A change to your code, or to any other file, still reloads at once.
