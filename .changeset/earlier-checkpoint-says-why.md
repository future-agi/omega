---
"@omega/cli": patch
---

Fixed: when a run on a Python LangGraph thread names an earlier checkpoint, the 409 that LangGraph's client gets now says why, and what works instead: a run without a checkpoint, or `update_state` at that checkpoint first and then the run. It said only "Conflict".
