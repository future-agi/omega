---
"@omega/core": patch
---

Fixed: in tests with recorded replies (`@omega/core/testing`), a request to a GPT-6.2 or newer model now shows its system prompt in `view.system` and meets an expected `system`. Omega sends that text as a developer message to these models, and the view showed a placeholder instead.
