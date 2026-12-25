---
"@omega/cli": patch
---

Fixed: when you resume a chat whose last turn ended at a provider's limit, the chat says that it was a limit (429), and how long to wait when the provider named a time that is not over. With OpenRouter it also gives the words of the provider behind it, where only "Provider returned error" stood.
