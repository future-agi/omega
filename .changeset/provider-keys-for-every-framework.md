---
"@omega/cli": patch
---

Fixed: agents of every framework that Omega finds by itself get your model provider's key, with its address. Google ADK with another provider's model, AutoGen, Strands, Mastra and the Vercel AI SDK got none, so every run failed although the key was set, and LangGraph and Pydantic AI got only OpenAI's and Anthropic's. A key that a project loads itself, for example from a `.env` file, stays the one that is used.

- A project of the OpenAI Agents SDK or the Claude Agent SDK that keeps its key in its own `.env` file opens; Omega no longer asks for the key in your shell as well.
- When the key that an agent's model needs is missing, one line at the start names the key and says where to set it.
- A run of a Mastra, Vercel AI SDK or LangGraph.js agent that fails says what kind of error it was, with the provider's status, such as 401, in place of only "Agent execution failed".
