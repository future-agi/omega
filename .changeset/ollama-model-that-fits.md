---
"@omega/cli": patch
---

Changed: when Ollama has no model, Omega suggests one that can call tools and fits the memory of the computer, with its download size, instead of the 43 GB `llama3.3`.

Upgrade: nothing to do. `ollama pull llama3.3` and an installed `llama3.3` work as before.
