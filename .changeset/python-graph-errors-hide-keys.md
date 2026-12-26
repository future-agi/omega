---
"@omega/cli": patch
---

Fixed: when a node of a Python LangGraph graph raises an exception, keys and passwords in its text are hidden in the run and its steps in Studio, in the events of the run and in the thread's state (`tasks[].error`), as they were in the terminal. LangGraph's own checkpoints in the project's `.omega` folder keep the text as the graph raised it.
