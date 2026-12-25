---
"@omega/cli": patch
---

Fixed: when your company's rules forbid a provider's default model, a chat with `/model auto` now names the model that it asks. With an OpenAI key it could say `gpt-6.2-sol` while the question went to `gpt-4o`, as the rules want.
