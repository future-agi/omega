---
"@omega/cli": patch
---

Fixed: the chat on a local Ollama model reads its own instructions and tools. Ollama loads a model with a window of 4,096 tokens on a computer without a large graphics card, and cuts the start of a longer prompt off without saying so; the chat's first message is longer, so the model answered without having seen its tools. When Ollama's window is too small, `omega chat` now asks for 32,768 tokens, or for what the model or the computer's memory allows. The first answer takes longer on a computer without a graphics card, because the model now reads the whole prompt. Loading the model counts into the time limits of the message (`OMEGA_MODEL_FIRST_BYTE_TIMEOUT_MS`, `OMEGA_MODEL_TOTAL_TIMEOUT_MS`); when it takes longer, the message is sent again with the window the server has. A window you set yourself stays: `num_ctx` in a Modelfile, or `OLLAMA_CONTEXT_LENGTH` of 32,768 or more on the server.
