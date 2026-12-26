---
"@omega/cli": patch
---

Fixed: `omega chat` through the Future AGI gateway, with no model named or saved, no longer asks for `openai/gpt-5-mini`, which OpenAI stopped serving on 2026-12-11. It now asks for `openai/gpt-4o-mini`, and for no more output than the 16,384 tokens that model writes, because OpenAI refuses a message with a higher limit. A limit you set with `--max-output-tokens` or `OMEGA_MAX_OUTPUT_TOKENS` is sent as you set it. A model from `--model`, `OMEGA_MODEL` or your gateway sign-in is used as before.
