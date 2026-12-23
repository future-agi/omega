---
"@omega/cli": patch
---

Fixed: a model whose own name starts with the provider's name is sent whole. `openrouter/free` and `openrouter/auto` went out as `free` and `auto` and failed with a 404, as did `groq/compound` and NVIDIA's own models such as `nvidia/nemotron-3-ultra-550b-a55b`. They now work with `--model`, with `--backend` and `--model`, as `openrouter:openrouter/free`, and in `/model`. `openrouter/openai/gpt-4o-mini` still sends `openai/gpt-4o-mini`.
