---
"@omega/cli": patch
---

Added: when `omega provider remove <account>` removes a provider's default account, stderr names the new default account, or says that no stored one is left. For a built-in provider it also gives an example of `omega provider check`, which shows the key a model uses. Its stdout is unchanged.
