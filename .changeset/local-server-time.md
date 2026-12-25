---
"@omega/cli": patch
---

Fixed: a local model that needed more than 5 minutes for its first answer ended with "Message failed" and no reason. A chat on a local server (Ollama, LM Studio, llama.cpp, vLLM, or an endpoint added at a local address) now waits while the server still answers, the screen says that the server is loading the model or that the model is reading the chat, and Esc stops it. A limit set with `OMEGA_MODEL_FIRST_BYTE_TIMEOUT_MS`, `OMEGA_MODEL_STREAM_IDLE_TIMEOUT_MS` or `OMEGA_MODEL_TOTAL_TIMEOUT_MS` is kept. When a model runs out of time, the message now says so and names the setting that gives it more.

Upgrade: nothing to do. A script that relied on a local model being given up after 10 minutes sets `OMEGA_MODEL_TOTAL_TIMEOUT_MS=600000`.
