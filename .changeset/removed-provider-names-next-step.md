---
"@omega/cli": patch
---

Fixed: when a provider you added is removed while a full-screen `omega chat` runs on it, the next message says that the provider is no longer set up and names `/model` and `omega providers add`. The message itself is not sent to any provider.
