---
"@omega/studio": patch
---

Fixed: a LangGraph graph in TypeScript or JavaScript under `omega dev` gets the model key that is set in your shell, as a Python graph does: `OPENAI_API_KEY`, `ANTHROPIC_API_KEY` and `LANGSMITH_API_KEY`, each with its address and settings. It found none of them unless `langgraph.json` named them. Other variables of your shell still reach a graph only when `langgraph.json` names them.
