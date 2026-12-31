---
"@omega/cli": patch
---

Fixed: a model id typed in other capitals, such as `GPT-6.3-ASTRA`, is now sent as its provider spells it, and Omega says so in one line at the start. This holds for `--model`, `/model`, the settings and the environment. An id that no list has is sent as typed, and so is every id for a server named in `OPENAI_BASE_URL` or `ANTHROPIC_BASE_URL`.

Fixed: `omega chat --backend <provider> --model <provider>/<model>` for a provider you added sends the model without the provider's name. An id that the provider lists with that name in front stays whole.
