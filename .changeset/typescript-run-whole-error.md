---
"@omega/cli": patch
---

Fixed: a failed run of a TypeScript agent (AI SDK, Mastra, LangGraph.js, the Claude Agent SDK) says the file and line where it failed, not only the kind of the error, and `omega dev` prints the whole error with its cause in its terminal. The values of the project's keys are hidden there. `omega serve` prints the kind, the code, the file and the line, and never the error's text. With `omega dev --content-lane off` nothing is printed.
