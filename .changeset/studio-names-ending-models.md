---
"@omega/cli": patch
---

Changed: `omega dev` now says at the start when an agent of your project is written for `gpt-4o-mini`, `gpt-4o`, `gpt-4.1` or `gpt-4.1-mini`, which OpenAI ends on 14 January 2027. Studio wrote `openai:gpt-4o-mini` into agents that you switched to a real model in an earlier version. Your files stay as they are.

Upgrade: write another model in those agents before that day, for example `openai:gpt-6-luna`.
