---
"@omega/cli": patch
---

Fixed: `omega setup` and `omega provider add` read a pasted key like `omega login` does. A line such as `OPENAI_API_KEY=sk-…` from a `.env` file, quotes and `Bearer` around the key are taken off, and a key that the provider's page shows shortened (`sk-…abcd`) is refused with the reason instead of saved. The key field in the chat takes such a line and straight quotes too.
