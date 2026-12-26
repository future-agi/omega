---
"@omega/cli": patch
---

Fixed: a graph of `langgraph.json` can stand in a folder or a file with any plain name, such as `./my-agents/tutor.py:agent` or `./my agents/tutor.py:agent`, and the path needs no `./` in front, as with LangGraph's own server. One such path made Omega refuse the whole file. A graph under `./src` that imports its own package finds it now without an install.

Changed: when a graph of `langgraph.json` cannot run as it is written, the reason names the graph and what to change. It said only that the file "names no graph Omega can run".

Upgrade: nothing to change.
