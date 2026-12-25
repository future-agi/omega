---
"@omega/cli": patch
---

Changed: with an OpenAI key, the agents of the Omega Hub now run on `openai:gpt-6-luna` ($0.10/$0.50 per million input/output tokens) and no longer on `openai:gpt-4o-mini` ($0.15/$0.60), which OpenAI ends on 14 January 2027. `gpt-6-luna` thinks before it answers and bills that thinking as output tokens, so an answer can cost more although a token does not.

Upgrade: copies of a hub agent that you already have do not change. `omega hub run <id> --live openai:gpt-4o-mini --any-model` runs one on the older model until then.
