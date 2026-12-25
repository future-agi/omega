---
"@omega/cli": patch
---

Changed: a LangGraph release newer than the ones Omega was tested with no longer turns off what a LangGraph client reads. `omega dev` and `omega serve` try such a release when they start, with a small graph of their own: a pause and its answer, a thread's state and history, replay, edit and copy. When all of it works, it stays on, and one line at start says so.
