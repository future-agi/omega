---
"@omega/cli": patch
---

Fixed: when a Python LangGraph graph refuses an answer or a Continue before any step has run, the run stays as it was and can be answered or continued again. It ended as failed, and its question was lost.
