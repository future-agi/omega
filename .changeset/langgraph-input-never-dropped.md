---
"@omega/cli": patch
---

Fixed: on a Python LangGraph thread, a message sent after an edit of the state is always run, as LangGraph does it, also when the edit left a next step, was made at an earlier checkpoint or while a question waited. It was dropped there, and the run said that it had succeeded or that it still waited. To go on with the edit instead, send an empty input (`{}`) or, as with LangGraph's own client, `input=None`, which failed before.
