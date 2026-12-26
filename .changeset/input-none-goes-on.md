---
"@omega/cli": patch
---

Fixed: with LangGraph's own client, `input=None` works on a Python LangGraph thread that waits. After a breakpoint the graph goes on, and the run that stopped there ends instead of waiting for ever. At a question the client gets the same question again, no second run is started, and the waiting run takes the answer. On a thread that never ran, the client raises LangGraph's `EmptyInputError`; it said only that the run failed.
