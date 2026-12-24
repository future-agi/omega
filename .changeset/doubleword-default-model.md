---
"@omega/cli": patch
"@omega/core": patch
---

Changed: chats on Doubleword that name no model use `deepseek-ai/DeepSeek-V4-Flash-0731` (was `openai/gpt-oss-20b`). Doubleword ended the old model on 30 October 2026 and answers no request for it; the new one is the replacement Doubleword names. It costs $0.09/$0.18 per million tokens, input/output, thinks before it answers and bills that as output. `/cost` shows its price and `--max-budget-usd` works with it. A login from an earlier version that saved the old default gets the new one, and the chat says so in one line.

Upgrade: to use another model, name it, as in `omega chat --backend doubleword --model <model>` or `OMEGA_DOUBLEWORD_MODEL=<model>`.
