---
"@omega/cli": patch
"@omega/studio": patch
---

Fixed: a LangGraph project in TypeScript opens in `omega dev` as `langgraph new` makes it. An import of a type without the word `type`, as in `import { RunnableConfig } from "@langchain/core/runnables"`, no longer stops the graph with "LangGraph selection failed" when Omega comes from npm: the project's own `typescript` package compiles its files. And `image_distro` and `api_version` in `langgraph.json` are accepted and left aside, as for Python, because Omega builds no image from them.
