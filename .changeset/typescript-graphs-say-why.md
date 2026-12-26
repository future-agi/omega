---
"@omega/cli": patch
"@omega/studio": patch
---

Fixed: a JavaScript or TypeScript graph of `langgraph.json` that does not load now says why, as a Python graph does. Studio said only "LangGraph selection failed". Now it names the file and the line that does not compile, the package or file that is missing, or what is wrong with the export: it does not exist, it is not compiled, it is a function, it has a checkpointer or pauses of its own. Each reason comes with the next step. The text of an error is not shown, because it can hold what your project read.

Fixed: a graph of a project whose `package.json` says `"type": "commonjs"`, or no type, opens. It was refused although it was right.
