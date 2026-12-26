---
"@omega/studio": patch
"@omega/studio-adapter-bridge": patch
---

Fixed: **Timing** and a run's totals tell the steps of a LangGraph graph in Python apart. A graph with a step called `agent`, as LangGraph's ready-made agents have, showed the whole graph as interrupted in a run that had succeeded, because its start was taken to end with that step. A step that ran several times at once (`Send`) was one row with the time of the first to end; now each run has its own, and a failure or a question stands at the run that it belongs to.
