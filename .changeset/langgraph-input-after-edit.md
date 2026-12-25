---
"@omega/cli": patch
---

Fixed: on a finished thread of a Python LangGraph project, the message sent after an edit of the thread's state, such as `update_state`, is run. It was lost: the run said that it had succeeded, but the graph had not run and the answer was the old state. After an edit that leaves a next step, send an empty input (`{}`) first; a message sent together with it is not used.
