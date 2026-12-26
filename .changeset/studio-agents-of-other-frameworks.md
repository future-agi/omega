---
"@omega/cli": patch
---

Fixed: Omega Studio with agents of other frameworks and in a process of their own.

- Each turn shows the question that was asked. Before, only the answer stood there.
- A question to an OpenAI Agents, Strands, Google ADK or Claude Agent SDK agent is typed as it is. Before, the page wanted it in double quotes.
- A LangGraph graph can be started with a part of its state. Before, the page asked for every field, also for those that the graph makes.
- Where a graph takes fields, the page no longer offers to write a sentence in double quotes, which the graph refused.
