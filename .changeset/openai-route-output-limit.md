---
"@omega/cli": patch
---

Fixed: a one-shot run whose model is named as `openai/<model>`, for example `omega chat "..." --model openai/gpt-4o-mini`, sends an output limit only when you chose one with `--max-output-tokens` or `OMEGA_MAX_OUTPUT_TOKENS`. The built-in limit of 65,536 tokens is more than many OpenAI models can write. `gpt/<model>` and `codex/<model>` name the same provider and do the same. `--backend openai --model <model>` still sends the built-in limit.
