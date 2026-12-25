---
"@omega/core": patch
"@omega/cli": patch
---

Changed: a chat with an Apertis key now starts with `gpt-6-luna` ($0.10/$0.50 per million input/output tokens at Apertis). Apertis no longer lists `gpt-4o-mini`, the model it started with before, and OpenAI ends it on 14 January 2027. If your account can not use the new model, the chat goes on with the old one until that day and says so.

Upgrade: to keep the old model until then, run `/model gpt-4o-mini` or pass `--model gpt-4o-mini`.
