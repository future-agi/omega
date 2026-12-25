---
"@omega/studio": patch
---

Fixed: The map in Studio no longer says "Not run" on every step of a LangGraph graph after a turn that ran them. Such a turn is kept as one step, so the map now shows the graph without statuses, and an opened step says that its own record is not kept.
