---
"@omega/cli": patch
---

Fixed: `omega chat --backend ollama` and `--backend lmstudio` without `--model` answer with a model the server has, as `omega setup` already does. They asked for `llama3.3` and `local-model`, which most computers do not have, and the first message failed. When Ollama lists which models can use tools, one that can is taken before one that can not, in `omega setup` and the model picker too. `--model` and `OMEGA_OLLAMA_MODEL` still decide when they are set.
