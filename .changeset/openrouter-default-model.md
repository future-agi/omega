---
"@omega/core": patch
"@omega/cli": patch
---

Changed: chats on OpenRouter that name no model use `openai/gpt-6-luna` (was `openai/gpt-4o-mini`, which OpenAI shuts down on 14 January 2027). It costs $0.10/$0.50 per million tokens, input/output, against $0.15/$0.60, and thinks before it answers, which is billed as output. OpenAI bills a longer prompt at a higher price, so the default is given less than 272,000 input tokens. When OpenRouter answers that your account cannot use it, the chat goes on with `openai/gpt-4o-mini` as long as OpenAI serves it, and says so in one line. A login from an earlier version that saved the old default keeps it until that day and gets the new one from then on.

Upgrade: to keep the model you had, name it: `omega chat --backend openrouter --model openai/gpt-4o-mini`, `/model openai/gpt-4o-mini` in the chat, or `OMEGA_OPENROUTER_MODEL=openai/gpt-4o-mini`. OpenAI stops serving it on 14 January 2027.
