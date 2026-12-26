---
"@omega/cli": patch
---

Fixed: a chat on Ollama or LM Studio on your computer stays there when the server fails, with or without `OLLAMA_API_KEY` or `LMSTUDIO_API_KEY`. The full-screen chat keeps your message and asks before another provider reads it: wait and try again, go on with a provider that is connected, or not now. With `OMEGA_LOCAL_ONLY=1` a local server with a key variable counts as local.
