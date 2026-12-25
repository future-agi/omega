---
"@omega/cli": patch
---

Fixed: a custom provider in `providers.json` or `models.json` whose settings name a key variable such as `OPENAI_API_KEY` gets it also after you said no to that variable for the chat and saved an OpenAI key. The no is about the key OpenAI itself is used with. Before, `omega chat --backend <your provider>` said that the provider is not configured.
