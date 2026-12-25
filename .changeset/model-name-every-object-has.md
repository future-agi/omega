---
"@omega/cli": patch
---

Fixed: `/model constructor` and `/model __proto__` in a chat on OpenAI, Google or another provider with model shorthands ended the chat with "modelId.indexOf is not a function". They are now model names like any other, and the provider says that it does not have them.
