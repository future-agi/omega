---
"@omega/cli": patch
---

Fixed: `omega chat --model <maker>/<model>`, for example `google/<id>`, in a project saved for a ChatGPT sign-in goes to that maker when you have a key for it, and one line says which key pays and how to stay on the sign-in. Before, the ChatGPT sign-in was asked for a model it does not have. A server on your computer that needs no key, such as `ollama/<model>` or `lmstudio/<model>`, is asked as well. `claude-code/opus` is not sent to the sign-in: the chat stops and names the flags that start Claude Code. A Future AGI Gateway login does not take such a chat. Without a key for one that needs it, the chat stays on the sign-in, and the line says how to add one. OpenAI's own models stay where they were. A chat that the gateway's `AGENTCC_API_KEY` pays for, or one on your own address in `OPENAI_BASE_URL` or `ANTHROPIC_BASE_URL`, stays there for every model name, as before.
