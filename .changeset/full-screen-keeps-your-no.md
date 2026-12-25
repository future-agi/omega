---
"@omega/cli": patch
---

Fixed: in the full screen, a key variable you declined is no longer used when another provider takes over from one that fails. When no other provider is left, the chat stays where it is and shows the failure. `/model` and `--backend` still go to that provider. So does a chat that opened on it.
