---
"@omega/cli": patch
---

Fixed: Continue on a cut-off run of a Python LangGraph graph is refused when a newer run has taken the same thread further, and says so. It went back to an old step of the thread, or ended the run as failed.
