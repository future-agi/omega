---
"@omega/cli": patch
---

Fixed: a chat started with `--model <provider>/<model>` keeps working when the saved key changes. The next message goes to the provider with the model's own name and the new key. When the chat was started with a key of the environment, it stays on that key.
