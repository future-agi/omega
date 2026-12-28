---
"@omega/cli": patch
"@omega/studio": patch
"@omega/studio-adapter-bridge": patch
---

Fixed: a LangGraph graph that does not load says why. `omega dev` and Studio name the kind of the error, the file and the line, and one step to do next, for a Python and for a JavaScript or TypeScript graph; no text of the error itself is shown, because it can hold what the project read. One Python graph that does not load no longer takes the others of the project away. Python code in the project's `src` folder is found, as the templates of `langgraph new` lay it out, and a TypeScript graph in a project with `"type": "commonjs"` opens. A JavaScript graph that calls `interrupt()` says that it is not supported there, and a failed run names the error's kind and its place. A project with more than ten JavaScript graphs starts without Node's warning about listeners, and Python 3.14 and later without a SyntaxWarning. A graph that was compiled without a name has its name from `langgraph.json`, not "LangGraph" or the name of its export.
