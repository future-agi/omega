---
"@omega/cli": patch
---

Fixed: setup inside a chat keeps a model whose name starts with another provider's name, such as `openai/gpt-oss-20b` in the settings of a chat on Groq or `mistral:7b` on Ollama. It went on with the provider's default. In a chat that is running, setup also keeps `--model gpt-4o` without a provider when the provider you choose lists that model; a chat that did not start for want of a provider still says how to name one. When the settings named a model but no provider, setup no longer leaves a model of another provider beside the one you chose.
