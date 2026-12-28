---
"@omega/studio": patch
"@omega/studio-ui": patch
"@omega/studio-adapter-bridge": patch
---

Fixed: the first answer to a LangGraph question counts after the state of the nested graph that asks was edited in Studio, when the edited graph asks the same question; it was dropped and the same question came again. When the edit leads the graph to another question, or to other words in it, that question is asked, and the earlier answer is not used for it. A name that the nested graph's state does not have is refused in words, the typed text stays, and a right change is taken after it.
