---
"@omega/cli": patch
"@omega/agent-server": patch
---

Fixed: with a server address of your own (`OPENAI_BASE_URL`, `ANTHROPIC_BASE_URL`, `OMEGA_MODEL_BASE_URL` or `--base-url`), Omega keeps the model it asks there when you named none, or when its earlier default is in your settings, also after the vendor has ended that model. From 14 January 2027, when OpenAI ends `gpt-4o` and `gpt-4o-mini`, such a chat would have moved to a newer OpenAI model that your server may not have. The notice that names a newer default no longer appears there either.
