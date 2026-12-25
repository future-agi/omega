---
"@omega/cli": patch
---

Fixed: when a subgraph of a Python LangGraph graph waits at a question and its state is edited, the answer that follows reaches the graph. It was accepted and lost: the run only asked the same question again. When the edit changes the question, for example the amount in it, or lets another step ask first, that question waits for an answer of its own, as before. After an edit as the step that asked, and after an edit beside a second open question, the answer made the run fail; the graph goes on now.
