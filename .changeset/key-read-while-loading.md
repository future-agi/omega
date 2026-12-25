---
"@omega/cli": patch
---

Fixed: a Python or Node project that needs its key while it loads opens in Omega. `model = ChatOpenAI(...)` at the top of a file, as LangGraph's own examples have it, Pydantic AI's `Agent("openai:...")` and AutoGen's model clients ended in "Adapter discovery failed", although the key was set. Omega now starts such a project once more with the key that it asked for, when that is a model provider's key and you have it set, together with its address. A project that loads without a key is started as before.

When the key is not there, the file or the graph that needs it says so, for example "agent.py line 7 needs OPENAI_API_KEY: set it in the shell where you start omega, and start omega again.", and the other agents of the project run. A Node project that does not load says why too: the kind of the error with the file and the line, and the one thing to do.
