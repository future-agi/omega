---
"@omega/cli": patch
"@omega/studio": patch
---

Fixed: in the chat of a LangGraph agent in Studio you see the answer while the model writes it. The words came all at once at the end, although Studio had them one by one. The words of a graph inside the graph still show when the turn is done.
