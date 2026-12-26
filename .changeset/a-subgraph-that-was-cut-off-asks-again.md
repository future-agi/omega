---
"@omega/cli": patch
---

Fixed: a run of a Python LangGraph graph that was cut off while several steps stood side by side, in the graph itself or in a subgraph, goes on with Continue: the questions that are still open are asked again, and what has finished does not run a second time. A run whose graph had come to its end just before the server was gone ends as succeeded; it ended as failed.
