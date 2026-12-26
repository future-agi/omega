---
"@omega/cli": patch
---

Fixed: an answer that a LangGraph client sends the moment a graph asks its question is taken. Now and then `omega serve` refused it with `no_such_interrupt: Conflict`, although the question was open a moment later: `stream.run.respond(...)` of the LangGraph SDK raised an error, and the run went on waiting. An answer to a question that is gone is refused as before.
