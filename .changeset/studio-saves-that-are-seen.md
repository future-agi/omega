---
"@omega/studio": patch
"@omega/cli": patch
---

Fixed: `omega dev` sees more saves, and fewer false ones.

- An entry that points at built code (`"module": "./dist/agent.js"`, or a graph of a `langgraph.json`) is loaded again after a build, also after the first one. `dist`, `build` and `out` were never watched. A build folder that no entry points at still is not.
- On Linux `node_modules`, a Python environment (`.venv`, `venv`) and build output take none of the system's file watches any more, and the project takes one for each folder instead of one for each file. Where the system gives no more of them, `omega dev` says so and looks for saved files itself, about once a second. Before, saving did nothing from then on, without a word.
