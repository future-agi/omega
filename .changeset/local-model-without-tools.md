---
"@omega/cli": patch
---

Fixed: a message to a local model that cannot use tools says so and names the next step. The chat said "Message failed. Details withheld." and a one-shot run said "Fix the cause above". It now says that the model has no tools and where to pick one that has, and for a vLLM or llama.cpp server which start options turn tool calls on. When the provider cannot be reached, the chat also names the local model server as something to start.
