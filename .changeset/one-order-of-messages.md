---
"@omega/core": patch
"@omega/cli": patch
---

Fixed: with a Mistral key a chat no longer stops after a tool has run ("Unexpected role 'system' after role 'tool'"). The same holds for models that take a system message only at the beginning, such as Qwen 3.5 in LM Studio, llama.cpp or vLLM, and for other servers with an address of their own. What Omega adds during a conversation now reaches these servers in the user turn, marked as Omega's; nothing of it is on the screen or in the saved chat. Requests to OpenAI, Claude, Gemini and Ollama are the same as before.
