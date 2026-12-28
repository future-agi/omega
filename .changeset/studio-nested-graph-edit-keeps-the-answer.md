---
"@omega/studio": patch
"@omega/studio-ui": patch
"@omega/studio-adapter-bridge": patch
---

Fixed: the first answer to a LangGraph question counts after the state of the nested graph that asks was edited in Studio; it was dropped and the same question came again. A name that the nested graph's state does not have is refused in words, the typed text stays, and a right change is taken after it.
