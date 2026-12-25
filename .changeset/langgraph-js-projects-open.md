---
"@omega/cli": patch
"@omega/studio": patch
---

Fixed: a LangGraph project in TypeScript opens in `omega dev` as `langgraph new` makes it. An import of a type without the word `type`, as in `import { RunnableConfig } from "@langchain/core/runnables"`, no longer stops the graph with "LangGraph selection failed" when Omega comes from npm, under `omega dev`, under `omega serve` and in a deployment. Decorators and class fields run as the project's `tsconfig.json` says. And `image_distro` and `api_version` in `langgraph.json` are accepted and left aside, as for Python, because Omega builds no image from them.
