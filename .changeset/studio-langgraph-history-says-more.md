---
"@omega/studio-ui": patch
"@omega/studio": patch
"@omega/cli": patch
---

Fixed: **History** of a LangGraph chat in Studio says which step each saved point is after, and shows what the graph held there. Every point read "Saved" with the same input, and opened it showed that input and Studio's own notes. It now reads "After estimate, lookup · cost: 420", with the names that the map shows, Compare compares the values of the graph, and the map beside it shows the steps that were done by then; it said "Not run" for all of them.

Fixed: **History** stays open when you send the next message. It closed on every send.
